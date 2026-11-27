#!/usr/bin/env node
// agent-harness PostToolUse hook (S5): after each write, fix and check only the touched file, only with the
// checks for its extension. Silent when green; when red, exit 2 and the failing output, cut and fenced.
// A tool that is not installed is skipped here (verify reports it): this hook never blocks on a missing tool.
import path from 'node:path';
import { ConfigError, ROOT, WRITE_TOOLS, allowedPrograms, fence, hookDeadline, inGitFolder, isEnvSecret, loadConfig, readHookInput, resolveTarget, runProgram, sanitize, sessionCwd, timeLeft, withFile } from './lib.mjs';

const DEADLINE = hookDeadline('fileCheck');
const TOOL_CAP_MS = 60_000;

try {
  const hook = readHookInput();
  const field = WRITE_TOOLS[hook.tool_name];
  const raw = field ? hook.tool_input?.[field] : undefined;
  if (typeof raw !== 'string') process.exit(0);
  const target = resolveTarget(raw, ROOT, sessionCwd(hook) ?? ROOT);
  // Outside the repo, under .git, a secret file or a path the guard would have denied: nothing to check.
  if (target.problem || !target.exists || !target.realRel || target.basenames.some(isEnvSecret)) process.exit(0);
  if (inGitFolder(target.forms)) process.exit(0);

  let config;
  try {
    config = loadConfig(ROOT);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    process.stderr.write(`agent-harness: ${error.message}\nIl check sul file non gira. Chiedi all'umano di correggere .claude/harness.json.\n`);
    process.exit(2);
  }
  const extension = path.extname(target.realRel).toLowerCase();
  const checks = config.fileChecks.filter((c) => c.extensions.includes(extension));
  if (checks.length === 0) process.exit(0);

  const allowed = allowedPrograms(config);
  const failures = [];
  for (const c of checks) {
    if (c.fix) {
      const r = runProgram(withFile(c.fix, target.realRel), { root: ROOT, allowed, timeoutMs: timeLeft(DEADLINE, TOOL_CAP_MS) });
      if (r.missing) continue;
    }
    if (c.check) {
      const r = runProgram(withFile(c.check, target.realRel), { root: ROOT, allowed, timeoutMs: timeLeft(DEADLINE, TOOL_CAP_MS) });
      if (r.missing) continue;
      if (r.status !== 0) failures.push(`[${c.name}]\n${r.output}`);
    }
  }
  if (failures.length > 0) {
    const names = failures.map((f) => f.slice(1, f.indexOf(']'))).join(', ');
    process.stderr.write(`agent-harness: check sul file ${sanitize(target.realRel)} ROSSO (${names}). Sistema in questo file gli errori qui sotto prima di toccare altro.\n${fence(failures.join('\n'), config.output)}\n`);
    process.exit(2);
  }
} catch (error) {
  process.stderr.write(`agent-harness: errore interno nel check sul file (${error instanceof SyntaxError ? 'JSON' : error.code ?? error.name}).\n`);
  process.exit(2);
}
