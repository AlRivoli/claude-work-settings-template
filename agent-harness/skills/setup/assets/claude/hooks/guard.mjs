#!/usr/bin/env node
// agent-harness PreToolUse hook (S4 protected files, S7 secrets in reading).
// Write tools: denies every write to a protected file, through any alias of its path.
// Read tools: denies every `.env*` except .env.example, .env.sample and .env.template, and rewrites a Grep glob so
// that ripgrep cannot reach one past .gitignore.
// Denies with exit 2 and the reason on stderr. A Grep it rewrites gets JSON on stdout with the new input; anything
// else exits 0 and prints nothing. Writes never get "allow". Any doubt denies.
import fs from 'node:fs';
import path from 'node:path';
import {
  ConfigError, GREP_SECRET_EXCLUDES, ENV_PROBES, GIT_REASON, ROOT, WRITE_TOOLS, canonical, expandBraces, globMatch, hookDeadline, inGitFolder, isEnvSecret, isInside, isKeyFile, loadConfig, protectionReason, readHookInput, resolveTarget, sanitize, sessionCwd,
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
const GIT_READ_DENIED = 'La cartella .git è fuori dal perimetro di lettura dell\'agente: per storia e stato usa i comandi git (git log, git status, git show).';
const KEY_DENIED = 'Le chiavi private, i keystore e le loro copie sono fuori dal perimetro dell\'agente. Se ti serve sapere che cosa contengono, chiedilo all\'umano.';

/**
 * A glob pattern from Grep or Glob that names a secret .env file (".env*", "**\/.env.local", "{.env.bak,x}").
 * Grep returns contents, so its glob is also denied when a wildcard in the file name reaches a secret name (".e*",
 * "*.local"). A name made only of "*" is the whole folder: not judged here, see onlyStars. The probes are a first
 * line only: no list closes "*.<anything>", which the negations appended by grepRewrite do.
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
    // The literal part before trailing wildcards: ".env*" and ".dev.vars.*" name a secret, ".env.example" does not.
    if (segments.some((name) => isEnvSecret(name.replace(/[*?[\]{}]+$/, '')))) return true;
    const last = segments.at(-1);
    return wildcards && !/^\*+$/.test(last) && ENV_PROBES.some((name) => globMatch(last, name));
  });
}

/** A Grep glob piece that selects everything ("*", "**", "**\/*", "{*.ts,*}"): denied, it only adds hidden and ignored files. */
const onlyStars = (piece) => expandBraces(piece).some((alt) => /^[*/\\]+$/.test(alt) && alt.includes('*'));

/**
 * Grep hands each piece of its glob to ripgrep as its own --glob, and a matching --glob includes hidden and
 * gitignored files: "*.old" reads ".env.old", "*.key" a private key. The same input comes back with
 * GREP_SECRET_EXCLUDES appended, one piece each: in ripgrep the last glob that matches wins. updatedInput replaces the
 * whole input, so every field is echoed.
 *
 * "allow" auto-approves the call, so it is given only where reads are allowed anyway: a search whose folder (path,
 * or the session cwd without one) resolves to the project root or inside it. Anywhere else "ask" shows the rewritten
 * call to the human, so the hook never widens what the agent may read. deny and ask rules still apply to the
 * rewritten input. Claude Code documents updatedInput only with a decision, and not how the updatedInput of
 * several hooks on one call combine: the harness registers this as its only hook that rewrites Grep.
 */
function grepRewrite(input, cwd) {
  const folder = typeof input.path === 'string' && input.path !== '' ? input.path : cwd;
  let inside = false;
  if (folder) {
    const target = resolveTarget(folder, ROOT, cwd ?? ROOT);
    const real = target.absolutes?.[1];
    inside = Boolean(real) && (path.relative(ROOT, real) === '' || isInside(ROOT, real));
  }
  const output = {
    hookEventName: 'PreToolUse',
    permissionDecision: inside ? 'allow' : 'ask',
    permissionDecisionReason: 'agent-harness: al glob della ricerca sono state aggiunte le esclusioni dei file .env e delle chiavi private, che altrimenti verrebbero letti anche se ignorati da git.',
    updatedInput: { ...input, glob: `${input.glob} ${GREP_SECRET_EXCLUDES.join(' ')}` },
  };
  // Written synchronously: process.exit() must not cut a pipe write short.
  fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: output })}\n`);
  process.exit(0);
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
    // Every component, not only the last: "sub/.env/creds" is a secret too, and a Grep on "sub/.env" reads all of it.
    // Inside the repo only the part below the root counts, or a repo kept under a folder named ".envx" could not be read.
    const judged = target.absolutes.map((a) => {
      const rel = path.relative(ROOT, a);
      return rel === '' || isInside(ROOT, a) ? rel : a;
    });
    if (judged.some((f) => canonical(f).split('/').some(isEnvSecret))) deny(`${tool} negato su ${shown(p)}. ${ENV_DENIED}`);
    // The exact name in any case (.GIT, ".git."), never .github or .gitignore. Hardening: Bash can still read it.
    if (inGitFolder(judged)) deny(`${tool} negato su ${shown(p)}. ${GIT_READ_DENIED}`);
    if (target.basenames.some(isKeyFile)) deny(`${tool} negato su ${shown(p)}. ${KEY_DENIED}`);
  }
  const pattern = tool === 'Glob' ? input.pattern : input.glob;
  if (pattern !== undefined && pattern !== null) {
    if (typeof pattern !== 'string') deny(`${tool}: pattern non valido, negato per prudenza.`);
    // Grep splits its glob on whitespace, then splits each piece without braces on commas, and hands every piece to
    // ripgrep as its own --glob: each one is judged on its own.
    const pieces = tool === 'Grep' ? pattern.split(/\s+/).filter(Boolean).flatMap((p) => (p.includes('{') ? [p] : p.split(',').filter(Boolean))) : [pattern];
    if (pieces.some((p) => patternNamesEnv(p, { wildcards: tool === 'Grep' }))) deny(`${tool} negato sul pattern ${shown(pattern)}, che può raggiungere un file .env. ${ENV_DENIED}`);
    if (tool === 'Grep') {
      const positive = pieces.filter((p) => !p.startsWith('!'));
      // Also caught when a Claude Code that ignores updatedInput runs the search as it was asked.
      if (positive.some(onlyStars)) deny(`Grep negato sul glob ${shown(pattern)}: un glob fatto solo di "*" non filtra niente e fa leggere anche i file nascosti e ignorati da git, compresi i .env. Per cercare in tutti i file ometti il glob.`);
      if (positive.length > 0) grepRewrite(input, cwd);
    }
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
