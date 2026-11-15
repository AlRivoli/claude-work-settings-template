// The deterministic weakening scan (S6, S9, S10). Markers are built by concatenation, so this file never
// matches the scan itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { baseFindings, scanDiff } from '../skills/setup/assets/claude/hooks/weakening.mjs';
import { git, makeRepo, write } from './helpers.mjs';

const diff = (file, lines, start = 1) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -${start},0 +${start},${lines.length} @@\n${lines.join('\n')}\n`;
const reasons = (d) => scanDiff(d).map((f) => `${f.file}:${f.line} ${f.severity} ${f.reason}`);

const ADDED = [
  ['src/a.test.ts', `${'it'}.only('x', () => {})`],
  ['src/a.test.ts', `${'describe'}.skip('x', () => {})`],
  ['src/a.test.ts', `${'x'}it('x', () => {})`],
  ['src/a.test.ts', `test('x', { ${'skip'}: true }, () => {})`],
  ['test_a.py', `@pytest.mark.${'skip'}(reason="later")`],
  ['test_a.py', `@unittest.${'skip'}("later")`],
  ['test_a.py', `self.${'skipTest'}("later")`],
  ['src/a.ts', `// eslint-${'disable'}-next-line`],
  ['src/a.ts', `// @ts-${'ignore'}`],
  ['src/a.py', `x = 1  # ${'noqa'}`],
  ['src/a.py', `x: int = "a"  # type: ${'ignore'}`],
  ['.github/workflows/ci.yml', `    continue-on-error: ${'true'}`],
  ['.gitlab-ci.yml', `  allow_failure: ${'true'}`],
  ['package.json', `"test": "jest --${'passWithNoTests'}"`],
];
for (const [file, line] of ADDED) {
  test(`weakening: an added "${line.trim().slice(0, 40)}" is found`, () => {
    const found = reasons(diff(file, [`+${line}`], 7));
    assert.equal(found.length, 1, found.join('\n'));
    assert.match(found[0], new RegExp(`^${file.replace(/[.]/g, '\\.')}:7 `));
  });
}

test('weakening: assertions taken out are found, assertions moved are not', () => {
  const removed = diff('src/a.test.ts', ['-  expect(sum(1, 2)).toBe(3);', '-  assert.equal(x, 1);', '+  expect(sum(1, 2)).toBeDefined();']);
  assert.deepEqual(reasons(removed), ['src/a.test.ts:1 alta asserzioni tolte (1)']);
  const moved = diff('src/a.test.ts', ['-  expect(a).toBe(1);', '+  expect(a).toBe(1); // moved']);
  assert.deepEqual(reasons(moved), []);
});

test('weakening: a lowered coverage threshold is found, a raised one is not', () => {
  assert.deepEqual(reasons(diff('vitest.config.ts', ['-        lines: 90,', '+        lines: 70,'])), ['vitest.config.ts:1 alta soglia "lines" abbassata']);
  assert.deepEqual(reasons(diff('pyproject.toml', ['-fail_under = 85', '+fail_under = 60'])), ['pyproject.toml:1 alta soglia "fail_under" abbassata']);
  assert.deepEqual(reasons(diff('vitest.config.ts', ['-        lines: 70,', '+        lines: 90,'])), []);
  assert.deepEqual(reasons(diff('src/layout.ts', ['-  lines: 90,', '+  lines: 70,'])), [], 'not a coverage configuration');
});

test('weakening: ordinary code, harness files and a removed SQL comment are not findings', () => {
  assert.deepEqual(reasons(diff('src/a.ts', ['+const skip = items.filter(Boolean);', '+export function only(x) { return x; }'])), []);
  assert.deepEqual(reasons(diff('.claude/hooks/weakening.mjs', [`+// ${'it'}.only( is a marker`])), []);
  assert.deepEqual(reasons(diff('AI-READINESS.md', [`+  - Prova: src/a.test.ts usa ${'it'}.only e # ${'noqa'}`])), [], 'prose may quote a marker');
  assert.deepEqual(reasons(diff('docs/harness-log.md', [`+- 2026-01-01 · continue-on-error: ${'true'} nella CI`])), []);
  const sql = 'diff --git a/db/a.sql b/db/a.sql\n--- a/db/a.sql\n+++ b/db/a.sql\n@@ -1,1 +1,0 @@\n--- old comment\n';
  assert.deepEqual(reasons(sql), []);
});

test('weakening: --base compares from the merge-base, and the CLI exits 1 on a finding', (t) => {
  const repo = makeRepo(t);
  git(repo, 'branch', '-f', 'base-branch');
  write(repo, 'src/b.test.ts', `${'it'}.only('x', () => {});\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'weaken');
  const found = baseFindings('base-branch', repo);
  assert.equal(found.length, 1);
  assert.equal(found[0].file, 'src/b.test.ts');
  const cli = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'weakening.mjs'), '--base', 'base-branch'], { cwd: repo, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /src\/b\.test\.ts:1 · alta/);
  const clean = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'weakening.mjs'), '--base', 'HEAD'], { cwd: repo, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(clean.status, 0);
});

test('weakening: a base that looks like an option is refused', (t) => {
  const repo = makeRepo(t);
  assert.throws(() => baseFindings('--output=x', repo));
  const cli = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'weakening.mjs'), '--base', '--output=x'], { cwd: repo, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(cli.status, 2);
});
