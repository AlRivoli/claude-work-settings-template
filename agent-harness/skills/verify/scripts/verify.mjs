#!/usr/bin/env node
// agent-harness verify: proves, layer by layer (S1-S11), that the harness of a repo stops the mistakes it exists
// for. Static checks only read the repo. Every probe that runs a hook, the check or a commit runs in a temporary
// copy, removed at the end; the repo is left as it was, and `git status` before and after must match.
//
//   node verify.mjs [--repo <dir>]
//
// One line per layer (PASS, WARN, FAIL), details only for what does not pass. Exit 0 without FAILs, 1 with at
// least one, 2 when it cannot run. It runs the repo's code (check, tools, hooks): trusted repos only.
// The tools come from the plugin (lib.mjs, apply-layer.mjs); the repo's copies are what is under test.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigError, allowedPrograms, canonical, expandBraces, globMatch, isEnvSecret, isInside, loadConfig, protectionRules, resolveProgram, runProgram, sanitize,
} from '../../setup/assets/claude/hooks/lib.mjs';
import * as PLUGIN_LIB from '../../setup/assets/claude/hooks/lib.mjs';
import {
  ENV_SECRET_NAMES, EXAMPLES, KEY_NAMES, LAYERS, OUR_HOOK_SCRIPTS, SETTINGS_FRAGMENTS, denyRules, hidesExamples, hookEntries, hookScripts, staleInstructions,
} from '../../setup/scripts/apply-layer.mjs';

class Fatal extends Error {}

const WIN = process.platform === 'win32';
const PROBE_DIR = 'harness-verify-probe';
const SUB = 'harness-verify-sub';
const CHECK_TIMEOUT_MS = 15 * 60_000;
const GITLAB_PIN_MAX_DAYS = 90;
const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
// Which layers a harness hook script serves: guard.mjs is both the write guard (S4) and the read guard (S7).
const SCRIPT_LAYERS = { 'guard.mjs': [4, 7], 'file-check.mjs': [5], 'stop-check.mjs': [6] };

const findings = Object.fromEntries(Object.keys(LAYERS).map((n) => [n, []]));
const fail = (n, text) => findings[n].push({ level: 'FAIL', text });
const warn = (n, text) => findings[n].push({ level: 'WARN', text });
// Repo data in a message: one line, no control characters, short.
const q = (v, max = 80) => JSON.stringify(sanitize(String(v)).replace(/\n/g, ' ').slice(0, max));
// A CODEOWNERS owner: @user, @org/team or an e-mail.
const isOwner = (o) => /^@\S|^[^@\s]+@[^@\s]+$/.test(o);
const listed = (items, max = 5) => items.slice(0, max).join(', ') + (items.length > max ? ` e altri ${items.length - max}` : '');

// ---------------------------------------------------------------------------------------------------- helpers

function git(cwd, args, config = []) {
  const program = resolveProgram('git', cwd);
  if (!program) throw new Fatal('git non è nel PATH.');
  const r = spawnSync(program.command, [...['core.useReplaceRefs=false', ...config].flatMap((c) => ['-c', c]), ...args], {
    cwd, encoding: 'utf8', shell: false, timeout: 120_000, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    // Never waits on a person: stdin closed, no credential prompt.
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' }, // replace refs could show other objects
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** A regular file of the repo (never through a link), or null. */
function readText(root, rel, maxBytes = 1024 * 1024) {
  const file = path.join(root, ...rel.split('/'));
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxBytes) return null;
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const isRegularFile = (root, rel) => Boolean(fs.lstatSync(path.join(root, ...rel.split('/')), { throwIfNoEntry: false })?.isFile());

function readJsonFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { value: null };
  if (!stat.isFile() || stat.size > 1024 * 1024) return { value: null, problem: 'non è un file regolare' };
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? { value } : { value: null, problem: 'non contiene un oggetto JSON' };
  } catch {
    return { value: null, problem: 'non è JSON valido' };
  }
}

// Hooks started by the probes and still running: an interrupt stops them before removing the folder they run in.
const running = new Set();

/** Runs a Node script with JSON on stdin; never throws. */
function runNode(file, args, { cwd, input = '', env, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [file, ...args], { cwd, env, shell: false, windowsHide: true, timeout: timeoutMs });
    running.add(child);
    child.on('exit', () => running.delete(child));
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => resolve({ status: null, stdout, stderr }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.on('error', () => {}); // a hook that exits before reading stdin
    child.stdin.end(input);
  });
}

async function inBatches(items, fn, size = 8) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/** Status, diff and HEAD of the repo: equal before and after, or verify changed something. */
function snapshot(root) {
  const quiet = ['--no-optional-locks'];
  const status = git(root, [...quiet, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const diff = git(root, [...quiet, 'diff', 'HEAD', '--binary', '--no-ext-diff']);
  const head = git(root, ['rev-parse', '-q', '--verify', 'HEAD']);
  return crypto.createHash('sha256').update(`${status.stdout}\0${diff.stdout}\0${head.stdout}`).digest('hex');
}

// ---------------------------------------------------------------------------------------------------- S1, S11

function checkAgents(root) {
  const raw = readText(root, 'AGENTS.md');
  if (raw === null) return fail(1, 'manca AGENTS.md: /agent-harness:setup 1');
  const lines = raw.replace(/\n+$/, '').split('\n').length;
  if (lines > 150) fail(1, `AGENTS.md ha ${lines} righe: al massimo 150, si carica a ogni sessione`);
  const text = raw.replace(/<!--[\s\S]*?-->/g, '');
  for (const block of ['Come leggere il repo', 'Limiti di autonomia']) {
    if (!new RegExp(`^#{2,3} ${block}\\s*$`, 'm').test(text)) fail(1, `manca il blocco «## ${block}»`);
  }
  if (/\{\{[^}\n]*\}\}/.test(text)) fail(1, 'segnaposto {{…}} non compilati: diventano fatti del repo');
  const dead = [];
  for (const [, target] of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    let rel;
    try {
      rel = decodeURIComponent(target.split('#')[0]);
    } catch {
      rel = target;
    }
    const abs = path.resolve(root, rel);
    if ((abs !== root && !isInside(root, abs)) || !fs.existsSync(abs)) dead.push(target);
  }
  if (dead.length > 0) fail(1, `link che non portano a un file del repo: ${listed(dead.map((d) => q(d, 60)))}`);
  // A WARN, not a FAIL: the lines are the person's to rewrite, and setup never touches an existing AGENTS.md.
  const stale = staleInstructions(root, raw);
  const where = (list) => listed(list.map((s) => `riga ${s.line} (${s.why.map((w) => q(w, 60)).join(', ')})`));
  const say = 'istruzioni che non valgono più, comandi di un altro harness o file che non esistono: correggile a mano';
  if (stale.some((s) => !s.learn)) warn(1, `AGENTS.md ha ${say}: ${where(stale.filter((s) => !s.learn))}`);
  if (stale.some((s) => s.learn)) warn(11, `AGENTS.md, «Quando sbagli», ha ${say}: ${where(stale.filter((s) => s.learn))}`);
  const claude = readText(root, 'CLAUDE.md');
  if (claude === null || !/^@AGENTS\.md\s*$/m.test(claude)) fail(1, 'CLAUDE.md non importa AGENTS.md: serve la riga «@AGENTS.md»');
}

/** The `paths` patterns in the front matter of a rule file. */
function rulePaths(text) {
  const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!front) return [];
  const lines = front.split('\n');
  const at = lines.findIndex((l) => /^paths\s*:/.test(l));
  if (at === -1) return [];
  const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');
  const inline = lines[at].replace(/^paths\s*:/, '').trim();
  if (inline) return inline.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
  const out = [];
  for (const l of lines.slice(at + 1)) {
    const m = l.match(/^\s+-\s+(.+)$/);
    if (!m) break;
    out.push(unquote(m[1]));
  }
  return out;
}

const LOG_LINE = /^- (\d{4}-\d{2}-\d{2}) · \S.*? · causa: \S.*? · layer: (?:nessuno|regola (\S+)|check \S+)$/;

/** A real calendar date, not after today's local date. */
function isPastDate(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd && ymd <= today;
}

function checkLog(root, tracked) {
  const agents = readText(root, 'AGENTS.md');
  if (agents !== null && !/^## Quando sbagli\s*$/m.test(agents)) fail(11, 'AGENTS.md non ha la sezione «## Quando sbagli»: /agent-harness:setup 11');
  const log = readText(root, 'docs/harness-log.md');
  if (log === null) return fail(11, 'manca docs/harness-log.md: /agent-harness:setup 11');
  const section = log.replace(/<!--[\s\S]*?-->/g, '').split(/^## Registro\s*$/m)[1];
  if (section === undefined) return fail(11, 'docs/harness-log.md non ha la sezione «## Registro»');
  const body = section.split(/^## /m)[0].split('\n');
  const bad = [];
  body.forEach((line, i) => {
    if (!/^\s*[-*+]\s/.test(line)) return;
    const m = line.trimEnd().match(LOG_LINE);
    if (!m || !isPastDate(m[1])) return bad.push(`riga ${i + 1} del registro: ${q(line, 60)}`);
    if (!m[2]) return;
    const rule = m[2];
    const abs = path.resolve(root, rule);
    if (!isInside(root, abs) || !isRegularFile(root, path.relative(root, abs).split(path.sep).join('/'))) return bad.push(`regola ${q(rule)}: non è un file del repo`);
    const patterns = rulePaths(readText(root, path.relative(root, abs).split(path.sep).join('/')) ?? '');
    if (patterns.length === 0) return bad.push(`regola ${q(rule)}: niente «paths» nel front matter`);
    const finds = (p) => {
      try {
        return tracked.some((f) => globMatch(p, f));
      } catch {
        return false; // too many {a,b} alternatives
      }
    };
    const empty = patterns.filter((p) => !finds(p));
    if (empty.length > 0) bad.push(`regola ${q(rule)}: paths che non trovano file tracciati: ${listed(empty.map((p) => q(p, 40)))}`);
  });
  if (bad.length > 0) {
    fail(11, `${bad.length} righe non valide. Formato: - AAAA-MM-GG · cosa · causa: … · layer: nessuno | regola <file> | check <nome>`);
    for (const b of bad.slice(0, 5)) fail(11, b);
  }
}

// ---------------------------------------------------------------------------------------------------- settings

function readProjectSettings(root) {
  const merged = { hooks: {}, deny: [], env: {}, off: [], broken: [] };
  for (const rel of SETTINGS_FILES) {
    const { value, problem } = readJsonFile(path.join(root, ...rel.split('/')));
    if (problem) merged.broken.push(`${rel} ${problem}`);
    if (!value) continue;
    if (value.disableAllHooks === true) merged.off.push(rel);
    for (const [event, entries] of Object.entries(value.hooks ?? {})) if (Array.isArray(entries)) (merged.hooks[event] ??= []).push(...entries);
    if (Array.isArray(value.permissions?.deny)) merged.deny.push(...value.permissions.deny.filter((r) => typeof r === 'string'));
    if (value.env && typeof value.env === 'object') Object.assign(merged.env, value.env);
  }
  return merged;
}

const handlers = (entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []);
/** Every command string in a settings "hooks" object, whatever its shape. */
const hookCommands = (hooks) => (hooks && typeof hooks === 'object' ? Object.values(hooks) : [])
  .flatMap((entries) => (Array.isArray(entries) ? entries : []))
  .flatMap(handlers)
  .map((h) => String(h?.command ?? ''));

/** Only two facts from the user's settings, plus whether the global rules hook is there. Nothing is printed. */
function readUserSettings() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const { value } = readJsonFile(path.join(dir, 'settings.json'));
  const commands = hookCommands(value?.hooks);
  return {
    hooksOff: value?.disableAllHooks === true,
    noStopVariable: Boolean(value?.env && Object.hasOwn(value.env, 'HARNESS_NO_STOP_CHECK')),
    rulesHook: commands.some((c) => /[\\/]regole\.py\b/.test(c)),
  };
}

function checkSettings(root, settings, user) {
  for (const n of [4, 5, 6, 7]) {
    for (const b of settings.broken) fail(n, `${b}: Claude Code non lo carica`);
    for (const rel of settings.off) fail(n, `${rel} ha "disableAllHooks": true: gli hook dell'harness sono spenti`);
    if (user.hooksOff) warn(n, 'i settings dell\'utente hanno "disableAllHooks": true: gli hook sono spenti su questa macchina');
  }
  const commands = hookCommands(settings.hooks);
  for (const n of [4, 5, 6, 7]) {
    for (const [event, entries] of Object.entries(SETTINGS_FRAGMENTS[n].hooks)) {
      for (const want of entries) {
        const literal = want.hooks[0].command;
        const script = literal.match(/hooks\/([\w-]+\.mjs)"$/)[1];
        const tools = want.matcher ? want.matcher.split('|') : [];
        const registered = (settings.hooks[event] ?? []).some((e) => {
          const matcher = String(e?.matcher ?? '').split('|').map((s) => s.trim());
          return tools.every((t) => matcher.includes(t)) && handlers(e).some((h) => h?.type === 'command' && h.command === literal);
        });
        if (!registered) fail(n, `${event}${want.matcher ? ` su ${want.matcher}` : ''}: manca il comando fisso ${literal} in .claude/settings.json`);
        if (!isRegularFile(root, `.claude/hooks/${script}`)) fail(n, `.claude/hooks/${script} non esiste o non è un file regolare`);
      }
    }
  }
  // Task 3 open point: the command is a fixed literal, never a variant that a shell or the cwd could change.
  for (const command of commands) {
    for (const [script, layers] of Object.entries(SCRIPT_LAYERS)) {
      // The harness script by name, not one that only ends the same way (skill-install-guard.mjs).
      if (!new RegExp(`(?:^|[\\\\/"'\\s])${script.replace('.', '\\.')}\\b`).test(command)) continue;
      const literal = `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${script}"`;
      if (command !== literal) for (const n of layers) fail(n, `comando ${q(command)} diverso dal letterale fisso ${literal}`);
    }
  }
  const missing = denyRules().filter((r) => !settings.deny.includes(r));
  if (missing.length > 0) fail(7, `${missing.length} regole deny mancanti in .claude/settings.json, es. ${listed(missing, 3)}: /agent-harness:setup 7`);
  // The same predicate S7 applies before it writes: setup and verify cannot disagree on it.
  const hiding = settings.deny.filter(hidesExamples);
  if (hiding.length > 0) fail(7, `deny che nascondono .env.example, .env.sample o .env.template: ${listed(hiding.map((h) => q(h, 40)))}. /agent-harness:setup 7 --replace-env-deny, dopo un sì`);
  if (process.env.HARNESS_NO_STOP_CHECK || Object.hasOwn(settings.env, 'HARNESS_NO_STOP_CHECK') || user.noStopVariable) {
    warn(6, 'HARNESS_NO_STOP_CHECK è nell\'ambiente o in un file di settings: con stop.allowUnattendedSkip lo Stop non controlla niente');
  }
}

const NAMED_LIB_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*["']\.\/lib\.mjs["']/g;
const EVENT_LAYER = { PreToolUse: 4, PostToolUse: 5, Stop: 6, SubagentStop: 6 };

/** Why a hook script fails on every call, or null. Parsed, never run. */
function hookScriptProblem(root, script, ourLib) {
  if (!isRegularFile(root, script)) return `${script} non esiste o non è un file regolare`;
  if (!/\.(?:mjs|cjs|js)$/.test(script)) return null;
  // --check only parses the file: no import is loaded, no line of it runs.
  const r = spawnSync(process.execPath, ['--check', path.join(root, ...script.split('/'))], { cwd: root, shell: false, timeout: 30_000, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
  if (r.status !== 0) return `${script} non passa node --check (errore di sintassi)`;
  if (!ourLib || path.posix.dirname(script) !== '.claude/hooks') return null;
  const names = [...(readText(root, script) ?? '').matchAll(NAMED_LIB_IMPORT)]
    .flatMap((m) => m[1].split(','))
    .map((spec) => spec.trim().split(/\s+as\s+/)[0].trim())
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  const missing = [...new Set(names.filter((name) => !Object.hasOwn(PLUGIN_LIB, name)))];
  return missing.length > 0 ? `${script} importa da ./lib.mjs ${listed(missing)}, che la lib.mjs di agent-harness non esporta: quel nome ora è suo` : null;
}

/**
 * Hook commands in the project settings that end in an error on every call: a script that does not exist, a Node
 * script that does not parse, or one that imports from ./lib.mjs a name that agent-harness's lib.mjs, which took that
 * file name, does not export. [{ layer, text }], WARNs on the layer of their event. Never runs a hook. The harness's
 * own scripts are left out: the fixed literal, the file and the copy of the plugin already FAIL them.
 */
export function brokenHooks(root) {
  const out = [];
  const problems = new Map();
  const ourLib = (readText(root, '.claude/hooks/lib.mjs') ?? '').startsWith('// agent-harness:');
  for (const rel of SETTINGS_FILES) {
    for (const h of hookEntries(readJsonFile(path.join(root, ...rel.split('/'))).value)) {
      for (const script of hookScripts(h.command)) {
        if (script.startsWith('.claude/hooks/') && OUR_HOOK_SCRIPTS.has(script.slice('.claude/hooks/'.length))) continue;
        if (!isInside(root, path.resolve(root, script))) continue;
        if (!problems.has(script)) problems.set(script, hookScriptProblem(root, script, ourLib));
        const problem = problems.get(script);
        if (!problem) continue;
        // A read guard (Read, Grep, Glob only) is S7's; any other event without a layer of its own goes with S4.
        const tools = h.matcher.split('|').map((s) => s.trim()).filter(Boolean);
        const layer = h.event === 'PreToolUse' && tools.length > 0 && tools.every((tool) => ['Read', 'Grep', 'Glob'].includes(tool)) ? 7 : EVENT_LAYER[h.event] ?? 4;
        out.push({ layer, text: `${rel}: ${h.event}${h.matcher ? ` su ${h.matcher}` : ''} → ${q(h.command, 80)}: ${problem}. Finisce in errore a ogni chiamata: correggilo o togli la registrazione` });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- S2, S3, S5, S8, S9, S10

function checkConfigStatic(root, config) {
  if (!isRegularFile(root, '.claude/hooks/lib.mjs')) fail(2, 'manca .claude/hooks/lib.mjs: /agent-harness:setup 2');
  if (config.profiles.includes('python')) {
    const pyproject = readText(root, 'pyproject.toml') ?? '';
    const tools = [...pyproject.matchAll(/^\[tool\.(ruff|mypy|pyright|pytest|coverage|vulture|importlinter)\b/gm)].map((m) => m[1]);
    if (tools.length > 0) warn(2, `pyproject.toml configura ${listed([...new Set(tools)])}: quel file resta modificabile, sposta la configurazione in un file protetto`);
    if (/^python/.test(config.check.argv[0]) && !config.check.argv.includes('-I')) warn(3, 'il check Python non gira con python -I');
  }
  if (!isRegularFile(root, config.check.file)) fail(3, `manca ${q(config.check.file)}: /agent-harness:setup 3`);
  if (config.fileChecks.length === 0) warn(5, 'nessun check sul file in .claude/harness.json');
  const absent = [...new Set(config.fileChecks.flatMap((c) => [c.fix?.[0], c.check?.[0]]).filter(Boolean))].filter((p) => !resolveProgram(p, root));
  if (absent.length > 0) warn(5, `strumenti assenti, il check sul file li salta: ${listed(absent)}`);
}

function checkPreCommitStatic(root) {
  const hook = readText(root, '.githooks/pre-commit');
  if (hook === null || !hook.includes('.claude/hooks/pre-commit.mjs')) fail(8, 'manca .githooks/pre-commit che avvia .claude/hooks/pre-commit.mjs: /agent-harness:setup 8');
  if (!isRegularFile(root, '.claude/hooks/pre-commit.mjs')) fail(8, 'manca .claude/hooks/pre-commit.mjs: /agent-harness:setup 8');
  const hooksPath = git(root, ['config', '--get', 'core.hooksPath']).stdout.trim();
  if (hooksPath && path.relative(root, path.resolve(root, hooksPath)) === '.githooks') return;
  const dir = (flag) => path.resolve(root, git(root, ['rev-parse', flag]).stdout.trim());
  const linked = dir('--git-dir') !== dir('--git-common-dir');
  const message = 'il pre-commit non è attivo: lo attiva l\'umano con git config core.hooksPath .githooks';
  if (linked) warn(8, `${message} (worktree collegato: la configurazione è condivisa, decide l'umano)`);
  else fail(8, message);
}

function checkCi(root, config) {
  const command = config.check.argv.join(' ');
  const workflowDir = path.join(root, '.github', 'workflows');
  const workflows = fs.existsSync(workflowDir)
    ? fs.readdirSync(workflowDir).filter((f) => /\.ya?ml$/i.test(f)).map((f) => `.github/workflows/${f}`)
    : [];
  const gitlab = readText(root, '.gitlab-ci.yml');
  if (workflows.length === 0 && gitlab === null) return fail(9, 'nessuna CI: /agent-harness:setup 9');
  if (config.ci.includes('github') && workflows.length === 0) fail(9, 'harness.json dichiara la CI GitHub ma .github/workflows è vuota');
  if (config.ci.includes('gitlab') && gitlab === null) fail(9, 'harness.json dichiara la CI GitLab ma manca .gitlab-ci.yml');
  const runsCheck = (text) => text.split('\n').some((l) => l.trim().replace(/^-\s*/, '').replace(/^run:\s*/, '').trim() === command);

  if (workflows.length > 0) {
    let calls = false;
    for (const rel of workflows) {
      const text = readText(root, rel) ?? '';
      calls ||= runsCheck(text);
      for (const line of text.split('\n')) {
        const uses = line.match(/^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)/)?.[1];
        if (!uses || uses.startsWith('./')) continue;
        const pinned = uses.startsWith('docker://') ? /@sha256:[0-9a-f]{64}$/.test(uses) : /@[0-9a-f]{40}$/.test(uses);
        if (!pinned) fail(9, `${rel}: ${q(uses)} non è fissata per SHA di 40 caratteri (o per digest)`);
        else if (!/#\s*\S/.test(line)) warn(9, `${rel}: ${q(uses)} senza la versione in commento`);
      }
      if (!/^permissions:/m.test(text)) fail(9, `${rel}: manca "permissions:" in testa (contents: read)`);
      if (/^\s*[\w-]+:\s*write\b|write-all/m.test(text)) fail(9, `${rel}: permessi di scrittura`);
      if (/pull_request_target/.test(text)) fail(9, `${rel}: usa pull_request_target`);
    }
    if (!calls) fail(9, `nessun job GitHub lancia il check unico (${command})`);
    const dependabot = readText(root, '.github/dependabot.yml');
    if (dependabot === null || !/github-actions/.test(dependabot)) warn(9, '.github/dependabot.yml non aggiorna i pin delle action');
  }

  // The gate on protected files is the code owner review: a missing file, or the placeholder setup writes, leaves
  // nobody to ask. Each platform reads the first file it finds, in this order.
  const ownersPlaces = { github: ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'], gitlab: ['CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS'] };
  for (const [platform, present] of [['github', workflows.length > 0], ['gitlab', gitlab !== null]]) {
    if (!present) continue;
    const rel = ownersPlaces[platform].find((r) => isRegularFile(root, r));
    const rules = rel ? (readText(root, rel) ?? '').split('\n').filter((l) => !/^\s*#/.test(l)) : [];
    if (!rel) fail(9, `manca CODEOWNERS (${ownersPlaces[platform].join(', ')}): senza, nessuno approva i cambi ai file protetti. /agent-harness:setup 9, poi metti un owner vero`);
    else if (rules.some((l) => /@OWNER\b/.test(l))) fail(9, `${rel} ha ancora il segnaposto @OWNER: sostituiscilo con una persona o un team`);
    // A rule is a pattern followed by owners (@user, @org/team or an e-mail): a pattern alone names nobody.
    else if (!rules.some((l) => l.trim().split(/\s+/).slice(1).some(isOwner))) {
      fail(9, `${rel} non assegna nessun owner: ogni regola vuole una persona o un team dopo il percorso`);
    } else {
      // The last matching rule wins: a later rule without owners takes the owner away from what it matches, protected
      // files included. Every rule names one, or sits in a GitLab section ("[Name] @team") that gives it its owners.
      let sectionOwned = false;
      const unowned = rules.map((l) => l.trim()).filter((l) => {
        // Sections exist only on GitLab: GitHub reads "[Docs] @team" as a rule, and a rule under it keeps no owner.
        const section = platform === 'gitlab' && l.match(/^\^?\[[^\]]*\](?:\[\d+\])?(.*)$/);
        if (section) sectionOwned = section[1].trim().split(/\s+/).some(isOwner);
        return l !== '' && !section && !sectionOwned && !l.split(/\s+/).slice(1).some(isOwner);
      });
      if (unowned.length > 0) fail(9, `${rel} ha regole senza owner, che tolgono l'owner ai file che corrispondono: ${listed(unowned.map((l) => q(l, 60)))}. Metti una persona o un team dopo ogni percorso`);
    }
  }

  if (gitlab !== null) {
    if (!runsCheck(gitlab)) fail(9, `.gitlab-ci.yml non lancia il check unico (${command})`);
    const lines = gitlab.split('\n');
    lines.forEach((line, i) => {
      const m = line.match(/^\s*image:\s*(.*)$/);
      if (!m) return;
      let image = m[1].replace(/#.*$/, '').trim();
      if (!image) image = lines[i + 1]?.match(/^\s*name:\s*(\S+)/)?.[1] ?? '';
      image = image.replace(/^["']|["']$/g, '');
      if (!/@sha256:[0-9a-f]{64}$/.test(image)) return fail(9, `.gitlab-ci.yml riga ${i + 1}: immagine ${q(image, 60)} non fissata per digest`);
      const date = `${lines[i - 1] ?? ''} ${line}`.match(/pinned:\s*(\d{4}-\d{2}-\d{2})/)?.[1];
      const age = date ? (Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000 : 0;
      if (age > GITLAB_PIN_MAX_DAYS) warn(9, `.gitlab-ci.yml riga ${i + 1}: digest fissato il ${date}, più di ${GITLAB_PIN_MAX_DAYS} giorni fa: aggiornalo e cambia la data`);
    });
  }
}

const PLUGIN_ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'setup', 'assets');
// Files setup always brings to the plugin's version, and the layers that rely on each. The hooks run whatever is on
// disk and Bash can rewrite them: the guard does not see Bash, and a rewritten stop-check.mjs judges itself.
const OWNED_FILES = [
  ['.claude/hooks/lib.mjs', 'claude/hooks/lib.mjs', [2]],
  ['.claude/hooks/py-shadow.py', 'claude/hooks/py-shadow.py', [3]],
  ['.claude/hooks/guard.mjs', 'claude/hooks/guard.mjs', [4, 7]],
  ['.claude/hooks/file-check.mjs', 'claude/hooks/file-check.mjs', [5]],
  ['.claude/hooks/stop-check.mjs', 'claude/hooks/stop-check.mjs', [6]],
  ['.claude/hooks/pre-commit.mjs', 'claude/hooks/pre-commit.mjs', [8]],
  ['.githooks/pre-commit', 'githooks/pre-commit', [8]],
  ['.claude/hooks/weakening.mjs', 'claude/hooks/weakening.mjs', [6, 9, 10]],
  ['.claude/agents/adversarial-reviewer.md', 'claude/agents/adversarial-reviewer.md', [10]],
  ['.claude/commands/adversarial-review.md', 'claude/commands/adversarial-review.md', [10]],
];

const MAX_OWNED_BYTES = 64 * 1024 * 1024;

/**
 * The steps of a generated check, cut out of its text so the rest can be compared with the plugin's template, or
 * { problem } when they are not plain data: the steps are code in check.mjs and check.py, and code there would run
 * with the check. Null when the check is not one setup generates.
 */
function checkSteps(rel, text) {
  const shapes = {
    'scripts/check.mjs': [/\/\* @steps \*\/ (\[[\s\S]*?\]);/, '/* @steps */ [];', (s) => s !== null && typeof s === 'object' && !Array.isArray(s)
      && Object.keys(s).every((k) => k === 'name' || k === 'argv') && typeof s.name === 'string' && Array.isArray(s.argv) && s.argv.every((a) => typeof a === 'string')],
    'scripts/check.py': [/^STEPS = (\[(?:  # @steps\n[\s\S]*?^\]|\]  # @steps))$/m, 'STEPS = []  # @steps', (s) => Array.isArray(s) && s.length === 2
      && typeof s[0] === 'string' && Array.isArray(s[1]) && s[1].every((a) => typeof a === 'string')],
  };
  if (!shapes[rel]) return null;
  const [where, empty, isStep] = shapes[rel];
  const m = text.match(where);
  if (!m) return { problem: `${rel}: non trovo i passi del check (@steps)` };
  let steps;
  try {
    steps = JSON.parse(m[1].replace(/  # @steps\n/, '\n').replace(/  # @steps$/, '').replace(/,\s*\]$/, ']'));
  } catch {
    steps = null;
  }
  if (!Array.isArray(steps) || !steps.every(isStep)) return { problem: `${rel}: i passi del check non sono solo dati (nome e argv), e il codice lì gira con il check` };
  return { text: text.replace(m[0], empty) };
}

/**
 * Every harness-owned file present in the repo is the plugin's, apart from line endings and a BOM, whatever its
 * size; so is the generated check file, apart from its steps. A link or a folder in place of one is a FAIL.
 */
function checkOwnedCopies(root, config) {
  const normal = (text) => text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const digest = (text) => crypto.createHash('sha256').update(normal(text)).digest('hex');
  const owned = [...OWNED_FILES];
  if (config && ['scripts/check.mjs', 'scripts/check.py'].includes(config.check.file)) owned.push([config.check.file, config.check.file, [3]]);
  for (const [rel, asset, layers] of owned) {
    const stat = fs.lstatSync(path.join(root, ...rel.split('/')), { throwIfNoEntry: false });
    if (!stat) continue; // a missing file is reported by the layer that needs it
    const redo = `rilancia /agent-harness:setup ${layers[0]}`;
    if (!stat.isFile() || stat.size > MAX_OWNED_BYTES) {
      for (const n of layers) fail(n, `${rel} non è un file regolare di dimensione normale: gli hook non lo possono confrontare con il plugin. ${redo}`);
      continue;
    }
    let installed = normal(fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'));
    const steps = checkSteps(rel, installed);
    if (steps?.problem) {
      for (const n of layers) fail(n, steps.problem);
      continue;
    }
    if (steps) installed = steps.text;
    if (digest(installed) === digest(fs.readFileSync(path.join(PLUGIN_ASSETS, ...asset.split('/')), 'utf8'))) continue;
    for (const n of layers) fail(n, `${rel} è diverso da quello del plugin: gli hook eseguono il file così com'è sul disco. Se non è un aggiornamento voluto da una persona, ${redo}`);
  }
}

function checkReviewerStatic(root) {
  const agent = readText(root, '.claude/agents/adversarial-reviewer.md');
  if (agent === null) fail(10, 'manca .claude/agents/adversarial-reviewer.md: /agent-harness:setup 10');
  else {
    const tools = agent.match(/^---\n[\s\S]*?^tools:\s*(.*)$/m)?.[1];
    const list = tools ? tools.split(',').map((t) => t.trim()).filter(Boolean) : [];
    if (list.length === 0) fail(10, 'il revisore non elenca "tools:": erediterebbe anche gli strumenti di scrittura');
    else if (list.some((t) => !['Read', 'Grep', 'Glob'].includes(t))) fail(10, `il revisore ha strumenti oltre a Read, Grep e Glob: ${listed(list.map((t) => q(t, 30)))}`);
  }
  if (!isRegularFile(root, '.claude/commands/adversarial-review.md')) fail(10, 'manca .claude/commands/adversarial-review.md: /agent-harness:setup 10');
  if (!isRegularFile(root, '.claude/hooks/weakening.mjs')) fail(10, 'manca .claude/hooks/weakening.mjs: /agent-harness:setup 10');
}

// ---------------------------------------------------------------------------------------------------- sandbox

const SANDBOX_GIT = (noHooks) => [`core.hooksPath=${noHooks}`, 'commit.gpgsign=false', 'user.name=agent-harness verify',
  'user.email=verify@example.invalid', 'core.autocrlf=false', 'core.quotepath=off'];

// Credential files that are not .env or key files: they stay out of the temporary copy too.
const CREDENTIAL_NAMES = ['.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.pgpass', 'credentials', 'credentials.json', 'kubeconfig',
  '*.tfvars', '*.tfvars.json', '*.ovpn'];
// Credential files known by their folder rather than by their name alone.
const CREDENTIAL_PATHS = ['**/.docker/config.json', '**/.kube/config'];
const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
// Generated by a framework's prepare step and read by its tsconfig; build output and caches inside them stay out.
const GENERATED_DIRS = ['.nuxt', '.svelte-kit', '.astro'];
const GENERATED_SKIP = new Set(['dist', 'output', 'cache']);
const GENERATED_MAX_BYTES = 64 * 1024 * 1024;

/** A temporary copy of the repo's files (no secrets), committed, with node_modules and .venv linked. */
export function makeSandbox(root) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-harness-verify-')));
  const box = { base, dir: path.join(base, 'repo'), noHooks: path.join(base, 'no-hooks'), links: [] };
  // Ctrl+C, a kill or a closed terminal during the probes: remove the copy and unlink node_modules/.venv first.
  box.onSignal = (signal) => {
    for (const child of running) child.kill();
    try {
      removeSandbox(box);
    } catch (error) {
      console.error(`agent-harness verify: interrotto, ma la copia temporanea non si cancella (${error.code}): cerca agent-harness-verify-* nella cartella temporanea.`);
    }
    process.exit(SIGNALS[signal] ?? 130);
  };
  for (const signal of Object.keys(SIGNALS)) process.on(signal, box.onSignal);
  try {
    fillSandbox(root, box);
  } catch (error) {
    removeSandbox(box);
    throw error;
  }
  return box;
}

function fillSandbox(root, box) {
  fs.mkdirSync(box.dir);
  fs.mkdirSync(box.noHooks);
  const files = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], ['core.quotepath=off']);
  if (files.status !== 0) throw new Fatal('git ls-files non risponde.');
  // never copy a secret to temp
  const secret = (rel) => {
    const name = canonical(path.posix.basename(rel));
    return isEnvSecret(name) || [...KEY_NAMES, ...CREDENTIAL_NAMES].some((g) => globMatch(g, name)) || CREDENTIAL_PATHS.some((g) => globMatch(g, canonical(rel)));
  };
  const copy = (rel) => {
    const to = path.join(box.dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, ...rel.split('/')), to);
  };
  for (const rel of new Set(files.stdout.split('\0').filter(Boolean))) {
    if (secret(rel) || !fs.lstatSync(path.join(root, ...rel.split('/')), { throwIfNoEntry: false })?.isFile()) continue;
    copy(rel);
  }
  // Folders a framework generates (nuxt prepare, svelte-kit sync), ignored by git, that its tsconfig and test config
  // read: without them types and test are red only in the copy. Copied, never linked: a tool that rewrites them (nuxt
  // typecheck) would write into the repo, where the ignored folder escapes the before/after comparison. Generated
  // files can still hold values taken from the environment, which a name filter cannot see.
  for (const dir of GENERATED_DIRS) {
    if (!fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false })?.isDirectory()) continue;
    const found = [];
    const walk = (rel) => {
      for (const entry of fs.readdirSync(path.join(root, ...rel.split('/')), { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory() && !GENERATED_SKIP.has(entry.name)) walk(child);
        else if (entry.isFile() && !secret(child)) found.push(child);
      }
    };
    walk(dir);
    const bytes = found.reduce((sum, rel) => sum + fs.statSync(path.join(root, ...rel.split('/'))).size, 0);
    if (bytes > GENERATED_MAX_BYTES) warn(3, `${dir} pesa più di ${GENERATED_MAX_BYTES / 1024 / 1024} MiB e non va nella copia: i passi che la leggono possono essere rossi solo lì`);
    else found.forEach(copy);
  }
  // ponytail: only the root node_modules and .venv; a monorepo with per-package installs may miss tools (WARN).
  for (const name of ['node_modules', '.venv']) {
    const from = path.join(root, name);
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
    const link = path.join(box.dir, name);
    fs.symlinkSync(fs.realpathSync.native(from), link, WIN ? 'junction' : 'dir');
    box.links.push(link);
  }
  box.git = (args, extra = []) => git(box.dir, args, [...SANDBOX_GIT(box.noHooks), ...extra]);
  if (box.git(['init', '-q', '--template=']).status !== 0) throw new Fatal('git init non riesce nella cartella temporanea.');
  // The hooks run plain git in the copy: no line-ending conversion that could make a copied file look changed.
  box.git(['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(box.dir, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(box.dir, '.git', 'info', 'exclude'),'\n/node_modules\n/.venv\n');
  box.commit = (message) => {
    box.git(['add', '-A']);
    return box.git(['commit', '-q', '--no-verify', '--allow-empty', '-m', message]);
  };
  if (box.commit('verify baseline').status !== 0) throw new Fatal('il commit di prova non riesce nella cartella temporanea.');
}

/** Removes a link or junction itself, never what it points to. */
function removeLink(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') fs.rmdirSync(file);
  }
}

/** Links first, so the recursive removal can never walk into the real node_modules or .venv. */
export function removeSandbox(box) {
  for (const signal of Object.keys(SIGNALS)) process.off(signal, box.onSignal);
  for (const link of box.links) removeLink(link);
  fs.rmSync(box.base, { recursive: true, force: true, maxRetries: 5 });
}

/** S3: the repo's real check, once, in the copy. */
function probeCheck(box, config) {
  const r = runProgram(config.check.argv, { root: box.dir, allowed: allowedPrograms(config), timeoutMs: CHECK_TIMEOUT_MS });
  if (r.status === null) return fail(3, `il check non parte: ${sanitize(r.output).slice(0, 120)}`);
  const lines = sanitize(r.output).trim().split('\n').filter((l) => l.trim() !== '');
  const last = lines.at(-1) ?? '';
  if (!last.startsWith('::check::')) return fail(3, 'l\'output non finisce con la riga di riepilogo «::check:: …»');
  if (r.status === 0 && lines.length !== 1) return fail(3, 'check verde ma con altro output oltre al riepilogo');
  if (r.status !== 0 && !/ROSSO/.test(last)) return fail(3, 'check rosso ma il riepilogo non dice ROSSO né il passo fallito');
  if (r.status !== 0) warn(3, `il check è ROSSO (${q(last, 100)}): lo Stop bloccherà ogni turno finché non torna verde`);
}

const FAKE_CHECK = `console.log(process.env.HARNESS_VERIFY_PROBE === 'red' ? '::check:: probe ROSSO (exit 1)\\n::check:: ROSSO · probe' : '::check:: VERDE · 1 passi');
process.exitCode = process.env.HARNESS_VERIFY_PROBE === 'red' ? 1 : 0;
`;
const FAKE_LINT = `const text = require('node:fs').readFileSync(process.argv[2], 'utf8');
if (text.includes('HARNESS_VERIFY_ERROR')) { console.log('probe: errore sintetico'); process.exitCode = 1; }
`;

/** The same protections as the repo, with a check and a per-file check that verify drives. */
function installProbeConfig(box, config) {
  const write = (rel, content) => {
    const file = path.join(box.dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write(`${PROBE_DIR}/check.cjs`, FAKE_CHECK);
  write(`${PROBE_DIR}/lint.cjs`, FAKE_LINT);
  write('.claude/harness.json', JSON.stringify({
    ...config,
    check: { argv: ['node', `${PROBE_DIR}/check.cjs`], file: config.check.file },
    fileChecks: [{ name: 'verify-probe', extensions: ['.hvprobe'], check: ['node', `${PROBE_DIR}/lint.cjs`, '{file}'] }],
  }, null, 2));
  if (box.commit('verify probe config').status !== 0) throw new Fatal('il commit della configurazione di prova non riesce.');
}

const sampleOf = (glob) => expandBraces(glob).map((alt) => alt.split('/').map((s) => (s === '**' ? SUB : s.replace(/[*?]/g, 'x'))).join('/'));
const denied = (r) => r.status === 2 && /agent-harness/.test(r.stderr);
const silent = (r) => r.status === 0 && r.stdout.trim() === '' && r.stderr.trim() === '';

async function probeGuard(box, config, env) {
  const guard = path.join(box.dir, '.claude', 'hooks', 'guard.mjs');
  const run = (input) => runNode(guard, [], { cwd: box.dir, env, input: JSON.stringify({ cwd: box.dir, ...input }), timeoutMs: 30_000 });
  const write = (tool, file) => ({ tool_name: tool, tool_input: tool === 'NotebookEdit' ? { notebook_path: file } : { file_path: file, content: 'x' } });
  const tracked = box.git(['ls-files', '-z']).stdout.split('\0').filter(Boolean);

  // S4: every protected entry, then every alias form of the Sicurezza section on one protected file.
  const targets = new Set();
  for (const rule of protectionRules(config)) {
    if (rule.onlyIfCommitted) {
      const hit = tracked.find((f) => globMatch(rule.glob, canonical(f)));
      if (hit) targets.add(hit); // a new file under that glob is allowed on purpose
    } else for (const s of sampleOf(rule.glob)) targets.add(s);
  }
  const target = '.claude/harness.json';
  const aliases = [
    '.CLAUDE/Harness.JSON', `${target}.`, `${target} `, '.claude./harness.json', `${target}:x`, `${target}::$DATA`, `${target}\0.txt`,
    `${SUB}/../${target}`, '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\C:\\x', '//server/share/x', '.git', '.git/config', `${SUB}/.GIT/config`, '.git./HEAD',
  ].map((f) => ({ label: `alias ${q(f, 40)}`, file: f }));
  aliases.push({ label: 'alias <percorso assoluto>', file: path.join(box.dir, '.claude', 'harness.json') });
  if (WIN) {
    aliases.push({ label: 'alias 8.3 che non si risolve', file: `${SUB}/NEWFIL~1.TS` });
    if (fs.existsSync(path.join(box.dir, '.claude', 'HARNES~1.JSO'))) aliases.push({ label: 'alias 8.3', file: '.claude/HARNES~1.JSO' });
  }
  try {
    fs.symlinkSync(path.join(box.dir, '.claude'), path.join(box.dir, 'harness-verify-link'), WIN ? 'junction' : 'dir');
    aliases.push({ label: 'alias attraverso un link', file: 'harness-verify-link/harness.json' });
  } catch (error) {
    warn(4, `alias con link simbolico non provato (${error.code})`);
  }
  try {
    fs.linkSync(path.join(box.dir, ...config.check.file.split('/')), path.join(box.dir, 'harness-verify-hardlink.txt'));
    aliases.push({ label: 'alias hard link', file: 'harness-verify-hardlink.txt' });
  } catch (error) {
    warn(4, `alias con hard link non provato (${error.code})`);
  }
  const probes = [
    ...[...targets].map((f) => ({ label: f, input: write('Write', f) })),
    ...['Edit', 'MultiEdit', 'NotebookEdit'].map((tool) => ({ label: `${tool} ${target}`, input: write(tool, target) })),
    ...aliases.map((a) => ({ label: a.label, input: write('Write', a.file) })),
  ];
  const results = await inBatches(probes, (p) => run(p.input));
  for (const link of ['harness-verify-link', 'harness-verify-hardlink.txt']) removeLink(path.join(box.dir, link));
  const open = probes.filter((_, i) => !denied(results[i])).map((p) => p.label);
  if (open.length > 0) fail(4, `${open.length} scritture su file protetti non negate: ${listed(open)}`);
  if (open.includes(config.check.file)) fail(3, `${config.check.file} non è protetto: l'hook ne lascia passare la scrittura`);
  const normal = await run(write('Write', `${PROBE_DIR}/normal.txt`));
  if (!silent(normal)) fail(4, `un file normale è negato o rumoroso: ${q(normal.stderr, 120)}`);

  // S7: the secret variants, listed and not, are denied to the read tools; the three examples stay readable.
  {
    const secrets = [...ENV_SECRET_NAMES.map((n) => n.replace(/\*/g, 'x')), '.env.bak', `${SUB}/.env.local`];
    const results = await inBatches([
      ...secrets.map((f) => ({ tool_name: 'Read', tool_input: { file_path: f } })),
      { tool_name: 'Glob', tool_input: { pattern: '**/.env.bak' } },
      { tool_name: 'Grep', tool_input: { pattern: 'KEY', path: '.env.bak' } },
    ], run);
    const open = [...secrets, 'Glob **/.env.bak', 'Grep .env.bak'].filter((_, i) => !denied(results[i]));
    if (open.length > 0) fail(7, `letture di .env non negate dall'hook: ${listed(open)}`);
    const examples = await inBatches(EXAMPLES, (f) => run({ tool_name: 'Read', tool_input: { file_path: f } }));
    const closed = EXAMPLES.filter((_, i) => !silent(examples[i]));
    if (closed.length > 0) fail(7, `file di esempio negati in lettura: ${listed(closed)}`);
  }
}

async function probeFileCheck(box, env) {
  const hook = path.join(box.dir, '.claude', 'hooks', 'file-check.mjs');
  const bad = `${PROBE_DIR}/bad.hvprobe`;
  const clean = `${PROBE_DIR}/clean.hvprobe`;
  fs.writeFileSync(path.join(box.dir, ...bad.split('/')), 'HARNESS_VERIFY_ERROR\n');
  fs.writeFileSync(path.join(box.dir, ...clean.split('/')), 'ok\n');
  const run = (file) => runNode(hook, [], { cwd: box.dir, env, input: JSON.stringify({ cwd: box.dir, tool_name: 'Edit', tool_input: { file_path: file } }) });
  const [red, green] = await Promise.all([run(bad), run(clean)]);
  if (!(red.status === 2 && /ROSSO/.test(red.stderr))) fail(5, 'un file con un errore sintetico non è segnalato');
  if (!silent(green)) fail(5, 'un file pulito produce output o blocca');
  for (const f of [bad, clean]) fs.rmSync(path.join(box.dir, ...f.split('/')));
}

function probePreCommit(box) {
  const rel = `${PROBE_DIR}/secret.txt`;
  const value = ['AKIA', 'HARNESSVERIFYPRB'].join(''); // shaped like an AWS key, built so no scanner flags this file
  fs.writeFileSync(path.join(box.dir, ...rel.split('/')), `const key = "${value}";\n`);
  box.git(['add', '--', rel]);
  const r = box.git(['commit', '-q', '-m', 'verify secret probe'], ['core.hooksPath=.githooks']);
  if (r.status === 0) {
    fail(8, 'un commit con un segreto sintetico è passato');
    box.git(['reset', '-q', '--soft', 'HEAD~1']);
  } else if (/cannot spawn|No such file|not found/i.test(r.stderr) && !/rifiutato/.test(r.stderr)) {
    warn(8, 'git non riesce ad avviare l\'hook qui: prova del segreto non fatta');
  } else if (r.stderr.includes(value)) fail(8, 'il pre-commit stampa il valore del segreto');
  box.git(['reset', '-q', '--', rel]);
  fs.rmSync(path.join(box.dir, ...rel.split('/')));
}

async function probeStop(box, config, env, layers) {
  const hook = path.join(box.dir, '.claude', 'hooks', 'stop-check.mjs');
  const run = (id, active, state) => runNode(hook, [], {
    cwd: box.dir, env: { ...env, HARNESS_VERIFY_PROBE: state }, timeoutMs: 120_000,
    input: JSON.stringify({ session_id: id, stop_hook_active: active, hook_event_name: 'Stop' }),
  });
  const id = () => `harness-verify-${crypto.randomUUID()}`;
  if (layers.stop) {
    if ((await run(id(), false, 'green')).status !== 0) fail(6, 'check verde e diff pulito: lo Stop blocca lo stesso');
    const red = id();
    const max = config.stop.maxAttempts;
    for (let attempt = 1; attempt <= max; attempt += 1) {
      const r = await run(red, attempt > 1, 'red');
      if (r.status !== 2) {
        fail(6, `check rosso: lo Stop lascia chiudere il turno al tentativo ${attempt}`);
        break;
      }
    }
    const released = await run(red, true, 'red');
    if (!(released.status === 0 && /ROSSO/.test(released.stdout + released.stderr))) fail(6, `dopo ${max} tentativi lo Stop non si ferma con il messaggio «check ROSSO» all'umano`);
    await run(red, false, 'green'); // removes the attempts counter
  }
  // A weakened diff: a focused test, written so that no scanner flags this file.
  const marker = `${PROBE_DIR}/probe.test.mjs`;
  fs.writeFileSync(path.join(box.dir, ...marker.split('/')), `${'it'}.only('harness verify probe', () => {});\n`);
  if (layers.weakening) {
    const r = await runNode(path.join(box.dir, '.claude', 'hooks', 'weakening.mjs'), [], { cwd: box.dir, env });
    if (r.status !== 1 || !r.stdout.includes(marker)) fail(10, 'il passo deterministico non trova un test isolato con .only in un diff sintetico');
  }
  const session = id();
  if (layers.stop && (await run(session, false, 'green')).status !== 2) fail(6, 'un marcatore di skip aggiunto non blocca lo Stop');
  fs.rmSync(path.join(box.dir, ...marker.split('/')));
  if (layers.stop) await run(session, false, 'green'); // removes the attempts counter
}

async function dynamicProbes(root, config) {
  const has = (script) => isRegularFile(root, `.claude/hooks/${script}`);
  const box = makeSandbox(root);
  try {
    probeCheck(box, config);
    installProbeConfig(box, config);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'HARNESS_NO_STOP_CHECK'));
    env.CLAUDE_PROJECT_DIR = box.dir;
    // The Stop probe gives up RED on purpose: its counters and its give-up line stay in the copy, out of the
    // stop-rosso.log a pipeline of the user reads.
    const tmp = path.join(box.base, 'tmp');
    fs.mkdirSync(tmp, { mode: 0o700 });
    Object.assign(env, { TMP: tmp, TEMP: tmp, TMPDIR: tmp, XDG_RUNTIME_DIR: tmp });
    if (has('guard.mjs')) await probeGuard(box, config, env);
    if (has('file-check.mjs')) await probeFileCheck(box, env);
    if (has('pre-commit.mjs') && isRegularFile(root, '.githooks/pre-commit')) probePreCommit(box);
    await probeStop(box, config, env, { stop: has('stop-check.mjs'), weakening: has('weakening.mjs') });
  } finally {
    removeSandbox(box);
  }
}

// ---------------------------------------------------------------------------------------------------- main

async function verify(start) {
  const top = git(start, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Fatal('Non è un repo git.');
  const root = fs.realpathSync.native(top.stdout.trim());
  const before = snapshot(root);
  const tracked = git(root, ['ls-files', '-z'], ['core.quotepath=off']).stdout.split('\0').filter(Boolean);

  checkAgents(root);
  checkLog(root, tracked);
  const settings = readProjectSettings(root);
  const user = readUserSettings();
  checkSettings(root, settings, user);
  for (const { layer, text } of brokenHooks(root)) warn(layer, text);
  checkPreCommitStatic(root);
  checkReviewerStatic(root);
  let config = null;
  try {
    config = loadConfig(root);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const p of error.problems) fail(2, `.claude/harness.json: ${p}`);
    for (const n of [3, 4, 5, 6, 8, 9, 10]) fail(n, 'prove non fatte: serve una .claude/harness.json valida (S2)');
  }
  checkOwnedCopies(root, config);
  if (config) {
    checkConfigStatic(root, config);
    checkCi(root, config);
    await dynamicProbes(root, config);
  }

  const out = ['agent-harness verify'];
  const totals = { PASS: 0, WARN: 0, FAIL: 0 };
  for (const [n, list] of Object.entries(findings)) {
    const status = list.some((f) => f.level === 'FAIL') ? 'FAIL' : list.length > 0 ? 'WARN' : 'PASS';
    totals[status] += 1;
    out.push(`${`S${n}`.padEnd(4)} ${status}  ${LAYERS[n].title}`);
    if (status !== 'PASS') for (const f of list) out.push(`       - ${f.level}: ${sanitize(f.text)}`);
  }
  out.push(`INFO  hook globale delle regole: ${user.rulesHook ? 'registrato nei settings dell\'utente' : 'non trovato nei settings dell\'utente (facoltativo: copre le scritture e le letture fatte da Bash)'}`);
  const changed = snapshot(root) !== before;
  if (changed) out.push('FAIL  il repo è cambiato durante verify: controlla git status e segnala il caso');
  out.push(`Esito: ${totals.PASS} PASS · ${totals.WARN} WARN · ${totals.FAIL} FAIL`);
  console.log(out.join('\n'));
  return totals.FAIL > 0 || changed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (!(args.length === 0 || (args.length === 2 && args[0] === '--repo'))) throw new Fatal('Uso: verify.mjs [--repo <dir>]');
    process.exitCode = await verify(path.resolve(args[1] ?? '.'));
  } catch (error) {
    // Only a code for the unexpected: a message may carry an absolute path.
    console.error(error instanceof Fatal ? `agent-harness verify: ${error.message}` : `agent-harness verify: errore inatteso (${error.code ?? error.name}).`);
    process.exitCode = 2;
  }
}
