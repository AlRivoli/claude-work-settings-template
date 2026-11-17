#!/usr/bin/env node
// The single check of this repo (agent-harness S3): every step, in a fixed order; exit 0 only when all are green.
// Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
// summary: the hooks send back to the agent only the failed steps.
// The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected:
// only a human changes it. No network, no secrets, no shell.
import { ROOT, runProgram } from '../.claude/hooks/lib.mjs';

const STEPS = /* @steps */ [];
const TIMEOUT_MS = 10 * 60_000;

// `<python> -m <module>` puts the repo root first on sys.path: a repo file named like the module would run in place
// of the tool. The same interpreter says where the module comes from, isolated (-I) so the question itself cannot be
// shadowed. Exit 1 and the path when a repo file wins; a venv inside the repo holds installed tools and is allowed.
const SHADOW_PROBE = `import importlib.machinery, os, sys
root, name = sys.argv[1], sys.argv[2].split(".")[0]
real = lambda p: os.path.normcase(os.path.realpath(p))
def inside(path, folder):
    try:
        return os.path.commonpath([path, folder]) == folder
    except ValueError:
        return False
spec = importlib.machinery.PathFinder.find_spec(name, [root, *sys.path])
places = ([spec.origin] if spec and spec.origin else []) + list(spec and spec.submodule_search_locations or [])
top = real(root)
venvs = [p for p in {real(p) for p in (sys.prefix, sys.base_prefix, sys.exec_prefix)} if p != top and inside(p, top)]
for place in places:
    if inside(real(place), top) and not any(inside(real(place), v) for v in venvs):
        print(os.path.relpath(place, root))
        sys.exit(1)
`;

const allowed = new Set(STEPS.map((step) => step.argv[0]));

/** Why a `-m` step must not run, or null when its module is the installed one. */
function shadowed([python, , module]) {
  const r = runProgram([python, '-I', '-c', SHADOW_PROBE, ROOT, module], { root: ROOT, allowed, timeoutMs: 60_000 });
  if (r.status === 0) return null;
  if (r.status === 1) return `modulo ${module} ombreggiato da un file del repo: ${r.output.trim()}`;
  return `non posso controllare da dove viene il modulo ${module}: ${r.status === null ? 'non parte' : `exit ${r.status}`}`;
}

const failed = [];
for (const step of STEPS) {
  const shadow = step.argv[1] === '-m' ? shadowed(step.argv) : null;
  const r = shadow ? null : runProgram(step.argv, { root: ROOT, allowed, timeoutMs: TIMEOUT_MS });
  if (r?.status === 0) continue;
  failed.push(step.name);
  console.log(`::check:: ${step.name} ROSSO (${shadow ?? (r.status === null ? 'non parte' : `exit ${r.status}`)})`);
  if (r?.output.trim()) console.log(r.output.trimEnd());
}
if (STEPS.length === 0) console.log('::check:: ROSSO · nessun passo configurato');
else console.log(failed.length === 0 ? `::check:: VERDE · ${STEPS.length} passi` : `::check:: ROSSO · ${failed.join(', ')}`);
process.exitCode = STEPS.length > 0 && failed.length === 0 ? 0 : 1;
