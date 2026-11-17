// agent-harness pre-commit (S8): on the staged files, a secret scan and the per-file checks of harness.json.
// Started by .githooks/pre-commit once a human has run `git config core.hooksPath .githooks`.
// Refuses the commit (exit 1) and says what to do; never prints the value of a secret it found.
// Time O(staged lines + per-file checks); the checks run without fix, so the staged content is not changed.
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, ROOT, allowedPrograms, canonical, fence, gitScanConfig, isEnvSecret, loadConfig, readDiff, runProgram, sanitize, withFile } from './lib.mjs';

// Shapes of real credentials. Built to be specific: a false positive here teaches people to use --no-verify.
export const SECRET_PATTERNS = [
  ['chiave privata', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['chiave AWS', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['token GitHub', /\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{60,}/],
  ['token GitLab', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['token Slack', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['chiave Stripe', /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ['chiave Google', /\bAIza[0-9A-Za-z_-]{35}/],
  ['chiave di un fornitore di modelli', /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{20,}/],
  ['segreto scritto nel codice', /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i],
];
const KEY_FILE = /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx|jks|keystore))$/;
const CHECK_TIMEOUT_MS = 30_000;

const git = (args) => runProgram(['git', ...gitScanConfig(ROOT), ...args], { root: ROOT, allowed: new Set(['git']), timeoutMs: 60_000 });

/** "file:line: kind" for every added line of a staged diff that looks like a credential. */
export function secretsInDiff(diff) {
  const found = [];
  let file = null;
  let line = 0;
  let header = false;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) header = true;
    else if (header && raw.startsWith('+++ ')) file = raw.slice(4).replace(/^b\//, '');
    else if (raw.startsWith('@@ ')) {
      header = false;
      line = Number(raw.match(/\+(\d+)/)?.[1] ?? 0);
    } else if (!header && raw.startsWith('+')) {
      const kind = SECRET_PATTERNS.find(([, re]) => re.test(raw.slice(1)))?.[0];
      if (kind) found.push(`${file}:${line}: ${kind}`);
      line += 1;
    } else if (!header && raw.startsWith(' ')) line += 1;
  }
  return found;
}

function main() {
  const listed = git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']);
  if (listed.status !== 0) return ['git non risponde: commit rifiutato per prudenza.'];
  const staged = listed.output.split('\0').filter(Boolean);
  const problems = [];
  for (const rel of staged) {
    if (isEnvSecret(canonical(path.basename(rel)))) problems.push(`${rel}: file .env con segreti in stage. Toglilo (git restore --staged) e mettilo in .gitignore; documenta le variabili in .env.example.`);
    else if (KEY_FILE.test(canonical(rel))) problems.push(`${rel}: sembra una chiave privata. Toglila dallo stage e tienila fuori dal repo.`);
  }
  let diff;
  try {
    diff = readDiff(ROOT, ['--cached', '--diff-filter=ACMR']);
  } catch {
    return ['git diff non risponde: commit rifiutato per prudenza.'];
  }
  for (const rel of diff.tooLarge) problems.push(`${rel}: troppo grande per la scansione dei segreti, nessuno ha controllato cosa contiene. Toglilo dallo stage; se deve entrare nel repo, chiedi a una persona di guardarlo e di committarlo lei.`);
  for (const hit of secretsInDiff(diff.text)) problems.push(`${hit}. Toglilo dal codice, leggilo da una variabile d'ambiente e, se era vero, ruotalo.`);

  let config;
  try {
    config = loadConfig(ROOT);
  } catch (error) {
    if (error instanceof ConfigError) return [...problems, `${error.message}\nChiedi all'umano di correggerlo.`];
    throw error;
  }
  const allowed = allowedPrograms(config);
  for (const rel of staged) {
    if (!fs.statSync(path.join(ROOT, rel), { throwIfNoEntry: false })?.isFile()) continue;
    const extension = path.extname(rel).toLowerCase();
    for (const c of config.fileChecks) {
      if (!c.check || !c.extensions.includes(extension)) continue;
      const r = runProgram(withFile(c.check, rel), { root: ROOT, allowed, timeoutMs: CHECK_TIMEOUT_MS });
      if (r.missing) continue; // verify reports a missing tool; the commit is not the place to block on it
      if (r.status !== 0) problems.push(`${rel}: check "${c.name}" ROSSO\n${fence(r.output, config.output)}`);
    }
  }
  return problems;
}

try {
  const problems = main();
  if (problems.length > 0) {
    process.stderr.write(`agent-harness pre-commit: commit rifiutato.\n- ${problems.map(sanitize).join('\n- ')}\n`);
    process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`agent-harness pre-commit: errore interno (${error.code ?? error.name}): commit rifiutato per prudenza.\n`);
  process.exitCode = 1;
}
