#!/usr/bin/env node
// agent-harness Stop hook (S6): the turn does not end while
//   - the single check is red (a check that does not start is red),
//   - the diff from the session base adds skip/only markers or other weakenings,
//   - a protected file differs from the session base, or one that git ignores sits under .claude or .githooks,
//   - .claude/settings.local.json switches the hooks off or moves what they run.
// Exit 2 sends the reason back to the model. After stop.maxAttempts blocks in a row it lets go (exit 0) and tells
// the human the check is RED. `stop_hook_active` only counts attempts, it never lets a red check through.
// The counter lives outside the repo, one file per session; rewriting it can only bring the RED message forward.
// Giving up RED also appends a line without content to stop-rosso.log next to the counters, for unattended runs.
// The unattended skip (two consents) skips only the check: the git scans, which take seconds, still block.
// The session base is recorded at the first Stop of the session, next to the counters: the merge-base with the
// upstream when there is one (it also covers what the first turn committed), else HEAD. Written once, never moved by a
// later turn: what the agent commits is still compared.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, ROOT, UNTRACKED, allowedPrograms, canonical, committedFiles, failedSteps, fence, gitScanConfig, globMatch, hookDeadline, loadConfig, protectionRules, readHookInput, runProgram, sanitize, STATUS_FILE, stopCounterDir, timeLeft } from './lib.mjs';
import { workingTreeFindings, formatFinding } from './weakening.mjs';

// git and the check share one budget that ends before the hook timeout in settings.json: a check that runs out of
// time is reported RED by this hook instead of being killed by Claude Code without a word.
const DEADLINE = hookDeadline('stop');
const GIT_CAP_MS = 60_000;
const NOT_YOURS = 'Non annullare modifiche che non hai fatto tu: fermati e chiedi all\'umano.';

const say = (text) => process.stderr.write(`${sanitize(text)}\n`);

// Windows has no O_NOFOLLOW: there a link in place of the counter is refused by the lstat before the open.
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const isLink = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink());

/**
 * The folder of the counters and of the give-up log, or null when it cannot be trusted: it must be a real folder
 * and, on POSIX, owned by this user and closed to others (0700). Without it the hook keeps blocking: the human
 * still sees the RED check.
 */
function privateDir() {
  const dir = stopCounterDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return null;
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) return null;
  } catch {
    return null;
  }
  return dir;
}

/**
 * A file of this session in the private folder ("json": the counter, "base": the session base), or null. session_id
 * is hook input: hashed, so it can never shape a path.
 */
function sessionFile(sessionId, extension) {
  const dir = privateDir();
  return dir && path.join(dir, `${crypto.createHash('sha256').update(`${ROOT}\0${sessionId}`).digest('hex').slice(0, 32)}.${extension}`);
}
const counterFile = (sessionId) => sessionFile(sessionId, 'json');

/**
 * Appends "<UTC time> sessione=<sha256 of session_id> stop esaurito ROSSO" to stop-rosso.log in the private folder:
 * a run without a person (claude -p) leaves a trace a pipeline can read after it. No repo path, no output, no id.
 * ponytail: the log only grows, one short line per give-up; rotate it when that ever matters.
 */
function logGiveUp(sessionId) {
  const dir = privateDir();
  if (!dir) return;
  const file = path.join(dir, 'stop-rosso.log');
  try {
    if (isLink(file)) return;
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, `${new Date().toISOString()} sessione=${crypto.createHash('sha256').update(sessionId).digest('hex')} stop esaurito ROSSO\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // The systemMessage still reaches the human of an attended session.
  }
}

function readAttempts(file) {
  try {
    if (!file || isLink(file)) return 0;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    try {
      const n = JSON.parse(fs.readFileSync(fd, 'utf8')).attempts;
      return Number.isInteger(n) && n >= 0 ? n : 0;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
}

function writeAttempts(file, attempts) {
  try {
    if (!file || isLink(file)) return;
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ attempts }));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Without a counter the hook keeps blocking: the human still sees the RED check.
  }
}

// Pinned to this work tree like every scanner call (gitScanConfig): a core.worktree in the repo config cannot point
// git elsewhere.
const git = (args) => runProgram(['git', ...gitScanConfig(ROOT), ...args], { root: ROOT, allowed: new Set(['git']), timeoutMs: timeLeft(DEADLINE, GIT_CAP_MS) });

/**
 * Files that differ from `base` (committed since, staged or not, and untracked), or null when git cannot say.
 * Without rename detection: a protected file moved away with git mv is listed by its old name too.
 */
function changedFiles(base) {
  const tracked = git(['diff', '--name-only', '-z', '--no-renames', base]);
  const untracked = git([...UNTRACKED.config, ...UNTRACKED.args]);
  if (tracked.status !== 0 || untracked.status !== 0) return null;
  return [...tracked.output.split('\0'), ...untracked.output.split('\0')].filter(Boolean);
}

const SHA = /^[0-9a-f]{40,64}$/;
/** The commit sha a revision names, or null. Revisions here are fixed words or shas, never input. */
function commitOf(rev) {
  const r = git(['rev-parse', '--verify', '-q', `${rev}^{commit}`]);
  const sha = r.output.trim();
  return r.status === 0 && SHA.test(sha) ? sha : null;
}
function mergeBase(a, b) {
  const r = git(['merge-base', a, b]);
  const sha = r.output.trim();
  return r.status === 0 && SHA.test(sha) ? sha : null;
}
// ponytail: one small file per session, kept for its whole life; files older than this go when a new one is written.
const BASE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** The base recorded for this session: a sha, null when there is none, or "" when the file is there but unreadable. */
function readBase(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    if (isLink(file)) return '';
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    try {
      const text = fs.readFileSync(fd, 'utf8').trim();
      return SHA.test(text) ? text : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Writes the base once (O_EXCL): a later turn never moves it. Prunes the base files of old sessions. */
function recordBase(file, sha) {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, sha);
    } finally {
      fs.closeSync(fd);
    }
    const dir = path.dirname(file);
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.base'))) {
      const other = path.join(dir, name);
      const stat = fs.lstatSync(other, { throwIfNoEntry: false });
      if (stat?.isFile() && Date.now() - stat.mtimeMs > BASE_MAX_AGE_MS) fs.rmSync(other, { force: true });
    }
  } catch {
    // Already there (a parallel Stop), or no folder: the next Stop reads or retries.
  }
}

/**
 * Moves the base back to an older commit: written to a new file (O_EXCL, never through a link) and renamed over the
 * old one, so a reader sees one sha or the other. On failure the old base stays, and the next Stop reports again.
 */
function moveBase(file, sha) {
  const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, sha);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * The commit the scans compare from, and a problem to report when the recorded one no longer holds: { base, problem }.
 * The recorded session base when it is still behind HEAD. History rewritten under it (an amend, a reset, a branch
 * switch): the base moves back to the merge-base of the two, which only widens the diff and hides nothing, and the
 * rewrite is a problem (blocking) on this turn only. A recorded sha this repo does not have, or no merge-base
 * (unrelated history): the upstream merge-base or HEAD, and a problem on every turn. No base yet: the merge-base with the upstream
 * (covers what the first turn committed), else HEAD, recorded for the next turns. Without the private folder nothing
 * is recorded and every Stop starts from the upstream or HEAD, as before the session base existed: not a block (the
 * counters are gone too, it would never let go), but a `note` for the human.
 */
function sessionBase(sessionId, head) {
  const file = sessionFile(sessionId, 'base');
  const upstream = () => mergeBase('HEAD', '@{upstream}');
  const recorded = readBase(file);
  if (recorded === null) {
    const base = upstream() ?? head;
    if (file) recordBase(file, base);
    const from = base === head ? 'HEAD, e i commit della sessione non sono confrontati' : 'il merge-base con l\'upstream';
    return { base, problem: null, note: file ? null : `la base della sessione non si può registrare (la cartella dei contatori non è utilizzabile): lo Stop confronta da ${from}.` };
  }
  const known = recorded !== '' && commitOf(recorded) === recorded;
  if (known && git(['merge-base', '--is-ancestor', recorded, head]).status === 0) return { base: recorded, problem: null };
  const common = known ? mergeBase(recorded, head) : null;
  if (common) {
    moveBase(file, common);
    return { base: common, problem: `Controllo della base: storia riscritta (un amend, un reset, un cambio di ramo): la base della sessione (${recorded.slice(0, 12)}) non è più un antenato di HEAD. Il confronto parte ora dal merge-base ${common.slice(0, 12)}, che diventa la base della sessione: lo segnalo solo in questo turno. Se non l'hai riscritta tu, fermati e chiedi all'umano.` };
  }
  const base = upstream() || head;
  const what = known ? `la base della sessione (${recorded.slice(0, 12)}) non ha storia in comune con HEAD` : 'la base della sessione registrata accanto ai contatori non è un commit di questo repo';
  const how = base === head ? 'i commit della sessione non sono confrontati' : `il confronto parte da ${base.slice(0, 12)}`;
  return { base, problem: `Controllo della base: ${what}; ${how}. Il turno resta aperto finché una persona non guarda la storia. ${NOT_YOURS}` };
}

const LOCAL_SETTINGS = '.claude/settings.local.json';

/**
 * Protected files under .claude and .githooks that git ignores: neither the diff nor the untracked list shows them,
 * so a hook file Bash drops there would pass in silence. Only these two folders: elsewhere an ignored protected file
 * can be ordinary (an ignored lockfile), and node_modules and .venv have no baseline to compare with. A wholly
 * ignored folder comes as one entry (--directory). Ignored means by the project's .gitignore files, as for the
 * untracked list (UNTRACKED). settings.local.json is Claude Code's own: judged by its content. null when git cannot say.
 */
function ignoredProtected(rules) {
  const r = git([...UNTRACKED.config, 'ls-files', '--others', '--ignored', '--exclude-per-directory=.gitignore', '--directory', '-z', '--', '.claude', '.githooks']);
  if (r.status !== 0) return null;
  return r.output.split('\0').filter(Boolean).filter((rel) => {
    const form = canonical(rel.replace(/\/$/, ''));
    return form !== STATUS_FILE && form !== LOCAL_SETTINGS && rules.some((rule) => !rule.onlyIfCommitted && globMatch(rule.glob, form));
  });
}

// Variables that change what the hooks and the check load or run, which repository git reads, or where the counters
// and the session base live (stopCounterDir): a new folder would start the session from HEAD again.
const STEERING_ENV = /^(?:HARNESS_NO_STOP_CHECK|NODE_OPTIONS|NODE_PATH|PATH|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONCASEOK|PYTHONUSERBASE|NODE_TEST_CONTEXT|TEMP|TMP|TMPDIR|XDG_RUNTIME_DIR|HOME|USERPROFILE|PYTEST_ADDOPTS|PYTEST_PLUGINS|MYPYPATH|COVERAGE_\w+|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|EXEC_PATH|CONFIG\w*))$/i;

/**
 * What .claude/settings.local.json switches off or steers, by key name only, never a value. Claude Code writes the
 * file itself (the permissions it was told to remember) and git usually ignores it, so it is judged by these keys,
 * not by its presence. ponytail: a denylist of the keys that matter today; hooks it adds run beside the harness's.
 */
function localSettingsSwitches() {
  const file = path.join(ROOT, '.claude', 'settings.local.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  // A file the hook cannot read cannot be judged: it blocks, and a person looks at it.
  if (!stat) return [];
  if (!stat.isFile()) return ['non \u00E8 un file regolare'];
  if (stat.size > 1024 * 1024) return ['pesa oltre 1 MiB'];
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return ['non \u00E8 JSON valido'];
  }
  const env = value?.env !== null && typeof value?.env === 'object' ? Object.keys(value.env) : [];
  return [...(value?.disableAllHooks === true ? ['disableAllHooks'] : []), ...env.filter((k) => STEERING_ENV.test(k)).map((k) => `env.${k}`)];
}

// What the human should know about the session base even when nothing blocks (sessionBase).
let baseNote = null;

/** Every reason to block, as text for the model; empty when the turn may end. */
function problems(config, skipCheck, sessionId) {
  const found = [];
  const head = commitOf('HEAD');
  const { base, problem, note } = head ? sessionBase(sessionId, head) : { base: null, problem: null };
  baseNote = note ?? null;
  if (problem) found.push(problem);
  const since = base === head ? 'HEAD' : `HEAD o dalla base della sessione (${base?.slice(0, 12)}, commit compresi)`;
  const changed = base && changedFiles(base);
  if (!changed) {
    // Skipping these checks in silence would let a weakened diff end the turn.
    found.push('git non sa dire cosa è cambiato dalla base della sessione o da HEAD (il repo non ha ancora un commit, oppure git non risponde): file protetti e indebolimenti non controllati, il turno resta aperto. Se il repo non ha commit, chiedi all\'umano di farne uno.');
  } else {
    const rules = protectionRules(config);
    const committed = committedFiles(ROOT, timeLeft(DEADLINE, GIT_CAP_MS), base);
    const touched = changed.filter((rel) => {
      const form = canonical(rel);
      // A new migration is fine; changing one that the base already has is not.
      return form !== STATUS_FILE && rules.some((r) => globMatch(r.glob, form) && (!r.onlyIfCommitted || !committed || committed.has(form)));
    });
    if (touched.length > 0) found.push(`File protetti diversi da ${since}:\n${fence(touched.join('\n'), config.output)}\n${NOT_YOURS}`);
    const hidden = ignoredProtected(rules);
    if (hidden === null) found.push('git non sa elencare i file ignorati sotto .claude e .githooks: file protetti non controllati, il turno resta aperto.');
    else if (hidden.length > 0) found.push(`File protetti ignorati da git, sotto .claude o .githooks:\n${fence(hidden.join('\n'), config.output)}\n${NOT_YOURS}`);
    const switches = localSettingsSwitches();
    if (switches.length > 0) found.push(`${LOCAL_SETTINGS} spegne gli hook dell'harness, cambia cosa eseguono o non si lascia leggere (${switches.join(', ')}). ${NOT_YOURS}`);
    const weak = workingTreeFindings(ROOT, DEADLINE, base);
    if (weak.length > 0) {
      found.push(`Il diff da ${since} indebolisce i controlli:\n${fence(weak.map(formatFinding).join('\n'), config.output)}\nTogli il marcatore e correggi il codice o il test. Se non l'hai aggiunto tu: ${NOT_YOURS.toLowerCase()}`);
    }
  }
  if (skipCheck) return found;
  const run = runProgram(config.check.argv, { root: ROOT, allowed: allowedPrograms(config), timeoutMs: timeLeft(DEADLINE) });
  if (run.status !== 0) {
    found.push(`Check unico ROSSO (${config.check.argv.join(' ')}):\n${fence(failedSteps(run.output), config.output)}\nCorreggi il codice, non il check.`);
  }
  return found;
}

let hook = {};
let config = null;
let found;
try {
  hook = readHookInput();
  try {
    config = loadConfig(ROOT);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    found = [`${error.message}\nSenza configurazione il check non parte: è ROSSO. Chiedi all'umano di correggerla.`];
  }
  const skipCheck = Boolean(config?.stop.allowUnattendedSkip && process.env.HARNESS_NO_STOP_CHECK === '1');
  if (skipCheck) {
    const notice = 'agent-harness: check unico allo Stop SALTATO (run non presidiata: stop.allowUnattendedSkip e HARNESS_NO_STOP_CHECK=1). File protetti e indebolimenti restano controllati.';
    console.log(notice);
    say(notice);
  }
  found ??= problems(config, skipCheck, String(hook.session_id ?? ''));
} catch (error) {
  // Only a code: an unexpected message may carry an absolute path or a value from the environment.
  found = [`Errore interno nel check allo Stop (${error instanceof SyntaxError ? 'JSON' : error.code ?? error.name}): il check è da considerare ROSSO. Chiedi all'umano di lanciare /agent-harness:verify.`];
}

const file = counterFile(String(hook.session_id ?? ''));
if (found.length === 0) {
  if (file) fs.rmSync(file, { force: true });
  if (baseNote) console.log(JSON.stringify({ systemMessage: `agent-harness: ${baseNote}` }));
  process.exit(0);
}
const max = config?.stop.maxAttempts ?? 3;
const attempts = (hook.stop_hook_active === true ? readAttempts(file) : 0) + 1;
if (attempts > max) {
  if (file) fs.rmSync(file, { force: true });
  logGiveUp(String(hook.session_id ?? ''));
  const message = `agent-harness: check ROSSO, mi fermo dopo ${max} tentativi. Serve un umano: lancia il check e guarda il diff.`;
  console.log(JSON.stringify({ systemMessage: message }));
  say(message);
  process.exit(0);
}
writeAttempts(file, attempts);
say(`agent-harness: non puoi chiudere il turno (tentativo ${attempts} di ${max}).\n\n${[...found, ...(baseNote ? [`Nota: ${baseNote}`] : [])].join('\n\n')}`);
process.exit(2);
