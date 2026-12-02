// Unit tests of .claude/hooks/lib.mjs: globs, config validation, program resolution, fenced output.
// Run: node --test "agent-harness/tests/*.test.mjs"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ConfigError, FENCE_CLOSE, FENCE_OPEN, HOOK_TIMEOUT_S, committedInHead, failedSteps, fence, globMatch, hookDeadline, protectionReason, resolveProgram, resolveTarget, runProgram, sanitize, stopCounterDir, validateConfig,
} from '../skills/setup/assets/claude/hooks/lib.mjs';
import { SETTINGS_FRAGMENTS } from '../skills/setup/scripts/apply-layer.mjs';
import { ASSETS, WIN, baseConfig, git, makeRepo, tempDir, write } from './helpers.mjs';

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
  // Security review H2: check.file is written, staged with the layer and used as a protection glob.
  ...['.env', 'scripts/.env.mjs', 'server.key', 'id_rsa', 'scripts/check.txt', 'credentials.json', '.npmrc', 'scripts/*.mjs', 'scripts/check{,x}.mjs', 'scripts/[c]heck.mjs', 'scripts/!check.mjs']
    .map((file) => [`the check file ${file}`, { check: { argv: ['node', 'scripts/check.mjs'], file } }, /check\.file/]),
  ['a protected rule without reason', { protected: [{ glob: 'x' }] }, /reason/],
  ['duplicate profiles', { profiles: ['python', 'python'] }, /profiles/],
  ['an unknown CI', { ci: ['jenkins'] }, /ci/],
  ['minTests 0', { check: { argv: ['node', 'scripts/check.mjs'], file: 'scripts/check.mjs', minTests: 0 } }, /minTests/],
  ['minTests as a string', { check: { argv: ['node', 'scripts/check.mjs'], file: 'scripts/check.mjs', minTests: '5' } }, /minTests/],
];
for (const [name, override, message] of INVALID) {
  test(`config: refuses ${name}`, () => {
    assert.throws(() => validateConfig(baseConfig(override)), (error) => error instanceof ConfigError && message.test(error.message));
  });
}

test('config: a check file is a script the plugin can run, in any folder', () => {
  for (const file of ['scripts/check.mjs', 'scripts/check.py', 'check.cjs', 'tools/ci/check.js', 'scripts/check.sh', 'Scripts/Check.MJS']) {
    assert.equal(validateConfig(baseConfig({ check: { argv: ['node', file], file } })).check.file, file);
  }
});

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

test('sanitize: every invisible format character is stripped: tags, joiners, BOM, soft hyphen, variation selectors', () => {
  const hidden = ['E0041', 'E0069', 'E007F', '2060', 'FEFF', '00AD', 'FE0F', 'E0100', '2028', '2029', '200B', '202E'].map((h) => String.fromCodePoint(parseInt(h, 16)));
  const out = sanitize(`a${hidden.join('')}b`);
  assert.equal(out, 'ab');
  assert.equal(sanitize('\u{E0001}x\u{E0020}y'), 'xy');
});

// v0.2.1 writes the C0 and C1 range as \p{Cc} minus tab and newline (ESLint's no-control-regex): the same set.
test('sanitize: every C0 and C1 control goes, tab and newline stay', () => {
  const controls = Array.from({ length: 0xa0 }, (_, cp) => cp).filter((cp) => cp < 0x20 || cp >= 0x7f).filter((cp) => cp !== 0x1b && cp !== 0x0d); // ESC opens an ANSI sequence, CR becomes a newline
  const out = sanitize(`a${controls.map((cp) => String.fromCodePoint(cp)).join('')}b`);
  assert.equal(out, `a${String.fromCodePoint(9, 10)}b`);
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

// --------------------------------------------------------------------------------------------- timeouts (fail closed)

test('timeouts: the settings use the hook timeouts of lib.mjs, and every hook stops its own work before them', () => {
  const registered = Object.values(SETTINGS_FRAGMENTS).flatMap((f) => Object.values(f.hooks).flat()).flatMap((e) => e.hooks);
  const of = (script) => registered.filter((h) => h.command.endsWith(`/${script}"`)).map((h) => h.timeout);
  assert.deepEqual([...new Set(of('guard.mjs'))], [HOOK_TIMEOUT_S.guard]);
  assert.deepEqual(of('file-check.mjs'), [HOOK_TIMEOUT_S.fileCheck]);
  assert.deepEqual(of('stop-check.mjs'), [HOOK_TIMEOUT_S.stop]);
  for (const hook of Object.keys(HOOK_TIMEOUT_S)) {
    const margin = Date.now() + HOOK_TIMEOUT_S[hook] * 1000 - hookDeadline(hook);
    assert.ok(margin >= 2_000 && margin < HOOK_TIMEOUT_S[hook] * 1000 / 2, `${hook}: ${margin} ms of margin`);
  }
});

test('timeouts: a program with no time left is not started and reads as timed out', (t) => {
  const root = tempDir(t);
  for (const ms of [0, -5]) {
    const r = runProgram(['node', '-e', 'require("fs").writeFileSync("ran", "")'], { root, allowed: new Set(['node']), timeoutMs: ms });
    assert.equal(r.status, null);
    assert.equal(r.timedOut, true);
  }
  assert.ok(!fs.existsSync(path.join(root, 'ran')), 'a timeout of 0 must not mean "no timeout"');
});

test('timeouts: the HEAD lookup of one path is case-insensitive and denies when it runs out of time', (t) => {
  const repo = makeRepo(t, { files: { 'DB/Migrations/0001_Init.sql': 'create table a();\n' } });
  const config = validateConfig(baseConfig());
  assert.equal(committedInHead('db/migrations/0001_init.sql', repo, Date.now() + 5_000), true);
  assert.equal(committedInHead('db/migrations/0002_next.sql', repo, Date.now() + 5_000), false);
  assert.equal(committedInHead('db/migrations', repo, Date.now() + 5_000), false, 'a folder is not a committed file');
  assert.equal(committedInHead('db/migrations/0001_init.sql', repo, Date.now() - 1), null);
  const fresh = resolveTarget('db/migrations/0002_next.sql', repo);
  assert.equal(protectionReason(fresh, config, repo), null, 'a new migration is allowed in time');
  assert.equal(protectionReason(fresh, config, repo, Date.now() - 1), 'migration committata', 'out of time: denied');
  assert.equal(protectionReason(fresh, config, repo, Date.now() + 1), 'migration committata', 'a timeout mid-walk: denied');
});

test('timeouts: the HEAD lookup follows every folder whose name matches without case, not only the first', (t) => {
  const repo = makeRepo(t);
  // Two folders that differ only in case can sit in one tree (made on Linux): written straight into the index.
  for (const [rel, content] of [['Mig/0001_a.sql', 'a\n'], ['mig/0002_b.sql', 'b\n']]) {
    const sha = git(repo, 'hash-object', '-w', write(tempDir(t), 'blob.txt', content)).stdout.trim();
    assert.equal(git(repo, '-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`).status, 0);
  }
  assert.equal(git(repo, '-c', 'core.ignorecase=false', 'commit', '-q', '-m', 'two folders').status, 0);
  assert.equal(committedInHead('mig/0001_a.sql', repo, Date.now() + 5_000), true);
  assert.equal(committedInHead('mig/0002_b.sql', repo, Date.now() + 5_000), true, 'the second folder was not explored');
  assert.equal(committedInHead('mig/0003_c.sql', repo, Date.now() + 5_000), false);
});

test('stop counter folder: never a predictable name in a shared temp on POSIX; the user temp on Windows', () => {
  const posix = { platform: 'linux', tmp: '/tmp', home: '/home/u' };
  assert.equal(stopCounterDir({ ...posix, runtime: '/run/user/1000' }), '/run/user/1000/agent-harness');
  assert.equal(stopCounterDir({ ...posix, runtime: '' }), '/home/u/.cache/agent-harness');
  assert.equal(stopCounterDir({ ...posix, runtime: 'relative/dir' }), '/home/u/.cache/agent-harness', 'a relative XDG_RUNTIME_DIR is ignored');
  assert.equal(stopCounterDir({ platform: 'darwin', tmp: '/var/folders/x', home: '/Users/u', runtime: undefined }), '/Users/u/.cache/agent-harness');
  assert.equal(stopCounterDir({ platform: 'win32', tmp: 'C:/Temp/u', home: 'C:/Home/u', runtime: undefined }), path.win32.join('C:/Temp/u', 'agent-harness-stop'));
});
