#!/usr/bin/env node
// agent-harness Stop hook (S6): the turn does not end while
//   - the single check is red (a check that does not start is red),
//   - the diff against HEAD adds skip/only markers or other weakenings,
//   - a protected file differs from HEAD.
// Exit 2 sends the reason back to the model. After stop.maxAttempts blocks in a row it lets go (exit 0) and tells
// the human the check is RED. `stop_hook_active` only counts attempts, it never lets a red check through.
// The counter lives outside the repo, one file per session; rewriting it can only bring the RED message forward.
// Giving up RED also appends a line without content to stop-rosso.log next to the counters, for unattended runs.
// The unattended skip (two consents) skips only the check: the git scans, which take seconds, still block.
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

/** The counter file of this session, or null. session_id is hook input: hashed, so it can never shape a path. */
function counterFile(sessionId) {
  const dir = privateDir();
  return dir && path.join(dir, `${crypto.createHash('sha256').update(`${ROOT}\0${sessionId}`).digest('hex').slice(0, 32)}.json`);
}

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

/**
 * Files that differ from HEAD (tracked, staged or not, and untracked), or null when git cannot say. Without rename
 * detection: a protected file moved away with git mv is listed by its old name too.
 */
function changedFiles() {
  const git = (args) => runProgram(['git', ...gitScanConfig(ROOT), ...args], { root: ROOT, allowed: new Set(['git']), timeoutMs: timeLeft(DEADLINE, GIT_CAP_MS) });
  if (git(['rev-parse', '--verify', '-q', 'HEAD']).status !== 0) return null;
  const tracked = git(['diff', '--name-only', '-z', '--no-renames', 'HEAD']);
  const untracked = git([...UNTRACKED.config, ...UNTRACKED.args]);
  if (tracked.status !== 0 || untracked.status !== 0) return null;
  return [...tracked.output.split('\0'), ...untracked.output.split('\0')].filter(Boolean);
}

/** Every reason to block, as text for the model; empty when the turn may end. */
function problems(config, skipCheck) {
  const found = [];
  const changed = changedFiles();
  if (!changed) {
    // Skipping these checks in silence would let a weakened diff end the turn.
    found.push('git non sa dire cosa è cambiato rispetto a HEAD (il repo non ha ancora un commit, oppure git non risponde): file protetti e indebolimenti non controllati, il turno resta aperto. Se il repo non ha commit, chiedi all\'umano di farne uno.');
  } else {
    const rules = protectionRules(config);
    const committed = committedFiles(ROOT, timeLeft(DEADLINE, GIT_CAP_MS));
    const touched = changed.filter((rel) => {
      const form = canonical(rel);
      // A new migration is fine; changing one that HEAD already has is not.
      return form !== STATUS_FILE && rules.some((r) => globMatch(r.glob, form) && (!r.onlyIfCommitted || !committed || committed.has(form)));
    });
    if (touched.length > 0) found.push(`File protetti diversi da HEAD:\n${fence(touched.join('\n'), config.output)}\n${NOT_YOURS}`);
    const weak = workingTreeFindings(ROOT, DEADLINE);
    if (weak.length > 0) {
      found.push(`Il diff indebolisce i controlli:\n${fence(weak.map(formatFinding).join('\n'), config.output)}\nTogli il marcatore e correggi il codice o il test. Se non l'hai aggiunto tu: ${NOT_YOURS.toLowerCase()}`);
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
  found ??= problems(config, skipCheck);
} catch (error) {
  // Only a code: an unexpected message may carry an absolute path or a value from the environment.
  found = [`Errore interno nel check allo Stop (${error instanceof SyntaxError ? 'JSON' : error.code ?? error.name}): il check è da considerare ROSSO. Chiedi all'umano di lanciare /agent-harness:verify.`];
}

const file = counterFile(String(hook.session_id ?? ''));
if (found.length === 0) {
  if (file) fs.rmSync(file, { force: true });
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
say(`agent-harness: non puoi chiudere il turno (tentativo ${attempts} di ${max}).\n\n${found.join('\n\n')}`);
process.exit(2);
