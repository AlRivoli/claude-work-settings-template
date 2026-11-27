#!/usr/bin/env node
// The single check of this repo (agent-harness S3): every step, in a fixed order; exit 0 only when all are green.
// Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
// summary: the hooks send back to the agent only the failed steps.
// A Python test step is green only with proof that tests ran: pytest's JUnit report, unittest's "Ran N tests" and
// "OK", with at least check.minTests tests (harness.json, default 1). Exit 0 alone is not proof: test code can end
// the run with success before a test runs.
// The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected:
// only a human changes it. It holds no secret and opens no connection itself, but every step runs the repo's code
// (tests, configs, scripts) with the rights and the environment of whoever starts it: what that code reaches, the
// network included, is not limited here. The check starts no shell itself, but a `<manager> run <script>` step does:
// the package manager hands the repo's script to a shell, and a manager started through corepack may download itself
// first. package.json is not protected, so such a step records the script text, with the pre and post scripts around
// it, and is red without running when package.json differs. Where the manager needs a shell (on Windows its shims are
// .cmd files), a script made of one plain command runs as `node node_modules/<pkg>/<bin file> <args>`, and records
// its script ("script") the same way. "Without a shell" holds for the step only: a tool that starts other commands
// can start a shell or the manager, which reads .npmrc, so that file stays protected.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_MANAGERS, ROOT, loadConfig, runProgram, scriptsAround } from '../.claude/hooks/lib.mjs';

const STEPS = /* @steps */ [];
const TIMEOUT_MS = 10 * 60_000;
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

const allowed = new Set(STEPS.map((step) => step.argv[0]));

// A `node --test` parent hands NODE_TEST_CONTEXT to its children: under it a nested `node --test` runs nothing and
// exits 0. The steps inherit this environment, so it goes.
delete process.env.NODE_TEST_CONTEXT;
// NODE_OPTIONS reaches every node a step starts: a preload (-r, --require, --import, a loader), an env file or the test
// runner's own options can make a red step exit 0. It is not dropped as a whole, as it has honest uses (memory,
// certificates, a proxy): with one of these, every step but the Python ones, which node does not run, is red unstarted.
// Node drops double quotes and reads _ as - in option names: the same here, so "--require" and --test_only count.
// A defence in depth, not a boundary: a preload in NODE_OPTIONS also runs in this process, before this line.
const steering = String(process.env.NODE_OPTIONS ?? '').replace(/"/g, '').replace(/_/g, '-')
  .match(/(?:^|\s)(-r|--require|--import|--(?:experimental-)?loader|--env-file(?:-if-exists)?|--(?:experimental-)?test(?:-[\w-]+)?)(?=[\s=]|$)/)?.[1];
const minimum = (() => {
  try {
    return loadConfig(ROOT).check.minTests;
  } catch {
    return 1; // the Stop reports a broken configuration on its own
  }
})();

// `<python> -m <module>` puts the repo root first on sys.path: a repo file named like the module, or like anything it
// imports (argparse, pluggy), would run in its place. The harness probe answers before every step, because an earlier
// step can write such a file, isolated (-I -S) so the question itself cannot be shadowed: exit 0 none, exit 3 one line
// per shadowing file, anything else no answer.
const PROBE = path.join(ROOT, '.claude', 'hooks', 'py-shadow.py');

/** Why this `-m` step must not run, or null. */
function shadowed([python, , module]) {
  if (!fs.statSync(PROBE, { throwIfNoEntry: false })?.isFile()) return 'manca .claude/hooks/py-shadow.py: /agent-harness:setup 3';
  const r = runProgram([python, '-I', '-S', PROBE, ROOT, module], { root: ROOT, allowed, timeoutMs: 120_000 });
  if (r.status === 0) return null;
  if (r.status === 3) return r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('; ');
  return `controllo dei moduli ombreggiati non riuscito (${r.status === null ? 'non parte' : `exit ${r.status}`})`;
}

/**
 * Why a step that runs a package.json script (`<manager> run <script>`, or one with "script") must not run, or null:
 * package.json is unreadable, or the script or a pre or post script around it is not the text setup recorded in the
 * step (a step without a record has none).
 */
function scriptChanged(step) {
  const name = typeof step.script === 'string' ? step.script : PACKAGE_MANAGERS.includes(step.argv[0]) && step.argv[1] === 'run' ? String(step.argv[2]) : null;
  if (name === null) return null;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return 'package.json non si legge';
  }
  const now = scriptsAround(pkg?.scripts, name);
  if (!now) return 'package.json non ha un oggetto "scripts"';
  const recorded = step.scripts !== null && typeof step.scripts === 'object' ? step.scripts : {};
  const changed = Object.keys(now).filter((key) => now[key] !== (Object.hasOwn(recorded, key) ? recorded[key] : null));
  if (changed.length === 0) return null;
  return `script di package.json diversi da quelli registrati nel check: ${changed.map((key) => JSON.stringify(key)).join(', ')}. Lo rivede una persona; se va bene, committa package.json e rilancia /agent-harness:setup 3`;
}

/** Why a green Python test step proves nothing, or null. */
function missingEvidence(module, output, junit) {
  let ran;
  let failed;
  if (module === 'pytest') {
    const size = fs.statSync(junit, { throwIfNoEntry: false })?.size;
    if (size === undefined) return 'report JUnit di pytest mancante';
    if (size > MAX_REPORT_BYTES) return 'report JUnit di pytest troppo grande';
    const suites = [...fs.readFileSync(junit, 'utf8').matchAll(/<testsuite\b[^>]*>/g)]
      .map(([tag]) => Object.fromEntries([...tag.matchAll(/(\w+)="(\d+)"/g)].map(([, key, n]) => [key, Number(n)])));
    const total = (key) => suites.reduce((sum, s) => sum + (s[key] ?? 0), 0);
    ran = total('tests') - total('skipped');
    failed = total('failures') + total('errors');
  } else if (module === 'unittest') {
    const totals = [...output.matchAll(/^Ran (\d+) tests? in /gm)];
    const status = [...output.matchAll(/^(OK|FAILED)\b(?: \(([^)]*)\))?\s*$/gm)].at(-1);
    if (totals.length === 0 || status?.[1] !== 'OK') return 'manca «Ran N tests» con «OK» di unittest';
    ran = Number(totals.at(-1)[1]) - Number(status[2]?.match(/\bskipped=(\d+)/)?.[1] ?? 0);
    failed = 0;
  } else return null;
  if (failed > 0) return `${failed} test falliti o in errore nel report`;
  if (ran < minimum) return `${ran} test eseguiti (minimo ${minimum})`;
  return null;
}

const failed = [];
for (const step of STEPS) {
  const viaModule = step.argv[1] === '-m';
  // Decided before the step starts: a changed script never runs.
  const blocked = viaModule ? shadowed(step.argv)
    : steering ? `NODE_OPTIONS contiene ${steering}, che cambia cosa esegue node o come riporta i test: toglila dall'ambiente e rilancia il check`
      : scriptChanged(step);
  let why = blocked;
  let output = '';
  if (!blocked) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-harness-check-'));
    try {
      const junit = path.join(scratch, 'junit.xml');
      const pytest = viaModule && step.argv[2] === 'pytest';
      const r = runProgram([...step.argv, ...(pytest ? [`--junitxml=${junit}`] : [])], { root: ROOT, allowed, timeoutMs: TIMEOUT_MS });
      output = r.output;
      if (r.status !== 0) why = r.status === null ? 'non parte' : `exit ${r.status}`;
      else if (viaModule) {
        const proof = missingEvidence(step.argv[2], r.output, junit);
        why = proof && `nessuna prova che i test siano girati: ${proof}`;
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (!why) continue;
  failed.push(step.name);
  console.log(`::check:: ${step.name} ROSSO (${why})`);
  if (output.trim()) console.log(output.trimEnd());
}
if (STEPS.length === 0) console.log('::check:: ROSSO · nessun passo configurato');
else console.log(failed.length === 0 ? `::check:: VERDE · ${STEPS.length} passi` : `::check:: ROSSO · ${failed.join(', ')}`);
process.exitCode = STEPS.length > 0 && failed.length === 0 ? 0 : 1;
