#!/usr/bin/env node
// agent-harness PreToolUse hook (S4 protected files, S7 secrets in reading).
// Write tools: denies every write to a protected file, through any alias of its path.
// Read tools: denies every `.env*` except .env.example, .env.sample and .env.template.
// Denies with exit 2 and the reason on stderr; otherwise exits 0 and prints nothing. It never answers "allow",
// which would skip the permission rules and any other PreToolUse hook. Any doubt denies.
import path from 'node:path';
import {
  ConfigError, ENV_PROBES, GIT_REASON, ROOT, WRITE_TOOLS, canonical, expandBraces, globMatch, hookDeadline, inGitFolder, isEnvSecret, loadConfig, protectionReason, readHookInput, resolveTarget, sanitize, sessionCwd,
} from './lib.mjs';

// Taken at start: Node startup and the config load count against the hook timeout too.
const DEADLINE = hookDeadline('guard');
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

function deny(message) {
  process.stderr.write(`agent-harness: ${sanitize(message)}\n`);
  process.exit(2);
}

const shown = (p) => JSON.stringify(sanitize(String(p)).slice(0, 200));
const ENV_DENIED = 'I file .env sono fuori dal perimetro dell\'agente. I nomi delle variabili sono documentati in .env.example; se quel file manca, chiedilo all\'umano.';

/**
 * A glob pattern from Grep or Glob that names a secret .env file (".env*", "**\/.env.local", "{.env.bak,x}").
 * Grep returns contents, so its glob is also denied when a wildcard in the file name reaches a secret name (".e*",
 * "*.local"). A name made only of "*" is the whole folder: not covered here, as a Grep without a glob.
 */
function patternNamesEnv(pattern, { wildcards }) {
  // ripgrep reads "[...]" as a class and "\" as an escape; neither is matched here, so neither passes.
  if (wildcards && /[[\\]/.test(pattern)) return true;
  let alternatives;
  try {
    alternatives = expandBraces(pattern);
  } catch {
    return true; // too many alternatives to judge
  }
  return alternatives.some((alt) => {
    const segments = alt.split(/[\\/]/).map(canonical);
    if (segments.some((name) => name.startsWith('.env') && isEnvSecret(name.replace(/[*?[\]{}]+$/, '') || '.env'))) return true;
    const last = segments.at(-1);
    return wildcards && !/^\*+$/.test(last) && ENV_PROBES.some((name) => globMatch(last, name));
  });
}

/** Resolves a tool path against the session cwd; a relative path without a cwd cannot be judged. */
function targetOf(raw, cwd) {
  if (typeof raw === 'string' && !path.isAbsolute(raw) && !cwd) deny(`percorso relativo ${shown(raw)} senza la cwd della sessione: negato per prudenza. Usa il percorso assoluto.`);
  return resolveTarget(raw, ROOT, cwd ?? ROOT);
}

function checkRead(tool, input, cwd) {
  const paths = tool === 'Read' ? [input.file_path] : [input.path].filter((p) => p !== undefined && p !== null && p !== '');
  if (tool === 'Read' && typeof input.file_path !== 'string') deny(`${tool}: manca file_path, lettura negata per prudenza.`);
  for (const p of paths) {
    if (typeof p !== 'string') deny(`${tool}: percorso non valido, lettura negata per prudenza.`);
    const target = targetOf(p, cwd);
    if (target.problem) deny(`${tool} negato su ${shown(p)}: ${target.problem}.`);
    if (target.basenames.some(isEnvSecret)) deny(`${tool} negato su ${shown(p)}. ${ENV_DENIED}`);
  }
  const pattern = tool === 'Glob' ? input.pattern : input.glob;
  if (pattern !== undefined && pattern !== null) {
    if (typeof pattern !== 'string') deny(`${tool}: pattern non valido, negato per prudenza.`);
    // Grep splits its glob on whitespace, then splits each piece without braces on commas, and hands every piece to
    // ripgrep as its own --glob: each one is judged on its own.
    const pieces = tool === 'Grep' ? pattern.split(/\s+/).filter(Boolean).flatMap((p) => (p.includes('{') ? [p] : p.split(',').filter(Boolean))) : [pattern];
    if (pieces.some((p) => patternNamesEnv(p, { wildcards: tool === 'Grep' }))) deny(`${tool} negato sul pattern ${shown(pattern)}, che può raggiungere un file .env. ${ENV_DENIED}`);
  }
}

function checkWrite(tool, input, cwd) {
  const raw = input[WRITE_TOOLS[tool]];
  if (typeof raw !== 'string') deny(`${tool}: manca ${WRITE_TOOLS[tool]}, scrittura negata per prudenza.`);
  const target = targetOf(raw, cwd);
  if (target.problem) deny(`scrittura negata su ${shown(raw)}: ${target.problem}. Usa il percorso normale del file.`);
  if (target.basenames.some(isEnvSecret)) deny(`scrittura negata su ${shown(raw)}. ${ENV_DENIED}`);
  if (target.forms.length === 0) {
    // Outside the repo the permission rules decide, except for a git folder: from a linked worktree the main
    // repo's .git (config, hooks) lies outside the root.
    if (inGitFolder(target.absolutes)) deny(`scrittura negata su ${shown(raw)}: ${GIT_REASON}`);
    return;
  }
  let config;
  try {
    config = loadConfig(ROOT);
  } catch (error) {
    if (error instanceof ConfigError) deny(`scrittura negata: ${error.message}\nChiedi all'umano di correggere .claude/harness.json.`);
    throw error;
  }
  const reason = protectionReason(target, config, ROOT, DEADLINE);
  if (reason) deny(`${shown(target.realRel ?? raw)} è protetto. ${reason}`);
}

try {
  const hook = readHookInput();
  const tool = hook.tool_name;
  const input = hook.tool_input;
  if (input === null || typeof input !== 'object') deny('tool_input mancante, negato per prudenza.');
  if (Object.hasOwn(WRITE_TOOLS, tool)) checkWrite(tool, input, sessionCwd(hook));
  else if (READ_TOOLS.has(tool)) checkRead(tool, input, sessionCwd(hook));
  else deny(`strumento sconosciuto ${shown(tool)}: negato per prudenza. Chiedi all'umano di controllare il matcher in .claude/settings.json.`);
} catch (error) {
  // Only a code: an unexpected message may carry an absolute path or a value from the environment.
  deny(`errore interno (${error instanceof SyntaxError ? 'JSON' : error.code ?? error.name}): negato per prudenza. Se si ripete, chiedi all'umano di lanciare /agent-harness:verify.`);
}
