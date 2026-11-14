#!/usr/bin/env node
// The single check of this repo (agent-harness S3): every step, in a fixed order; exit 0 only when all are green.
// Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
// summary: the hooks send back to the agent only the failed steps.
// The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected:
// only a human changes it. No network, no secrets, no shell.
import { ROOT, runProgram } from '../.claude/hooks/lib.mjs';

const STEPS = /* @steps */ [];
const TIMEOUT_MS = 10 * 60_000;

const allowed = new Set(STEPS.map((step) => step.argv[0]));
const failed = [];
for (const step of STEPS) {
  const r = runProgram(step.argv, { root: ROOT, allowed, timeoutMs: TIMEOUT_MS });
  if (r.status === 0) continue;
  failed.push(step.name);
  console.log(`::check:: ${step.name} ROSSO (${r.status === null ? 'non parte' : `exit ${r.status}`})`);
  if (r.output.trim()) console.log(r.output.trimEnd());
}
if (STEPS.length === 0) console.log('::check:: ROSSO · nessun passo configurato');
else console.log(failed.length === 0 ? `::check:: VERDE · ${STEPS.length} passi` : `::check:: ROSSO · ${failed.join(', ')}`);
process.exitCode = STEPS.length > 0 && failed.length === 0 ? 0 : 1;
