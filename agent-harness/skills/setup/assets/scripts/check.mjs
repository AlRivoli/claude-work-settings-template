#!/usr/bin/env node
// The single check of this repo (agent-harness S3): every step, in a fixed order; exit 0 only when all are green.
// Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
// summary: the hooks send back to the agent only the failed steps.
// The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected:
// only a human changes it. No network, no secrets, no shell.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, runProgram } from '../.claude/hooks/lib.mjs';

const STEPS = /* @steps */ [];
const TIMEOUT_MS = 10 * 60_000;

const allowed = new Set(STEPS.map((step) => step.argv[0]));

// `<python> -m <module>` puts the repo root first on sys.path: a repo file named like the module, or like anything it
// imports (argparse, pluggy), would run in its place. The harness probe answers once per interpreter, isolated (-I) so
// the question itself cannot be shadowed: exit 0 none, exit 3 one line per shadowing file, anything else no answer.
const PROBE = path.join(ROOT, '.claude', 'hooks', 'py-shadow.py');
const probed = new Map();

/** Why the `-m` steps of this interpreter must not run, or null. */
function shadowed(python) {
  if (!probed.has(python)) {
    const modules = STEPS.filter((s) => s.argv[0] === python && s.argv[1] === '-m').map((s) => s.argv[2]);
    let reason = 'manca .claude/hooks/py-shadow.py: /agent-harness:setup 3';
    if (fs.statSync(PROBE, { throwIfNoEntry: false })?.isFile()) {
      const r = runProgram([python, '-I', PROBE, ROOT, ...modules], { root: ROOT, allowed, timeoutMs: 120_000 });
      if (r.status === 0) reason = null;
      else if (r.status === 3) reason = r.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('; ');
      else reason = `controllo dei moduli ombreggiati non riuscito (${r.status === null ? 'non parte' : `exit ${r.status}`})`;
    }
    probed.set(python, reason);
  }
  return probed.get(python);
}

const failed = [];
for (const step of STEPS) {
  const shadow = step.argv[1] === '-m' ? shadowed(step.argv[0]) : null;
  const r = shadow ? null : runProgram(step.argv, { root: ROOT, allowed, timeoutMs: TIMEOUT_MS });
  if (r?.status === 0) continue;
  failed.push(step.name);
  console.log(`::check:: ${step.name} ROSSO (${shadow ?? (r.status === null ? 'non parte' : `exit ${r.status}`)})`);
  if (r?.output.trim()) console.log(r.output.trimEnd());
}
if (STEPS.length === 0) console.log('::check:: ROSSO · nessun passo configurato');
else console.log(failed.length === 0 ? `::check:: VERDE · ${STEPS.length} passi` : `::check:: ROSSO · ${failed.join(', ')}`);
process.exitCode = STEPS.length > 0 && failed.length === 0 ? 0 : 1;
