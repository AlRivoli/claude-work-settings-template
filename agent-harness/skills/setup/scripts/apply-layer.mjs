#!/usr/bin/env node
// Applies one agent-harness layer (S1-S11) to a repo and stages it, so that every layer is one commit.
// Run by /agent-harness:setup through Bash: once S4 is in place, the Write tool cannot touch protected files.
//
//   node apply-layer.mjs <1-11> [--repo <dir>] [--profile node-ts|python|mixed] [--ci github,gitlab|none] [--replace-env-deny] [--dry-run]
//
// Refuses on main/master and on a dirty tree. Harness-owned files (hooks, reviewer) are brought to the plugin's
// version; files the repo adapts (AGENTS.md, harness.json, CI) are created only when missing. A generated check is
// brought to the plugin's template with its own steps, and the package.json scripts they run are recorded again.
// Prints what it did and the commit message, or "nessuna modifica" when the layer is already in place.
// Exit 0 done or nothing to do, 1 refused. Time O(files of the layer).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOOK_TIMEOUT_S, KEY_NAMES, OWN_SCRIPTS, PACKAGE_MANAGERS, STATUS_FILE, canonical, expandBraces, globMatch, isEnvSecret, isInside, isKeyFile, protectionRules, resolveProgram, sanitize,
  scriptsAround, validateConfig,
} from '../assets/claude/hooks/lib.mjs';

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const asset = (rel) => fs.readFileSync(path.join(ASSETS, rel), 'utf8').replace(/\r\n/g, '\n');

class Refusal extends Error {}

/** A repo string (a settings value, a file name) quoted for a message: cleaned, on one line, cut. verify uses it too. */
export const q = (v, max = 80) => JSON.stringify(sanitize(String(v)).replace(/\n/g, ' ').slice(0, max));

export const LAYERS = {
  1: { title: 'AGENTS.md: come leggere il repo e limiti di autonomia', commit: 'docs(harness): add AGENTS.md with reading order and autonomy limits (S1)' },
  2: { title: 'configurazione unica .claude/harness.json', commit: 'chore(harness): add the single harness configuration (S2)' },
  3: { title: 'check unico', commit: 'build(harness): add the single check (S3)' },
  4: { title: 'file protetti (PreToolUse)', commit: 'feat(harness): deny writes to protected files (S4)' },
  5: { title: 'check sul file (PostToolUse)', commit: 'feat(harness): check each edited file (S5)' },
  6: { title: 'check allo Stop', commit: 'feat(harness): keep the turn open while the check is red (S6)' },
  7: { title: 'segreti negati', commit: 'feat(harness): deny reading and writing secrets (S7)' },
  8: { title: 'pre-commit', commit: 'feat(harness): add the pre-commit hook (S8)' },
  9: { title: 'CI', commit: 'ci(harness): run the single check before merge (S9)' },
  10: { title: 'revisore avversariale', commit: 'feat(harness): add the adversarial reviewer (S10)' },
  11: { title: 'ciclo di apprendimento', commit: 'docs(harness): add the harness log (S11)' },
};

// ----------------------------------------------------------------------------------------------- settings (S4-S7)

const hookCommand = (script, timeout) => ({ type: 'command', command: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${script}"`, timeout });
const WRITE_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit';

// .env variants that hold secrets, named one by one: a `.env.*` deny would also hide .env.example, because in
// Claude Code a deny beats any allow. guard.mjs denies the variants not listed here to the read tools.
export const ENV_SECRET_NAMES = ['.env', '.env.local', '.env.*.local', '.env.keys', '.env.me', '.env.vault', '.env.dev', '.env.development',
  '.env.test', '.env.ci', '.env.e2e', '.env.qa', '.env.uat', '.env.stage', '.env.staging', '.env.preprod', '.env.prod', '.env.production', '.envrc',
  // Cloudflare wrangler's local secrets, one file per environment: named one by one too, so .dev.vars.example stays readable.
  '.dev.vars', '.dev.vars.local', '.dev.vars.dev', '.dev.vars.development', '.dev.vars.test', '.dev.vars.preview', '.dev.vars.stage',
  '.dev.vars.staging', '.dev.vars.prod', '.dev.vars.production'];
// Defined next to the read guard, which keeps the same names out of a Grep glob.
export { KEY_NAMES };
export const denyRules = () =>
  // Permission rules follow .gitignore patterns, which have no braces: each alternative of a name is its own rule.
  ['Read', 'Edit'].flatMap((tool) => ['./', '**/'].flatMap((prefix) => [...ENV_SECRET_NAMES, ...KEY_NAMES].flatMap((name) => expandBraces(name)).map((name) => `${tool}(${prefix}${name})`)));

export const SETTINGS_FRAGMENTS = {
  4: { hooks: { PreToolUse: [{ matcher: WRITE_MATCHER, hooks: [hookCommand('guard.mjs', HOOK_TIMEOUT_S.guard)] }] } },
  5: { hooks: { PostToolUse: [{ matcher: WRITE_MATCHER, hooks: [hookCommand('file-check.mjs', HOOK_TIMEOUT_S.fileCheck)] }] } },
  6: { hooks: { Stop: [{ hooks: [hookCommand('stop-check.mjs', HOOK_TIMEOUT_S.stop)] }] } },
  7: { hooks: { PreToolUse: [{ matcher: 'Read|Grep|Glob', hooks: [hookCommand('guard.mjs', HOOK_TIMEOUT_S.guard)] }] }, deny: true },
};

export const EXAMPLES = ['.env.example', '.env.sample', '.env.template'];

/**
 * True for a Read deny rule that also hides an example file (`Read(./.env.*)`): in Claude Code a deny beats any
 * allow. verify FAILs S7 on these, and S7 names them before it writes.
 */
export function hidesExamples(rule) {
  const glob = String(rule).match(/^Read\((.*)\)$/)?.[1].replace(/^(?:\.\/|\*\*\/|\/\/?|~\/)/, '');
  try {
    return Boolean(glob) && EXAMPLES.some((name) => globMatch(glob, name));
  } catch {
    return true; // a pattern too large to expand: report it rather than guess
  }
}

/**
 * True for a rule that hides an example and that S7 may replace with the named .env rules: after one "./", "/" or
 * "**\/" prefix (or "./**\/", "/**\/"), every alternative of its glob names only .env files of the repo. A broader rule
 * (Read(./*), Read(**)), one outside the repo (~/, //) or one too large to expand is never dropped: a person removes it.
 */
export function safeToReplace(rule) {
  const glob = String(rule).match(/^Read\((.*)\)$/)?.[1].replace(/^(?:\.\/|\/(?!\/))?(?:\*\*\/)?/, '');
  if (!glob || !hidesExamples(rule)) return false;
  try {
    return expandBraces(glob).every((g) => g.startsWith('.env') && !g.includes('/'));
  } catch {
    return false; // here a pattern too large to expand is not dropped
  }
}

/** Adds a layer's hooks and deny rules to an existing settings object; keeps everything else as it is, apart from the deny rules in `drop`. */
export function mergeSettings(settings, fragment, drop = []) {
  const out = structuredClone(settings);
  if (drop.length > 0 && Array.isArray(out.permissions?.deny)) out.permissions.deny = out.permissions.deny.filter((r) => !drop.includes(r));
  for (const [event, entries] of Object.entries(fragment.hooks)) {
    out.hooks ??= {};
    out.hooks[event] ??= [];
    for (const entry of entries) {
      const present = out.hooks[event].some((e) => (e.matcher ?? '') === (entry.matcher ?? '') && e.hooks?.some((h) => h.command === entry.hooks[0].command));
      if (!present) out.hooks[event].push(entry);
    }
  }
  if (fragment.deny) {
    out.permissions ??= {};
    out.permissions.deny ??= [];
    for (const rule of denyRules()) if (!out.permissions.deny.includes(rule)) out.permissions.deny.push(rule);
  }
  return out;
}

// ----------------------------------------------------------------------------------------------- repo facts

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function repoFacts(repo) {
  const has = (rel) => fs.existsSync(path.join(repo, rel));
  const pkg = readJson(path.join(repo, 'package.json'));
  const nodeDeps = new Set(Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }));
  const pyText = ['pyproject.toml', 'setup.cfg', 'Pipfile', ...fs.readdirSync(repo).filter((f) => /^requirements.*\.txt$/i.test(f))]
    .filter(has)
    .map((f) => fs.readFileSync(path.join(repo, f), 'utf8').toLowerCase())
    .join('\n');
  const pyDep = (name) => new RegExp(`(^|[^a-z0-9_-])${name}([^a-z0-9_-]|$)`, 'm').test(pyText);
  return { root: repo, has, pkg, nodeDep: (name) => nodeDeps.has(name), pyDep, isNode: Boolean(pkg), isPython: pyText !== '' || has('setup.py') };
}

function chooseProfiles(facts, option) {
  if (option === 'mixed') return ['node-ts', 'python'];
  if (option === 'node-ts' || option === 'python') return [option];
  if (option) throw new Refusal('--profile vale node-ts, python o mixed.');
  const found = [facts.isNode && 'node-ts', facts.isPython && 'python'].filter(Boolean);
  if (found.length === 0) throw new Refusal('Non trovo né package.json né file di progetto Python: indica --profile node-ts|python|mixed.');
  return found;
}

function chooseCi(facts, option) {
  if (option === 'none') return [];
  if (option) {
    const list = option.split(',');
    if (!list.every((c) => c === 'github' || c === 'gitlab') || new Set(list).size !== list.length) throw new Refusal('--ci vale github, gitlab, github,gitlab o none.');
    return list;
  }
  return [facts.has('.github') && 'github', facts.has('.gitlab-ci.yml') && 'gitlab'].filter(Boolean);
}

// Which fileChecks survive: only those whose program the repo declares.
const NODE_TOOL_PACKAGE = { prettier: 'prettier', eslint: 'eslint', biome: '@biomejs/biome' };

// The package manager's configuration files: they choose the shell that runs every script (script-shell) and
// whether pre and post scripts run. Protected only where the check runs `<manager> run` steps: in the profile they
// would make every Node repo's .npmrc protected; in lib.mjs's built-in list they would make installed copies drift.
const MANAGER_CONFIG_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml'];
export const MANAGER_CONFIG_RULE = {
  glob: `{${MANAGER_CONFIG_FILES.join(',')}}`,
  reason: 'Configura il gestore di pacchetti che lancia gli script del check (la shell degli script, i pre e post script): cambiarlo cambia cosa esegue il check. Una modifica che vorresti va nella risposta finale come proposta, e la applica la persona.',
};
const protectsManagerConfig = (config) => MANAGER_CONFIG_FILES.every((rel) => protectionRules(config).some((r) => globMatch(r.glob, rel)));

export function buildConfig(facts, profiles, ci) {
  const parts = profiles.map((p) => JSON.parse(asset(`claude/harness.${p}.json`)));
  const declared = (argv0, profile) => (profile === 'node-ts' ? facts.nodeDep(NODE_TOOL_PACKAGE[argv0] ?? argv0) : facts.pyDep(argv0));
  const config = {
    version: 1,
    profiles,
    ci,
    check: parts[0].check, // a mixed repo runs scripts/check.mjs, with the Python steps in it
    fileChecks: parts.flatMap((part, i) => part.fileChecks.filter((c) => declared((c.check ?? c.fix)[0], profiles[i]))),
    protected: parts.flatMap((part) => part.protected),
    stop: parts[0].stop,
    output: parts[0].output,
  };
  // Any step that runs a repo script, `<manager> run` or from its bin's JS file: that bin can start the manager too.
  if (profiles.includes('node-ts') && Object.keys(ownScriptSteps(facts, [], true)).length > 0) config.protected.push(MANAGER_CONFIG_RULE);
  validateConfig(config);
  return config;
}

// A script that writes files (--fix, --write, -u, --update, another script named *fix), waits for changes (--watch,
// -w), or is npm init's placeholder.
const REWRITES_OR_WAITS = /--(?:fix|write|watch|update)|(?:^|\s)-[wu](?=\s|$)|\b(?:run|yarn|pnpm|bun)\s+\S*fix\b|no test specified/;
// The first of a script and the pre and post scripts around it that rewrites files or waits, or undefined.
const rewritingScript = (scripts, name) =>
  Object.entries(scriptsAround(scripts, name) ?? {}).find(([, text]) => typeof text === 'string' && REWRITES_OR_WAITS.test(text))?.[0];
const LOCK_MANAGER = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun', 'package-lock.json': 'npm' };

// What a script may hold to run without a shell: tokens of letters, digits and _ . / : = @ + , - only, so no
// operator, redirection, variable ($VAR, %VAR%), quote, escape, glob or ~ that a shell would read and nothing here does.
const SIMPLE_TOKEN = /^[\w./:=@+,-]+$/;
const BIN_NAME = /^[A-Za-z0-9][\w.+-]{0,63}$/;
// Bins that run other commands: package managers and task runners start the repo's scripts through the manager (which
// reads .npmrc: node-options, script-shell), env setters start their command, often through a shell. Without a shell
// in the step, these would bring one back.
const LAUNCHERS = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'corepack', 'turbo', 'nx', 'lerna', 'npm-run-all', 'run-s', 'run-p',
  'concurrently', 'cross-env', 'cross-env-shell', 'dotenv', 'dotenv-cli', 'env-cmd', 'wireit']);

/**
 * The tokens of package.json script `name` when it is one plain command, or null. Its first token is a bin name (so
 * never `FOO=1`, a path or an option) and not a launcher of other commands, and no pre or post script is around it:
 * npm would run them, a step without the manager does not. Anything else is null and the check keeps its generic step.
 */
export function simpleScript(scripts, name) {
  const text = scripts?.[name];
  if (typeof text !== 'string' || Object.hasOwn(scripts, `pre${name}`) || Object.hasOwn(scripts, `post${name}`)) return null;
  const tokens = text.trim().split(/[ \t]+/);
  return tokens.length <= 50 && BIN_NAME.test(tokens[0]) && !LAUNCHERS.has(tokens[0].toLowerCase()) && tokens.every((t) => t.length <= 500 && SIMPLE_TOKEN.test(t)) ? tokens : null;
}

// A dependency name as a folder of node_modules: scoped or not, never "." or "..".
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
// The shebangs npm's Windows shim runs with plain node; one with options (env -S node --flag) would lose them.
const NODE_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+|\/\S*\/)?node\s*$/;

/**
 * The repo-relative path ("node_modules/<pkg>/…") of the JS file that bin `bin` runs, read from the "bin" field of the
 * one dependency declared in package.json (dependencies, devDependencies) that has it. Null when none or more than
 * one has it, when the file leaves the package's folder (as written, or once links are resolved, so pnpm's linked
 * folders are fine), is not a regular file, or is not JavaScript: .js, .cjs or .mjs, or no extension with a node
 * shebang. Never node_modules/.bin (.cmd shims on Windows), PATH or the current folder.
 * O(declared dependencies) manifest reads.
 */
export function declaredBin(facts, bin) {
  const owners = Object.keys({ ...facts.pkg?.dependencies, ...facts.pkg?.devDependencies }).filter((dep) => PACKAGE_NAME.test(dep)).flatMap((dep) => {
    const dir = path.join(facts.root, 'node_modules', ...dep.split('/'));
    const field = readJson(path.join(dir, 'package.json'))?.bin;
    // A string "bin" is named after the package, without its scope.
    if (typeof field === 'string') return dep.split('/').pop() === bin ? [{ dir, rel: field }] : [];
    return isPlainObject(field) && Object.hasOwn(field, bin) ? [{ dir, rel: field[bin] }] : [];
  });
  if (owners.length !== 1 || typeof owners[0].rel !== 'string' || owners[0].rel.includes('\0')) return null;
  const { dir, rel } = owners[0];
  const file = path.resolve(dir, rel);
  const ext = path.extname(file).toLowerCase();
  if (!isInside(dir, file) || !['', '.js', '.cjs', '.mjs'].includes(ext)) return null;
  let first;
  try {
    const real = fs.realpathSync.native(file);
    if (!isInside(fs.realpathSync.native(dir), real) || !fs.statSync(real).isFile()) return null;
    const head = Buffer.alloc(256);
    const fd = fs.openSync(real, 'r');
    try {
      first = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)).toString('utf8').split('\n')[0];
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (first.startsWith('#!') ? !NODE_SHEBANG.test(first) : ext === '') return null;
  return path.relative(facts.root, file).split(path.sep).join('/');
}

/** The step that runs a simple script from its tool's JS file, with the script recorded as `<manager> run` records it; or null. */
function nodeEntryStep(facts, name, script) {
  const scripts = facts.pkg?.scripts;
  const tokens = simpleScript(scripts, script);
  const file = tokens && declaredBin(facts, tokens[0]);
  return file ? { name, argv: ['node', file, ...tokens.slice(1)], script, scripts: scriptsAround(scripts, script), text: scripts[script] } : null;
}

/**
 * The steps that run the repo's own scripts (OWN_SCRIPTS) through its package manager ("packageManager", else the
 * lockfile): they carry its flags (--max-warnings, a framework's typecheck). When the manager does not start without
 * a shell here (on Windows npm and corepack's shims are .cmd files), only the simple scripts run, from their tool's JS
 * file (nodeEntryStep). None when harness.json does not protect the manager's configuration (`managerConfigProtected`),
 * JS-file steps included: their tool can still start the manager or other bins, which read .npmrc.
 * SECURITY: `<manager> run` hands the script to a shell. The script is the repo's code, which the check already runs
 * (tests, configs); the program started is still one name, the manager, resolved like any other step. package.json
 * is not protected: each step records the script text with its pre and post scripts, and the check compares them.
 * A JS-file step starts node with `shell: false` on a file inside the declared package, and records the same way.
 */
function ownScriptSteps(facts, notes, managerConfigProtected) {
  const scripts = facts.pkg?.scripts && typeof facts.pkg.scripts === 'object' ? facts.pkg.scripts : {};
  const manager = String(facts.pkg?.packageManager ?? '').match(/^(npm|pnpm|yarn|bun)@/)?.[1] ?? LOCK_MANAGER[Object.keys(LOCK_MANAGER).find(facts.has)] ?? 'npm';
  const found = Object.entries(OWN_SCRIPTS)
    // npm init's placeholder ("no test specified") always fails: it would keep the Stop red.
    // The manager runs the pre and post scripts too: none of them may rewrite files or wait.
    .map(([name, candidates]) => [name, candidates.find((s) => typeof scripts[s] === 'string' && !rewritingScript(scripts, s))])
    .filter(([, script]) => script);
  if (found.length === 0) return {};
  const left = `gli script del repo (${found.map(([, s]) => s).join(', ')}) restano fuori`;
  if (!managerConfigProtected) {
    notes.push(`${left}: .claude/harness.json non protegge ${MANAGER_CONFIG_FILES.join(', ')}, che decidono come ${manager} e i suoi strumenti li lanciano. Il check usa i passi generici; per gli script del repo una persona aggiunge a "protected" la regola sul glob ${MANAGER_CONFIG_RULE.glob}, poi cancella il check e rilancia lo strato 3`);
    return {};
  }
  if (!resolveProgram(manager, facts.root)) {
    // No manager in the step, but its tool can still start one or another bin, and those read .npmrc: kept protected.
    const steps = Object.fromEntries(found.map(([name, script]) => [name, nodeEntryStep(facts, name, script)]).filter(([, step]) => step));
    const out = found.filter(([name]) => !steps[name]).map(([, s]) => s);
    const run = Object.values(steps).map((s) => s.script);
    if (out.length > 0) notes.push(`gli script del repo (${out.join(', ')}) restano fuori: ${manager} non si avvia senza shell qui (su Windows npm e corepack sono file .cmd) e quegli script non sono un solo comando semplice di una dipendenza dichiarata, o lo lanciano un gestore o un lanciatore di altri comandi (turbo, cross-env, …), quindi il check usa i passi generici, che non hanno le loro opzioni`);
    if (run.length > 0) notes.push(`gli script del repo (${run.join(', ')}) girano dal file JS del loro strumento, senza ${manager} e senza shell nel passo (uno strumento che lancia altri comandi può usarne una): niente variabili npm_* né node_modules/.bin nel PATH, quindi uno script che ne dipende può comportarsi diversamente che con ${manager} run`);
    return steps;
  }
  return Object.fromEntries(found.map(([name, script]) => [name, { name, argv: [manager, 'run', script], scripts: scriptsAround(scripts, script), text: scripts[script] }]));
}

const isManagerRun = (step) => PACKAGE_MANAGERS.includes(step.argv?.[0]) && step.argv[1] === 'run';

// The names a bare `node --test` collects on Node 20 and later (*.test.js, *-test.js, *_test.js, test-*.js, test.js,
// any file under a test/ folder), JavaScript only: Node 20 does not collect TypeScript, and a step that finds no file
// exits 0. Outside node_modules and dot folders, which node skips too.
const NODE_TEST_NAME = /(?:^|\/)(?:[^/]+[.\-_]test|test-[^/]+|test)\.[cm]?js$|(?:^|\/)test\/(?:[^/]+\/)*[^/]+\.[cm]?js$/;
const MAX_TEST_FILE_BYTES = 1024 * 1024;
// node:test as a module specifier: import … from, a bare import, require() or import(); not a string in a comment.
const LOADS_NODE_TEST = /\bfrom\s*(['"])node:test\1|\bimport\s*(['"])node:test\2|\b(?:require|import)\s*\(\s*(['"])node:test\3\s*\)/;

/**
 * The files git tracks that a bare `node --test` collects: `tests`, those that load node:test, and `others`, which it
 * runs too. Only tracked files: an ignored or untracked one is not in a clone or in CI, where the step would find
 * nothing and exit 0. A link is not read. Both empty when git does not answer. Time O(tracked files + bytes of the
 * collected ones), space O(tracked paths).
 */
function nodeTestFiles(root) {
  const found = { tests: [], others: [] };
  let listing;
  try {
    listing = git(root, ['ls-files', '-z']);
  } catch {
    return found; // no git: nothing tracked to vouch for
  }
  // A listing cut short (output over maxBuffer, timeout) fails closed and says why: read as empty it would print
  // 'no test runner' and leave the check without tests. A folder that is not a repo has nothing tracked.
  if (listing.error) throw new Refusal(`git ls-files non risponde (${listing.error.code ?? 'errore'}): non so quali test sono tracciati. Rilancia lo strato 3.`);
  if (listing.status !== 0) return found;
  for (const rel of listing.stdout.split('\0')) {
    if (!NODE_TEST_NAME.test(rel) || rel.split('/').some((part) => part.startsWith('.') || part === 'node_modules')) continue;
    let loads = false;
    try {
      const file = path.join(root, ...rel.split('/'));
      const stat = fs.lstatSync(file);
      loads = stat.isFile() && stat.size <= MAX_TEST_FILE_BYTES && LOADS_NODE_TEST.test(fs.readFileSync(file, 'utf8'));
    } catch { /* not on disk: node runs nothing there either */ }
    (loads ? found.tests : found.others).push(rel);
  }
  return found;
}

// A non-empty "references" array, read in the text: tsconfig files are often JSONC (comments, trailing commas).
const HAS_REFERENCES = /"references"\s*:\s*\[\s*[^\]\s]/;

/**
 * The repo-relative tsconfig of the first project in `references` (a root tsconfig's) that has references of its own,
 * or null. A reference is a tsconfig file or a folder with a tsconfig.json; one outside the repo, missing (a framework
 * generates it: nuxt prepare) or unreadable counts as having none. "references" is not inherited through "extends".
 * O(references) small reads.
 */
function referencingProject(root, references) {
  for (const ref of references) {
    if (typeof ref?.path !== 'string' || ref.path.includes('\0')) continue;
    const target = path.resolve(root, ref.path);
    const file = /\.json$/i.test(target) ? target : path.join(target, 'tsconfig.json');
    if (!isInside(root, file)) continue;
    try {
      if (HAS_REFERENCES.test(fs.readFileSync(file, 'utf8'))) return path.relative(root, file).split(path.sep).join('/');
    } catch { /* missing or unreadable: as before, -b --noEmit */ }
  }
  return null;
}

/**
 * The steps of the single check, from the repo's scripts and the tools it declares; `notes` lists what is missing.
 * The repo's scripts run only when `managerConfigProtected` (fail closed).
 */
export function buildSteps(facts, profiles, managerConfigProtected = false) {
  const steps = [];
  const notes = [];
  if (profiles.includes('node-ts')) {
    const own = ownScriptSteps(facts, notes, managerConfigProtected);
    const step = (name) => {
      const { text: _, ...fields } = own[name];
      return fields;
    };
    if (facts.nodeDep('@biomejs/biome')) steps.push({ name: 'biome', argv: ['biome', 'ci', '.'] });
    if (own.format) steps.push(step('format'));
    else if (facts.nodeDep('prettier') && !/\bprettier\b/.test(own.lint?.text ?? '')) steps.push({ name: 'format', argv: ['prettier', '--check', '.'] });
    if (own.lint) steps.push(step('lint'));
    else if (facts.nodeDep('eslint')) steps.push({ name: 'lint', argv: ['eslint', '.'] });
    if (!own.lint && !facts.nodeDep('@biomejs/biome') && !facts.nodeDep('eslint')) notes.push('nessun linter (eslint o biome) tra le dipendenze');
    if (own.types) steps.push(step('types'));
    else if (facts.nodeDep('typescript') && facts.has('tsconfig.json')) {
      // A tsconfig made only of references (Nuxt, Vite) checks no file without -b. vue-tsc also checks .vue files.
      const tsconfig = readJson(path.join(facts.root, 'tsconfig.json'));
      const solution = Array.isArray(tsconfig?.files) && tsconfig.files.length === 0 && Array.isArray(tsconfig.references) && tsconfig.references.length > 0;
      const tsc = facts.nodeDep('vue-tsc') ? 'vue-tsc' : 'tsc';
      const nested = solution ? referencingProject(facts.root, tsconfig.references) : null;
      if (nested) {
        // -b --noEmit gives every project noEmit, and a project that another one references may not disable emit
        // (TS6310): always red. Plain -b writes outputs and .tsbuildinfo into the tree, and -p on a project that
        // references another needs those outputs already built. No step checks this without writing: none at all.
        notes.push(`tsconfig.json ha solo "references" e ${q(nested)} ne ha di sue: ${tsc} -b --noEmit è sempre rosso (TS6310, un progetto referenziato non può disattivare l'emit), ${tsc} -b scrive i file compilati e i .tsbuildinfo nel repo e ${tsc} -p su un progetto con references vuole quei file già compilati. Niente passo dei tipi: una persona aggiunge a package.json uno script typecheck che controlla i tipi senza scrivere file tracciati, poi cancella il check e rilancia lo strato 3`);
      } else {
        steps.push({ name: 'types', argv: solution ? [tsc, '-b', '--noEmit'] : [tsc, '--noEmit'] });
        if (solution) notes.push(`tsconfig.json ha solo "references": il passo dei tipi è ${tsc} -b --noEmit (TypeScript 5.6 o più recente) e vuole i tsconfig che genera il framework (es. nuxt prepare)`);
      }
    } else if (facts.nodeDep('typescript')) notes.push('typescript senza tsconfig.json alla radice: passo dei tipi da aggiungere a mano');
    const testScript = facts.pkg?.scripts?.test;
    if (own.test) steps.push(step('test'));
    else if (facts.nodeDep('vitest')) steps.push({ name: 'test', argv: ['vitest', 'run'] });
    else if (facts.nodeDep('jest')) steps.push({ name: 'test', argv: ['jest'] });
    else {
      // A `node --test` script, or no test script (npm init's placeholder is none) and node:test files that a bare
      // `node --test` collects. Bare, not the folders found now: it collects test files added later anywhere, and
      // Node 22 fails on a folder argument (MODULE_NOT_FOUND) where Node 26 accepts it.
      const byScript = /\bnode\s+--test\b/.test(testScript ?? '');
      const noScript = typeof testScript !== 'string' || /no test specified/.test(testScript);
      const found = byScript || noScript ? nodeTestFiles(facts.root) : { tests: [], others: [] };
      if (byScript || found.tests.length > 0) {
        steps.push({ name: 'test', argv: ['node', '--test'] });
        // It runs every file with a test's name: the person sees those that are not node:test files.
        const { others } = found;
        if (others.length > 0) notes.push(`node --test esegue anche ${others.length} file che non caricano node:test, per il loro nome: ${others.slice(0, 10).map((rel) => q(rel)).join(', ')}${others.length > 10 ? ', …' : ''}. Rinominali se non sono test`);
      } else notes.push('nessun test runner riconosciuto (vitest, jest, node --test)');
    }
    if (facts.nodeDep('knip')) steps.push({ name: 'dead-code', argv: ['knip'] });
    else notes.push('nessuno strumento per il codice morto (knip)');
  }
  if (profiles.includes('python')) {
    const py = [];
    if (facts.pyDep('ruff')) py.push(['lint', ['ruff', 'check', '.']], ['format', ['ruff', 'format', '--check', '.']]);
    else notes.push('ruff non è tra le dipendenze: niente lint né format');
    if (facts.pyDep('pyright')) py.push(['types', ['pyright']]);
    else if (facts.pyDep('mypy')) py.push(['types', ['mypy', '.', '--exclude', '(^|/)\\.?venv/']]);
    else notes.push('nessun controllo dei tipi (pyright o mypy)');
    py.push(facts.pyDep('pytest') ? ['test', ['pytest', '-q']] : ['test', ['unittest', 'discover', '-q']]);
    if (facts.pyDep('vulture')) py.push(['dead-code', ['vulture', '.', '--exclude', '.venv,venv,node_modules']]);
    else notes.push('nessuno strumento per il codice morto (vulture)');
    if (profiles.includes('node-ts')) steps.push(...py.map(([name, args]) => ({ name: `py-${name}`, argv: ['python', '-m', ...args] })));
    else return { steps: py, notes };
  }
  return { steps, notes };
}

function checkFile(config, steps) {
  // One step per line: JSON.stringify never puts a raw newline in a string, so the list ends at the first "\n]".
  // The replacements are functions: a "$'" or "$&" in a recorded script text is not a replacement pattern.
  const lines = (items) => `[\n${items.map((s) => `  ${JSON.stringify(s)},`).join('\n')}\n]`;
  if (config.check.file === 'scripts/check.mjs') return asset('scripts/check.mjs').replace('/* @steps */ []', () => `/* @steps */ ${lines(steps)}`);
  if (config.check.file === 'scripts/check.py') return asset('scripts/check.py').replace('STEPS = []  # @steps', () => `STEPS = ${lines(steps).replace('[', '[  # @steps')}`);
  throw new Refusal(`check.file è ${config.check.file}: un check personalizzato non si genera, lo scrive l'umano.`);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The steps of a generated check, as data, and its text with the steps taken out, to compare with the plugin's
 * template; { problem } when they are not plain data: the steps are code in check.mjs and check.py, and code there
 * would run with the check. Null when the check is not one setup generates. Used by S3 and by verify.
 */
export function checkSteps(rel, text) {
  const shapes = {
    'scripts/check.mjs': [/\/\* @steps \*\/ (\[\]|\[[\s\S]*?\n\]);/, '/* @steps */ [];', (s) => isPlainObject(s)
      && Object.keys(s).every((k) => ['name', 'argv', 'script', 'scripts'].includes(k)) && typeof s.name === 'string' && Array.isArray(s.argv) && s.argv.every((a) => typeof a === 'string')
      && (s.script === undefined || typeof s.script === 'string')
      && (s.scripts === undefined || (isPlainObject(s.scripts) && Object.values(s.scripts).every((v) => v === null || typeof v === 'string')))],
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
  return { steps, text: text.replace(m[0], () => empty) };
}

const INSTALL = {
  'package-lock.json': 'npm ci',
  'pnpm-lock.yaml': 'corepack enable && pnpm install --frozen-lockfile',
  'yarn.lock': 'corepack enable && yarn install --immutable',
};

/** The CI line that installs the Node dependencies, or null without a package.json: nothing to install. */
function nodeInstall(facts) {
  if (!facts.has('package.json')) return null;
  const lock = Object.keys(INSTALL).find(facts.has);
  return lock ? INSTALL[lock] : 'npm install # nessun lockfile: fissa le dipendenze e usa npm ci';
}

function pythonInstall(facts) {
  const reqs = ['requirements.txt', 'requirements-dev.txt'].filter(facts.has);
  if (reqs.length > 0) return `python -m pip install ${reqs.map((r) => `-r ${r}`).join(' ')}`;
  return 'python -m pip install -e . # controlla gli extra di sviluppo (es. ".[dev]") o usa il gestore del repo';
}

function githubWorkflow(facts, config) {
  const steps = [];
  if (config.profiles.includes('node-ts')) {
    const version = facts.has('.nvmrc') ? 'node-version-file: .nvmrc' : facts.has('.node-version') ? 'node-version-file: .node-version' : 'node-version: 22';
    steps.push('      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0', '        with:', `          ${version}`);
    const install = nodeInstall(facts);
    if (install) steps.push('      - name: Install Node dependencies', `        run: ${install}`);
  }
  if (config.profiles.includes('python')) {
    const version = facts.has('.python-version') ? 'python-version-file: .python-version' : 'python-version: "3.12"';
    steps.push('      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0', '        with:', `          ${version}`, '      - name: Install Python dependencies', `        run: ${pythonInstall(facts)}`);
  }
  return asset('ci/github/harness.yml').replace('{{SETUP}}', steps.join('\n')).replace('{{CHECK}}', config.check.argv.join(' '));
}

function dependabot(facts, config) {
  const block = (eco) => `  - package-ecosystem: ${eco}\n    directory: /\n    schedule:\n      interval: weekly`;
  const ecosystems = [config.profiles.includes('node-ts') && facts.has('package.json') && block('npm'), config.profiles.includes('python') && block('pip')].filter(Boolean);
  return asset('ci/github/dependabot.yml').replace('{{ECOSYSTEMS}}\n', ecosystems.length ? `${ecosystems.join('\n')}\n` : '');
}

// CODEOWNERS lines for every protected glob. CODEOWNERS has no braces, so each alternative gets its own line; a
// root-relative glob is anchored with "/", a glob that starts with "**/" already matches at any depth.
function codeowners(config) {
  const patterns = new Set(protectionRules(config).flatMap((r) => expandBraces(r.glob)).map((g) => (g.startsWith('**/') ? g : `/${g}`)));
  return asset('ci/CODEOWNERS').replace('{{RULES}}', [...patterns].map((p) => `${p} @OWNER`).join('\n'));
}

const IMAGES = {
  node: ['node 22 on Debian bookworm, with git · pinned: 2026-11-14', 'node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb'],
  python: ['python 3.12 slim on Debian bookworm · pinned: 2026-11-14', 'python:3.12-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df'],
};

function gitlabCi(facts, config) {
  const node = config.profiles.includes('node-ts');
  const [note, image] = node ? IMAGES.node : IMAGES.python;
  const install = [node && nodeInstall(facts), config.profiles.includes('python') && pythonInstall(facts)].filter(Boolean);
  const mixedNote = node && config.profiles.includes('python') ? ' · repo misto: questa immagine non ha Python, aggiungilo o dividi il job' : '';
  return asset('ci/gitlab/gitlab-ci.yml')
    .replace('{{IMAGE_NOTE}}', note + mixedNote)
    .replace('{{IMAGE}}', image)
    .replace('{{INSTALL}}\n', install.map((i) => `    - ${i}\n`).join(''))
    .replace('{{CHECK}}', config.check.argv.join(' '));
}

// ----------------------------------------------------------------------------------------------- layers

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const owned = (rel, from = rel, mode) => ({ rel, kind: 'owned', content: () => asset(from), mode });
const keep = (rel, content) => ({ rel, kind: 'keep', content });
const edit = (rel, change, raw = false) => ({ rel, kind: 'edit', change, raw });

// Claude Code keeps its local settings out of git through the global git ignore, which the Stop does not read (only
// the project's .gitignore files count there): without this line the file would count as a changed protected file.
const LOCAL_SETTINGS = '.claude/settings.local.json';

/**
 * The rules that decide whether `rel` is ignored as the Stop sees it: only the project's .gitignore files, never
 * .git/info/exclude nor the global ignore. Git does the matching (globs, negations, nested files, case), not a scan of
 * the text. check-ignore always reads the info/exclude of its git dir, so it runs on an empty one with the repo as work
 * tree. core.ignorecase is set per clone while .gitignore is shared, so both values are asked: a Windows or macOS
 * clone of the same repo matches without case. Returns one `{ source, pattern }` or null (no rule matches) per value,
 * where a pattern starting with "!" means not ignored.
 */
function stopIgnoreRules(repo, rel) {
  let empty;
  try {
    empty = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-harness-'));
  } catch (e) {
    throw new Refusal(`Non posso creare una cartella temporanea in ${os.tmpdir()} (${e.code}): controlla TEMP/TMP e rilancia lo strato.`);
  }
  try {
    if (git(repo, ['init', '--bare', '--quiet', '--template=', empty]).status !== 0) throw new Refusal('git init non risponde.');
    return ['false', 'true'].map((ignorecase) => {
      const r = git(repo, ['-c', 'core.excludesFile=', '-c', `core.ignorecase=${ignorecase}`, `--git-dir=${empty}`, `--work-tree=${repo}`, 'check-ignore', '--no-index', '-v', '--', rel]);
      if (r.status !== 0 && r.status !== 1) throw new Refusal(`git check-ignore non risponde: ${r.stderr.trim()}`);
      const match = r.stdout.match(/^(.*?):\d+:(.*)\t/);
      return match && { source: match[1], pattern: match[2] };
    });
  } finally {
    // A cleanup failure (a transient lock on Windows) must not hide the answer: the folder is empty and in TEMP.
    try { fs.rmSync(empty, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left in TEMP */ }
  }
}

/** Appends lines to a file, created when missing, keeping the content and its line endings. `linesFor` gets the text. */
const appendLines = (rel, linesFor) => edit(rel, (text) => {
  const lines = linesFor(text ?? '');
  if (lines.length === 0) return text;
  const eol = text?.includes('\r\n') ? '\r\n' : '\n';
  return `${text ? `${text}${text.endsWith('\n') ? '' : eol}` : ''}${lines.join(eol)}${eol}`;
}, true);
/**
 * The root .gitignore line that makes the Stop ignore `rel`, or nothing when it already does. Last in the root file, it
 * beats any earlier root rule, a "!" included; a "!" in a nested .gitignore beats it, so that case is refused: the line
 * would not help and would go in again on every run.
 */
function ignoreForStop(repo, rel) {
  const rules = stopIgnoreRules(repo, rel);
  if (rules.every((rule) => rule && !rule.pattern.startsWith('!'))) return [];
  const nested = rules.find((rule) => rule && rule.pattern.startsWith('!') && rule.source !== '.gitignore');
  if (nested) {
    throw new Refusal(`${nested.source} toglie l'ignore a ${rel} con «${nested.pattern}», e una riga nel .gitignore della radice non lo batte: senza ignore lo Stop lo conta come file protetto cambiato e un git add -A può committare i tuoi permessi locali. Togli quella negazione e rilancia lo strato 6.`);
  }
  return [appendLines('.gitignore', () => [rel])];
}

const PRETTIER_CONFIG = /^(?:\.prettierrc(?:\..+)?|prettier\.config\.[cm]?[jt]s)$/;
const PRETTIER_HEADER = '# agent-harness: files it writes in its own format, compared with the plugin\'s by verify';

/**
 * The .prettierignore lines for the files of a layer that the harness writes in its own format: the owned ones
 * (verify compares their bytes with the plugin's), harness.json, settings.json and the generated check (written
 * by JSON.stringify). Under a Prettier that covers them the check would be red, and reformatting them breaks verify.
 * Only in a Node repo that uses Prettier; null when the layer writes none of them. Appended at the end, so the
 * lines win over an earlier negation ("!/.claude/").
 */
function prettierIgnore(ctx, items) {
  const { facts, repo } = ctx;
  if (!facts.isNode || !(facts.nodeDep('prettier') || facts.pkg?.prettier !== undefined || fs.readdirSync(repo).some((f) => PRETTIER_CONFIG.test(f)))) return null;
  // A scripts/check.mjs without the steps marker is the repo's own, which S3 keeps: the repo formats it.
  const check = path.join(repo, 'scripts', 'check.mjs');
  const ownCheck = fs.existsSync(check) && !textOf(check).includes('/* @steps */');
  const machine = ['.claude/harness.json', '.claude/settings.json', ...(ownCheck ? [] : ['scripts/check.mjs'])];
  // A file without extension too: Prettier parses .githooks/pre-commit as JavaScript, from its node shebang.
  const lines = [...new Set(items.filter((i) => i.kind === 'owned' || machine.includes(i.rel)).map((i) => i.rel)
    .filter((rel) => /\.(?:[cm]?js|json|md|ya?ml)$/.test(rel) || !path.posix.basename(rel).includes('.')))]
    .map((rel) => `/${rel}`);
  if (lines.length === 0) return null;
  // Written by the audit's write-status.mjs, not by a layer, with the same JSON.stringify, and committed after an audit.
  lines.push(`/${STATUS_FILE}`);
  return appendLines('.prettierignore', (text) => {
    const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
    const missing = lines.filter((l) => !have.has(l));
    if (missing.length === 0) return [];
    ctx.notes.push(`.prettierignore (file protetto) ora esclude i file che l'harness scrive nel suo formato: ${missing.join(', ')}. Prettier non li riformatta e verify li confronta con quelli del plugin`);
    return have.has(PRETTIER_HEADER) ? missing : [PRETTIER_HEADER, ...missing];
  });
}
const LIB = owned('.claude/hooks/lib.mjs', 'claude/hooks/lib.mjs');
const WEAKENING = owned('.claude/hooks/weakening.mjs', 'claude/hooks/weakening.mjs');
const GUARD = owned('.claude/hooks/guard.mjs', 'claude/hooks/guard.mjs');

function settingsEdit(layer, drop = []) {
  return edit('.claude/settings.json', (text) => {
    let current = {};
    if (text !== null) {
      current = (() => {
        try {
          return JSON.parse(text.replace(/^\uFEFF/, ''));
        } catch {
          throw new Refusal('.claude/settings.json non è JSON valido: correggilo prima.');
        }
      })();
    }
    if (current === null || typeof current !== 'object' || Array.isArray(current)) throw new Refusal('.claude/settings.json non contiene un oggetto JSON.');
    return `${JSON.stringify(mergeSettings(current, SETTINGS_FRAGMENTS[layer], drop), null, 2)}\n`;
  });
}

function needConfig(ctx) {
  if (ctx.foreign) throw new Refusal(ctx.foreign);
  if (ctx.configError) throw new Refusal(ctx.configError.message);
  if (!ctx.config) throw new Refusal('Manca .claude/harness.json valido: applica prima lo strato 2.');
  return ctx.config;
}

// ----------------------------------------------------------------------------------------------- another harness

// The scripts this plugin installs in .claude/hooks: any other script there is not ours.
export const OUR_HOOK_SCRIPTS = new Set(['lib.mjs', 'guard.mjs', 'file-check.mjs', 'stop-check.mjs', 'weakening.mjs', 'pre-commit.mjs', 'py-shadow.py']);
const SCRIPT_PATH = /(?:\$\{?CLAUDE_PROJECT_DIR\}?"?[\\/]|(?<=^|[\s"'])(?:\.[\\/])?)((?:[\w.-]+[\\/])*[\w.-]+\.(?:mjs|cjs|js|py|sh))(?=$|[\s"'])/g;
/** True when a script `depth` folders below .claude/hooks loads lib.mjs there: import, import() or require(). */
const importsLib = (text, depth) => new RegExp(String.raw`(?:\bfrom\s*|\b(?:import|require)\s*\(\s*)["']${depth === 0 ? String.raw`\./` : String.raw`(?:\.\./){${depth}}`}lib\.mjs["']`).test(text);
const MAX_HOOK_ENTRIES = 1000;

/** The repo files a hook command runs, as paths relative to the root: `node "$CLAUDE_PROJECT_DIR"/.claude/hooks/x.mjs`, quoted either way, or relative. */
export function hookScripts(command) {
  return [...String(command).matchAll(SCRIPT_PATH)].map((m) => m[1].replace(/\\/g, '/'));
}

/** Every hook command of a settings object: { event, matcher, command }. */
export function hookEntries(settings) {
  const out = [];
  for (const [event, entries] of Object.entries(settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const h of Array.isArray(entry?.hooks) ? entry.hooks : []) out.push({ event, matcher: String(entry.matcher ?? ''), command: String(h?.command ?? '') });
    }
  }
  return out;
}

const textOf = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

/**
 * The migration message when another harness lives in .claude, or null. Another harness is a harness.json that is
 * not ours (not even an invalid one of ours), a lib.mjs that is not ours, or a script in .claude/hooks that imports
 * ./lib.mjs and is not ours: our lib.mjs has the same name, and replacing it breaks that script.
 */
function foreignHarness(repo) {
  const hooksDir = path.join(repo, '.claude', 'hooks');
  const raw = readJson(path.join(repo, '.claude', 'harness.json'));
  const foreignConfig = raw !== null && !(raw.version === 1 && Array.isArray(raw.check?.argv));
  const libFile = path.join(hooksDir, 'lib.mjs');
  const foreignLib = fs.existsSync(libFile) && !textOf(libFile).startsWith('// agent-harness:');
  // Subfolders too, bounded: a script there reaches our lib.mjs through ../lib.mjs. Links are not followed.
  const dependents = (fs.existsSync(hooksDir) ? fs.readdirSync(hooksDir, { recursive: true }).slice(0, MAX_HOOK_ENTRIES) : [])
    .map((entry) => String(entry).split(path.sep).join('/'))
    .filter((rel) => {
      const depth = rel.split('/').length - 1;
      const file = path.join(hooksDir, ...rel.split('/'));
      return /\.(?:mjs|cjs|js)$/.test(rel) && !(depth === 0 && OUR_HOOK_SCRIPTS.has(rel)) && fs.lstatSync(file).isFile() && importsLib(textOf(file), depth);
    })
    .map((rel) => `.claude/hooks/${rel}`);
  if (!foreignConfig && !foreignLib && dependents.length === 0) return null;
  const registered = ['.claude/settings.json', '.claude/settings.local.json'].flatMap((rel) => hookEntries(readJson(path.join(repo, ...rel.split('/'))))
    .filter((h) => hookScripts(h.command).some((s) => s.startsWith('.claude/hooks/') && !OUR_HOOK_SCRIPTS.has(s.slice('.claude/hooks/'.length))))
    .map((h) => `${rel}: ${q(`${h.event}${h.matcher ? ` su ${h.matcher}` : ''}`, 60)} → ${q(h.command, 120)}`));
  const lines = [
    'In .claude c\'è la configurazione di un altro harness: non scrivo niente, perché i suoi hook importano .claude/hooks/lib.mjs e quel nome lo usa anche agent-harness.',
    'Per migrare, su questo ramo e in un commit tuo (chore: remove the previous harness):',
    ...(foreignConfig ? ['- togli .claude/harness.json: ha lo schema di un altro harness (git rm .claude/harness.json)'] : []),
    ...(foreignLib ? ['- togli .claude/hooks/lib.mjs: non è quello di agent-harness'] : []),
    ...dependents.map((rel) => `- togli ${q(rel)}: carica .claude/hooks/lib.mjs`),
    ...registered.map((r) => `- togli la registrazione da ${r}`),
    'Le altre parti di quell\'harness (regole deny, pre-commit, CI, AGENTS.md) restano: rivedile prima del commit. Poi rilancia questo strato.',
  ];
  return lines.join('\n');
}

const FOREIGN_COMMAND = /\/ai-native-harness:[\w-]*/g;
// Hook and script paths an instruction can name: a file under .claude/hooks or scripts, or a git hook.
const HOOK_PATH = /(?<![\w./-])((?:\.claude\/hooks\/|scripts\/)[\w./-]*\.(?:mjs|cjs|js|ts|py|sh)|\.githooks\/[\w.-]*[\w-])(?![\w/-])/g;

/**
 * The lines of an AGENTS.md that no longer hold: a command of another harness (/ai-native-harness:learn), or a hook
 * or script path that does not exist. [{ line, learn, why }], `learn` inside «## Quando sbagli» (S11). HTML comments
 * are skipped. Read only: a person rewrites them. Prose about another harness that names no path is not seen.
 */
export function staleInstructions(root, text) {
  const out = [];
  let comment = false;
  let learn = false;
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, i) => {
    let line = '';
    for (let rest = raw; rest;) {
      const at = rest.indexOf(comment ? '-->' : '<!--');
      if (!comment) line += at === -1 ? rest : rest.slice(0, at);
      rest = at === -1 ? '' : rest.slice(at + (comment ? 3 : 4));
      if (at !== -1) comment = !comment;
    }
    if (/^#{1,2}\s/.test(line)) learn = /^## Quando sbagli\s*$/.test(line);
    const missing = [...line.matchAll(HOOK_PATH)].map((m) => m[1])
      .filter((rel) => !rel.split('/').includes('..') && !fs.existsSync(path.join(root, ...rel.split('/'))));
    const why = [...new Set([...missing, ...[...line.matchAll(FOREIGN_COMMAND)].map((m) => m[0])])];
    if (why.length > 0) out.push({ line: i + 1, learn, why });
  });
  return out;
}

/** The setup note for the stale lines of AGENTS.md (all of them, or only those of «Quando sbagli»). */
function staleNote(ctx, onlyLearn) {
  const file = path.join(ctx.repo, 'AGENTS.md');
  if (!fs.existsSync(file)) return;
  const stale = staleInstructions(ctx.repo, fs.readFileSync(file, 'utf8')).filter((s) => !onlyLearn || s.learn);
  if (stale.length === 0) return;
  ctx.notes.push(`AGENTS.md ha istruzioni che non valgono più, comandi di un altro harness o file che non esistono: ${stale.map((s) => `riga ${s.line}: ${s.why.join(', ')}`).join('; ')}. Lo strato non tocca AGENTS.md: correggile a mano`);
}

function plan(layer, ctx) {
  switch (layer) {
    case 1:
      staleNote(ctx, false);
      return [
        keep('AGENTS.md', () => asset('AGENTS.template.md')),
        edit('CLAUDE.md', (text) => {
          if (text !== null && /^@AGENTS\.md\s*$/m.test(text)) return text;
          return text === null ? '@AGENTS.md\n' : `${text.replace(/\n*$/, '\n\n')}@AGENTS.md\n`;
        }),
      ];
    case 2:
      if (ctx.configError) throw new Refusal(ctx.configError.message); // kept as it is, so it must be valid
      return [keep('.claude/harness.json', () => `${JSON.stringify(buildConfig(ctx.facts, chooseProfiles(ctx.facts, ctx.profile), chooseCi(ctx.facts, ctx.ci)), null, 2)}\n`), LIB];
    case 3: {
      const config = needConfig(ctx);
      // The steps from the repo as it is now; the repo's scripts only with the manager's configuration protected.
      const generate = () => {
        const { steps, notes } = buildSteps(ctx.facts, config.profiles, protectsManagerConfig(config));
        ctx.notes.push(...notes.map((n) => `check: ${n}`));
        return checkFile(config, steps);
      };
      const files = [edit(config.check.file, (text) => {
        if (text === null) return generate();
        // A check this layer generated: the plugin's template with its own steps, and the scripts of its
        // `<manager> run` steps recorded again from package.json, which a person has committed (the tree is clean).
        const generated = checkSteps(config.check.file, text);
        if (!generated) return text; // a check the repo wrote
        if (generated.problem) {
          ctx.notes.push(`${generated.problem}: non lo rigenero, lo rivede una persona`);
          return text;
        }
        // No step is always red and holds nothing a person chose: generated again, as the first time.
        if (generated.steps.length === 0) return generate();
        // Recording again needs the same protection as generating: a repo script's tool can start the manager, which
        // reads .npmrc (node-options, script-shell). A harness.json from an older version, or one a person changed,
        // may lack the rule; the launcher list alone cannot stand in for it.
        const runsRepoScript = (step) => !Array.isArray(step) && (typeof step.script === 'string' || isManagerRun(step));
        if (generated.steps.some(runsRepoScript) && !protectsManagerConfig(config)) {
          throw new Refusal(`Il check lancia script del repo, ma .claude/harness.json non protegge ${MANAGER_CONFIG_FILES.join(', ')}, che decidono come il gestore e i suoi strumenti li lanciano: non li registro di nuovo. Una persona aggiunge a "protected" la regola sul glob ${MANAGER_CONFIG_RULE.glob} e rilancia lo strato 3, oppure cancella ${config.check.file} e rilancia lo strato 3, che torna ai passi generici.`);
        }
        return checkFile(config, generated.steps.map((step) => {
          if (Array.isArray(step)) return step;
          // The L1 filter holds when a script is recorded again, as when it first became a step: the Stop runs the
          // check. It covers the pre and post scripts the manager runs around it.
          const script = typeof step.script === 'string' ? step.script : isManagerRun(step) ? step.argv[2] : null;
          const rewriting = script === null ? undefined : rewritingScript(ctx.facts.pkg?.scripts, script);
          if (rewriting) {
            throw new Refusal(`Lo script ${q(rewriting)} del passo ${q(step.name)} del check ora riscrive file o attende modifiche (--fix, --write, --watch, -u, …): non diventa un passo del check. Una persona cambia lo script, oppure cancella ${config.check.file} e rilancia lo strato 3.`);
          }
          if (typeof step.script === 'string') {
            // A JS-file step's argv comes from the script text: built again from package.json, never only re-recorded.
            const rebuilt = nodeEntryStep(ctx.facts, step.name, step.script);
            if (!rebuilt) throw new Refusal(`Lo script ${q(step.script)} del passo ${q(step.name)} del check non è più un solo comando semplice di una dipendenza dichiarata: una persona cancella ${config.check.file} e rilancia lo strato 3, che torna al passo generico.`);
            const { text: _, ...fields } = rebuilt;
            return fields;
          }
          if (!isManagerRun(step)) return step;
          const scripts = scriptsAround(ctx.facts.pkg?.scripts, step.argv[2]);
          if (!scripts) throw new Refusal(`package.json non ha un oggetto "scripts": il passo ${JSON.stringify(step.name)} del check non si può registrare.`);
          return { ...step, scripts };
        }));
      }), LIB];
      // The Python steps ask this probe which repo files would run in place of a module.
      if (config.profiles.includes('python')) files.push(owned('.claude/hooks/py-shadow.py', 'claude/hooks/py-shadow.py'));
      return files;
    }
    case 4:
      needConfig(ctx);
      return [LIB, GUARD, settingsEdit(4)];
    case 5:
      needConfig(ctx);
      return [LIB, owned('.claude/hooks/file-check.mjs', 'claude/hooks/file-check.mjs'), settingsEdit(5)];
    case 6: {
      const config = needConfig(ctx);
      if (!ctx.facts.has(config.check.file)) throw new Refusal(`Manca ${config.check.file}: applica prima lo strato 3.`);
      const files = [LIB, WEAKENING, owned('.claude/hooks/stop-check.mjs', 'claude/hooks/stop-check.mjs'), settingsEdit(6)];
      return [...files, ...ignoreForStop(ctx.repo, LOCAL_SETTINGS)];
    }
    case 7: {
      // Decided before any file is written: a deny that hides .env.example makes verify FAIL S7.
      const hiding = (rel) => {
        const deny = readJson(path.join(ctx.repo, ...rel.split('/')))?.permissions?.deny;
        return Array.isArray(deny) ? deny.filter((r) => typeof r === 'string' && hidesExamples(r)) : [];
      };
      const shared = hiding('.claude/settings.json');
      const local = hiding('.claude/settings.local.json');
      const why = 'nascondono anche .env.example, .env.sample e .env.template (in Claude Code un deny vince su ogni allow)';
      // A rule that denies more than the repo's .env files is never dropped by the script, flag or not.
      const broad = shared.filter((rule) => !safeToReplace(rule));
      if (broad.length > 0) {
        throw new Refusal([
          `.claude/settings.json ha regole deny che ${why} e che negano più dei .env del repo: ${broad.map((r) => q(r)).join(', ')}.`,
          'Lo strato non le toglie, nemmeno con --replace-env-deny: toglile o restringile a mano (es. Read(./secrets/**) al posto di Read(./*)) in un commit tuo, poi rilancia lo strato.',
        ].join('\n'));
      }
      // Never weakened in silence: the narrower set replaces them only after a person said yes.
      if (shared.length > 0 && !ctx.replaceEnvDeny) {
        throw new Refusal([
          `.claude/settings.json ha regole deny sui .env del repo che ${why}: ${shared.map((r) => q(r)).join(', ')}.`,
          'Con queste, /agent-harness:verify dà FAIL su S7. Con --replace-env-deny lo strato toglie solo queste e le sostituisce con le regole per nome dei .env veri (.env, .env.local, .env.production, …) più l\'hook guard.mjs, che nega in lettura anche le varianti non elencate (.env.bak, .env.foo).',
          'Limite: quelle varianti restano negate solo finché gli hook sono attivi (niente "disableAllHooks", Node installato).',
          'Se l\'umano è d\'accordo, rilancia con --replace-env-deny. Le regole deny di Edit restano come sono.',
        ].join('\n'));
      }
      if (shared.length > 0) ctx.notes.push(`tolte da .claude/settings.json le regole deny che ${why}: ${shared.map((r) => q(r)).join(', ')}. I .env veri restano negati per nome; le varianti non elencate (.env.bak, .env.foo) le nega guard.mjs, solo con gli hook attivi`);
      if (local.length > 0) ctx.notes.push(`.claude/settings.local.json ha regole deny che ${why}: ${local.map((r) => q(r)).join(', ')}. Quel file è locale e non lo tocco: verify darà FAIL su S7 finché una persona non le toglie`);
      return [LIB, GUARD, settingsEdit(7, shared)];
    }
    case 8:
      needConfig(ctx);
      return [LIB, owned('.claude/hooks/pre-commit.mjs', 'claude/hooks/pre-commit.mjs'), owned('.githooks/pre-commit', 'githooks/pre-commit', 0o755)];
    case 9: {
      const config = needConfig(ctx);
      if (!ctx.facts.has(config.check.file)) throw new Refusal(`Manca ${config.check.file}: applica prima lo strato 3.`);
      if (!config.check.argv.every((a) => /^[\w./-]+$/.test(a))) throw new Refusal('check.argv contiene caratteri che la CI non può scrivere così come sono: scrivi la CI a mano.');
      if (config.ci.length === 0) throw new Refusal('harness.json ha "ci": []. Indica --ci github o gitlab allo strato 2, o correggi "ci" a mano.');
      const files = [LIB, WEAKENING];
      if (config.ci.includes('github')) files.push(keep('.github/workflows/harness.yml', () => githubWorkflow(ctx.facts, config)), keep('.github/dependabot.yml', () => dependabot(ctx.facts, config)), keep('.github/CODEOWNERS', () => codeowners(config)));
      if (config.ci.includes('gitlab')) files.push(keep('.gitlab-ci.yml', () => gitlabCi(ctx.facts, config)), keep('.gitlab/CODEOWNERS', () => codeowners(config)));
      return files;
    }
    case 10:
      return [LIB, WEAKENING, owned('.claude/agents/adversarial-reviewer.md', 'claude/agents/adversarial-reviewer.md'), owned('.claude/commands/adversarial-review.md', 'claude/commands/adversarial-review.md')];
    case 11:
      if (!ctx.facts.has('AGENTS.md')) throw new Refusal('Manca AGENTS.md: applica prima lo strato 1.');
      staleNote(ctx, true);
      return [
        keep('docs/harness-log.md', () => asset('harness-log.template.md').replace('{{YYYY-MM-DD}}', today())),
        edit('AGENTS.md', (text) => (/^## Quando sbagli\s*$/m.test(text) ? text : `${text.replace(/\n*$/, '\n\n')}${asset('AGENTS.quando-sbagli.md')}`)),
      ];
    default:
      throw new Refusal('Lo strato va da 1 a 11.');
  }
}

// ----------------------------------------------------------------------------------------------- git and files

function git(repo, args) {
  const program = resolveProgram('git', repo);
  if (!program) throw new Refusal('git non è nel PATH.');
  return spawnSync(program.command, ['-c', 'core.quotepath=off', ...args], { cwd: repo, encoding: 'utf8', shell: false, timeout: 60_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

const AUDIT_OUTPUTS = ['AI-READINESS.md', '.claude/harness-status.json'];

function preconditions(repo) {
  const top = git(repo, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Refusal('Non è un repo git.');
  if (path.resolve(fs.realpathSync.native(top.stdout.trim())) !== repo) throw new Refusal('Indica la radice del repo (--repo), non una sottocartella.');
  const branch = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (!branch) throw new Refusal('HEAD non è su un ramo: crea il ramo harness/setup (git switch -c harness/setup).');
  if (['main', 'master'].includes(branch)) throw new Refusal(`Sei su ${branch}: setup non lavora sul ramo principale. Crea il ramo con: git switch -c harness/setup`);
  const status = git(repo, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status.status !== 0) throw new Refusal('git status non risponde.');
  // The audit's two outputs may wait uncommitted: a layer commits only what this script stages.
  const dirty = status.stdout.split('\n').filter((line) => line.trim() !== '' && !AUDIT_OUTPUTS.includes(line.slice(3)));
  if (dirty.length > 0) throw new Refusal("L'albero di lavoro non è pulito: committa o metti da parte le modifiche, così ogni strato resta un commit suo.");
}

/** Writes a file inside the repo, never through a link. */
function writeInside(repo, rel, content, mode) {
  const target = path.join(repo, ...rel.split('/'));
  let dir = repo;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) fs.mkdirSync(dir);
    else if (!stat.isDirectory()) throw new Refusal(`${rel}: un componente del percorso è un link o un file, non scrivo.`);
  }
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Refusal(`${rel} è un link: non scrivo attraverso un link.`);
  fs.writeFileSync(target, content);
  if (mode && process.platform !== 'win32') fs.chmodSync(target, mode);
}

/** True for a path whose name is a .env file with secrets or a private key: setup never writes nor stages one. */
export const isSecretPath = (rel) => {
  const base = canonical(path.posix.basename(rel));
  return isEnvSecret(base) || isKeyFile(base);
};

/** The paths a git listing prints, one per line; a Refusal when git fails (check-ignore exits 1 when none is ignored). */
function gitPaths(repo, args) {
  const r = git(repo, args);
  if (r.status !== 0 && !(args.includes('check-ignore') && r.status === 1)) throw new Refusal(`git ${args.find((a) => !a.startsWith('-'))} non risponde: niente scritto.`);
  return new Set(r.stdout.split(args.includes('-z') ? '\0' : '\n').filter(Boolean));
}

export function applyLayer(layer, { repo, profile, ci, dryRun = false, replaceEnvDeny = false }) {
  repo = fs.realpathSync.native(repo);
  preconditions(repo);
  const facts = repoFacts(repo);
  const foreign = foreignHarness(repo);
  // Validated only for the layers that read it (needConfig): S1, S7, S10 and S11 do not.
  const existing = foreign ? null : readJson(path.join(repo, '.claude', 'harness.json'));
  let config = null;
  let configError = null;
  if (existing) {
    try {
      config = validateConfig(existing);
    } catch (error) {
      configError = error;
    }
  }
  const ctx = { repo, facts, config, configError, foreign, notes: [], profile, ci, replaceEnvDeny };
  const report = [];
  const changed = [];
  const items = plan(layer, ctx);
  if (foreign && items.some((i) => i.rel.startsWith('.claude/'))) throw new Refusal(foreign);
  const ignore = prettierIgnore(ctx, items);
  if (ignore) items.push(ignore);
  // Every check before anything is written. The configuration names the check file: never a secret's name.
  const secret = items.find((i) => isSecretPath(i.rel));
  if (secret) throw new Refusal(`${secret.rel} ha il nome di un segreto (.env, chiave privata): setup non lo scrive e non lo mette in stage.`);
  const rels = items.map((i) => i.rel);
  // Pathspecs read literally; check-ignore takes plain paths and refuses the option. It never reports a tracked file.
  const tracked = gitPaths(repo, ['--literal-pathspecs', 'ls-files', '-z', '--', ...rels]);
  const ignored = gitPaths(repo, ['check-ignore', '--', ...rels]);
  const planned = items.map((item) => {
    const file = path.join(repo, ...item.rel.split('/'));
    // Compared without CR: a Windows checkout with autocrlf is not a change. A raw edit keeps the file's own line endings.
    const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const current = raw === null || item.raw ? raw : raw.replace(/\r\n/g, '\n');
    let next;
    if (item.kind === 'keep') next = current ?? item.content();
    else if (item.kind === 'owned') next = item.content();
    else next = item.change(current);
    return { ...item, current, next };
  });
  // git add -f only for the harness's own files and those this run creates. An existing file that git ignores and
  // does not track (a private CLAUDE.md in .git/info/exclude, a .env) is the repo's: not edited, not staged.
  const repoIgnored = planned.filter((p) => p.current !== null && p.kind !== 'owned' && ignored.has(p.rel)).map((p) => p.rel);
  if (repoIgnored.length > 0) {
    throw new Refusal([
      `${repoIgnored.join(', ')}: il file esiste ma git lo ignora e non lo traccia (.gitignore, .git/info/exclude o l'ignore globale). Lo strato lo modificherebbe e lo metterebbe in stage con git add -f: non scrivo niente.`,
      'Se deve entrare nel repo, rileggilo e traccialo tu (git add -f <file>, poi commit); se è privato, spostalo (per le note personali c\'è CLAUDE.local.md). Poi rilancia lo strato.',
    ].join('\n'));
  }
  for (const p of planned) {
    if (p.current !== null && p.next === p.current) {
      // A file on disk that git does not track (a run that stopped before `git add`) is not in place yet.
      if (tracked.has(p.rel)) {
        report.push(`= ${p.kind === 'keep' ? 'presente, non lo tocco' : 'invariato'}  ${p.rel}`);
        continue;
      }
      report.push(`+ da tracciare (sul disco, non in git)  ${p.rel}`);
    } else {
      report.push(`${p.current === null ? '+ creato' : '~ aggiornato'}  ${p.rel}`);
      if (!dryRun) writeInside(repo, p.rel, p.next, p.mode);
    }
    changed.push(p);
  }
  // The harness files must be tracked, whatever ignores them (.gitignore, .git/info/exclude, the global ignore): the
  // Stop reads only the project's .gitignore files, and an untracked hook is not in the commit or in CI.
  const forced = changed.filter((c) => c.kind === 'owned' || c.current === null);
  const forcedIgnored = forced.filter((c) => ignored.has(c.rel)).map((c) => c.rel);
  if (forcedIgnored.length > 0) ctx.notes.push(`ignorati da git ma file dell'harness, da tracciare: ${forcedIgnored.join(', ')}. Li metto in stage con git add -f; dopo il commit git li segue comunque`);
  if (!dryRun) {
    // A tracked file under an ignored folder (.claude/ in info/exclude) makes a plain `git add` exit 1: `-u` stages
    // tracked changes whatever ignores them, and never adds an untracked file.
    const rest = changed.filter((c) => !forced.includes(c));
    for (const [flags, list] of [[['-f'], forced], [['-u'], rest.filter((c) => tracked.has(c.rel))], [[], rest.filter((c) => !tracked.has(c.rel))]]) {
      if (list.length === 0) continue;
      const add = git(repo, ['--literal-pathspecs', 'add', ...flags, '--', ...list.map((c) => c.rel)]);
      if (add.status !== 0) throw new Refusal('git add non è riuscito.');
    }
    for (const c of changed.filter((i) => i.mode)) git(repo, ['--literal-pathspecs', 'update-index', '--chmod=+x', '--', c.rel]);
  }
  return { report, notes: ctx.notes, changed: changed.map((c) => c.rel), commit: changed.length > 0 ? LAYERS[layer].commit : null };
}

const HUMAN_STEPS = {
  1: 'Compila i segnaposto {{…}} di AGENTS.md con fatti del repo (git add AGENTS.md) prima del commit.',
  4: 'Gli hook valgono dalla prossima sessione di Claude Code, o dopo averli rivisti in /hooks.',
  5: 'Gli hook valgono dalla prossima sessione di Claude Code, o dopo averli rivisti in /hooks.',
  6: 'Gli hook valgono dalla prossima sessione di Claude Code, o dopo averli rivisti in /hooks.',
  7: 'Gli hook valgono dalla prossima sessione di Claude Code, o dopo averli rivisti in /hooks.',
  8: "Per attivarlo serve l'umano: git config core.hooksPath .githooks",
  9: 'Controlla la riga di installazione delle dipendenze nella CI prima del commit.',
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const options = { repo: '.' };
    let layer = null;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--dry-run') options.dryRun = true;
      else if (a === '--replace-env-deny') options.replaceEnvDeny = true;
      else if (['--repo', '--profile', '--ci'].includes(a) && args[i + 1]) options[a.slice(2)] = args[(i += 1)];
      else if (/^\d+$/.test(a) && layer === null) layer = Number(a);
      else throw new Refusal('Uso: apply-layer.mjs <1-11> [--repo <dir>] [--profile node-ts|python|mixed] [--ci github,gitlab|none] [--replace-env-deny] [--dry-run]');
    }
    if (!LAYERS[layer]) throw new Refusal('Lo strato va da 1 a 11.');
    const result = applyLayer(layer, options);
    console.log(`S${layer} · ${LAYERS[layer].title}`);
    for (const line of [...result.report, ...result.notes.map((n) => `! ${n}`)]) console.log(line);
    if (result.commit) {
      if (HUMAN_STEPS[layer]) console.log(`! ${HUMAN_STEPS[layer]}`);
      console.log(`${options.dryRun ? 'prova, niente scritto' : 'in stage'} · commit: ${result.commit}`);
    } else console.log('nessuna modifica: lo strato è già a posto');
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : `apply-layer: errore inatteso (${error.code ?? error.name}). Niente in stage.`);
    process.exit(1);
  }
}
