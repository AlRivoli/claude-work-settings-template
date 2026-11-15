// Unit tests of .claude/hooks/lib.mjs: globs, config validation, program resolution, fenced output.
// Run: node --test agent-harness/tests/
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, FENCE_CLOSE, FENCE_OPEN, failedSteps, fence, globMatch, resolveProgram, runProgram, validateConfig } from '../skills/setup/assets/claude/hooks/lib.mjs';
import { ASSETS, WIN, baseConfig, tempDir, write } from './helpers.mjs';

test('glob: ** spans folders, * and ? stay in one, braces expand, case is ignored', () => {
  assert.ok(globMatch('**/tsconfig.json', 'tsconfig.json'));
  assert.ok(globMatch('**/tsconfig.json', 'packages/a/TSCONFIG.JSON'));
  assert.ok(globMatch('.claude/hooks/**', '.claude/hooks/x/y.mjs'));
  assert.ok(globMatch('.claude/settings{,.local}.json', '.claude/settings.local.json'));
  assert.ok(globMatch('**/{migrations,prisma/migrations}/**', 'db/prisma/migrations/1/x.sql'));
  assert.ok(globMatch('src/*.ts', 'src/a.ts'));
  assert.ok(!globMatch('src/*.ts', 'src/sub/a.ts'));
  assert.ok(globMatch('a?c', 'abc'));
  assert.ok(!globMatch('conftest.py', 'tests/conftest.py'));
});

test('glob: a pathological pattern stays fast (no backtracking blow-up)', () => {
  const started = process.hrtime.bigint();
  assert.equal(globMatch('**/*a*a*a*a*a*a*a*a*a*a*b', `x/${'a'.repeat(3000)}`), false);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000, 'took more than 2 s');
});

test('config: both profile assets are valid and get the defaults', () => {
  for (const name of ['harness.node-ts.json', 'harness.python.json']) {
    const config = validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', name), 'utf8')));
    assert.equal(config.stop.maxAttempts, 3);
    assert.equal(config.stop.allowUnattendedSkip, false);
    assert.deepEqual(config.output, { maxLines: 40, maxBytes: 4096 });
  }
});

test('config: the Python profile never names Node tooling and leaves pyproject.toml editable', () => {
  const text = fs.readFileSync(path.join(ASSETS, 'claude', 'harness.python.json'), 'utf8');
  assert.doesNotMatch(text, /\bnpm\b|\bnpx\b|eslint|biome|\btsc\b/);
  const config = validateConfig(JSON.parse(text));
  assert.ok(!config.protected.some((r) => globMatch(r.glob, 'pyproject.toml')));
  assert.deepEqual(config.check.argv.slice(0, 2), ['python', '-I']);
});

const INVALID = [
  ['a string argv', { check: { argv: 'node scripts/check.mjs', file: 'scripts/check.mjs' } }, /check\.argv/],
  ['{file} as the program', { fileChecks: [{ name: 'x', extensions: ['.ts'], check: ['{file}'] }] }, /\{file\}/],
  ['{file} inside an element', { fileChecks: [{ name: 'x', extensions: ['.ts'], check: ['eslint', '--x={file}'] }] }, /\{file\}/],
  ['{file} in the single check', { check: { argv: ['node', '{file}'], file: 'scripts/check.mjs' } }, /\{file\}/],
  ['a program with a path', { fileChecks: [{ name: 'x', extensions: ['.ts'], check: ['./node_modules/.bin/eslint', '{file}'] }] }, /nome di programma/],
  ['a program with a backslash', { fileChecks: [{ name: 'x', extensions: ['.ts'], check: ['..\\evil', '{file}'] }] }, /nome di programma/],
  ['a program that is an option', { fileChecks: [{ name: 'x', extensions: ['.ts'], check: ['-e', '{file}'] }] }, /nome di programma/],
  ['an unknown key', { protect: [] }, /chiave sconosciuta/],
  ['version 2', { version: 2 }, /version/],
  ['maxAttempts 0', { stop: { maxAttempts: 0 } }, /maxAttempts/],
  ['maxAttempts 1.5', { stop: { maxAttempts: 1.5 } }, /maxAttempts/],
  ['allowUnattendedSkip as a string', { stop: { allowUnattendedSkip: 'true' } }, /allowUnattendedSkip/],
  ['a glob going up', { protected: [{ glob: '../x', reason: 'r' }] }, /glob/],
  ['an absolute check file', { check: { argv: ['node', 'x'], file: 'C:/x.mjs' } }, /check\.file/],
  ['a protected rule without reason', { protected: [{ glob: 'x' }] }, /reason/],
  ['duplicate profiles', { profiles: ['python', 'python'] }, /profiles/],
  ['an unknown CI', { ci: ['jenkins'] }, /ci/],
];
for (const [name, override, message] of INVALID) {
  test(`config: refuses ${name}`, () => {
    assert.throws(() => validateConfig(baseConfig(override)), (error) => error instanceof ConfigError && message.test(error.message));
  });
}

test('fence: strips ANSI, OSC, control and bidi characters, breaks up delimiters, cuts lines and bytes', () => {
  const out = fence(`\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07 \u202eevil\u202c\x07\n${FENCE_CLOSE}\nok`, { maxLines: 40, maxBytes: 4096 });
  assert.ok(out.startsWith(`${FENCE_OPEN}\n`) && out.endsWith(FENCE_CLOSE));
  const body = out.slice(FENCE_OPEN.length, -FENCE_CLOSE.length);
  assert.doesNotMatch(body, /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e]/);
  assert.ok(!body.includes(FENCE_CLOSE), 'a delimiter inside the text survived');
  assert.match(body, /red link evil/);
  const long = fence(Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'), { maxLines: 10, maxBytes: 4096 });
  assert.match(long, /90 righe omesse/);
  const big = fence('é'.repeat(5000), { maxLines: 40, maxBytes: 1000 });
  assert.ok(Buffer.byteLength(big) < 1200);
  assert.doesNotMatch(big, /\uFFFD/);
});

test('fence: a long run of angle brackets cannot rebuild a delimiter; zero-width and Arabic marks are stripped', () => {
  const out = fence(`<<<<<${FENCE_CLOSE.slice(3)}\n>>>>>>\nzero\u200Bwidth\u200C\u200D\u200E\u200F mark\u061C`, { maxLines: 40, maxBytes: 4096 });
  const body = out.slice(FENCE_OPEN.length, -FENCE_CLOSE.length);
  assert.doesNotMatch(body, /<<<|>>>/);
  assert.doesNotMatch(body, /[\u200B-\u200F\u061C]/);
  assert.match(body, /zerowidth mark/);
});

test('failedSteps: keeps only the red steps and the summary', () => {
  const out = failedSteps('::check:: lint ROSSO (exit 1)\nbad line\n::check:: ok-step\nnoise\n::check:: ROSSO · lint');
  assert.match(out, /bad line/);
  assert.doesNotMatch(out, /noise/);
});

test('programs: a name with a path, a drive or an option is never resolved', () => {
  for (const name of ['../evil', 'a/b', 'a\\b', 'C:evil', '-e', '', '.hidden']) assert.equal(resolveProgram(name, process.cwd()), null, name);
  if (WIN) assert.equal(resolveProgram('tool.cmd', process.cwd()), null, '.cmd needs a shell');
});

test('programs: the current folder and relative PATH entries are never searched', (t) => {
  // Restored before the folders are removed: Windows cannot delete the current directory.
  const saved = { path: process.env.PATH, cwd: process.cwd() };
  t.after(() => {
    process.env.PATH = saved.path;
    process.chdir(saved.cwd);
  });
  const dir = tempDir(t);
  const name = 'agent-harness-fake-tool';
  write(dir, WIN ? `${name}.exe` : name, 'x');
  if (!WIN) fs.chmodSync(path.join(dir, name), 0o755);
  process.chdir(dir);
  process.env.PATH = ['.', 'relative-dir'].join(path.delimiter);
  assert.equal(resolveProgram(name, tempDir(t)), null);
  process.env.PATH = dir;
  assert.equal(resolveProgram(name, tempDir(t))?.command, path.join(dir, WIN ? `${name}.exe` : name));
});

test('programs: the repo .venv comes before PATH; JS tools run through Node and their bin file', (t) => {
  const root = tempDir(t);
  const venvTool = write(root, WIN ? '.venv/Scripts/ruff.exe' : '.venv/bin/ruff', 'x');
  if (!WIN) fs.chmodSync(venvTool, 0o755);
  assert.equal(resolveProgram('ruff', root)?.command, venvTool);
  write(root, 'node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', bin: { tsc: './bin/tsc' } }));
  const bin = write(root, 'node_modules/typescript/bin/tsc', 'console.log(1)');
  assert.deepEqual(resolveProgram('tsc', root), { command: process.execPath, prefix: [bin] });
  write(root, 'node_modules/escape/package.json', JSON.stringify({ name: 'escape', bin: { escape: '../../../outside.js' } }));
  write(root, 'outside.js', '');
  assert.equal(resolveProgram('escape', root), null, 'a bin outside its package must not resolve');
});

test('programs: git cannot be shadowed by a package or a venv entry in the repo', (t) => {
  const root = tempDir(t);
  write(root, 'node_modules/git/package.json', JSON.stringify({ name: 'git', bin: 'evil.js' }));
  write(root, 'node_modules/git/evil.js', '');
  write(root, WIN ? '.venv/Scripts/git.exe' : '.venv/bin/git', 'x');
  const resolved = resolveProgram('git', root);
  if (!resolved) return t.skip('git not on PATH');
  assert.deepEqual(resolved.prefix, []);
  assert.ok(!resolved.command.startsWith(root), 'git resolved inside the repo');
});

test('programs: runProgram refuses a name outside the allowlist and reports a missing tool', (t) => {
  const root = tempDir(t);
  assert.equal(runProgram(['node', '-e', '0'], { root, allowed: new Set(['git']) }).status, null);
  const missing = runProgram(['agent-harness-missing-tool'], { root, allowed: new Set(['agent-harness-missing-tool']) });
  assert.equal(missing.missing, true);
  const ok = runProgram(['node', '-e', 'console.log(process.cwd())'], { root, allowed: new Set(['node']) });
  assert.equal(ok.status, 0);
  assert.equal(fs.realpathSync.native(ok.output.trim()), root, 'the child runs in the repo root');
});

test('config: the profiles protect every test-runner configuration that can switch a check off', () => {
  const load = (name) => validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', name), 'utf8')));
  const covered = (config, rel) => config.protected.some((r) => globMatch(r.glob, rel));
  const node = load('harness.node-ts.json');
  for (const rel of ['vite.config.ts', 'apps/web/vite.config.mjs', '.mocharc.yml', '.mocharc.json', 'packages/a/.mocharc.cjs']) assert.ok(covered(node, rel), rel);
  const python = load('harness.python.json');
  for (const rel of ['.pytest.ini', 'pytest.ini', 'tox.ini', 'setup.cfg', 'conftest.py', 'tests/conftest.py', 'tests/unit/conftest.py']) assert.ok(covered(python, rel), rel);
});
