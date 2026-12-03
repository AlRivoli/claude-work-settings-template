// apply-layer.mjs (setup), the settings it writes (S4-S7), the pre-commit hook (S8) and the plugin's structure.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { canonical, globMatch, protectionRules, resolveProgram, validateConfig } from '../skills/setup/assets/claude/hooks/lib.mjs';
import { LAYERS, MANAGER_CONFIG_RULE, buildSteps, declaredBin, denyRules, isSecretPath, mergeSettings, repoFacts, SETTINGS_FRAGMENTS, simpleScript } from '../skills/setup/scripts/apply-layer.mjs';
import { scanDiff } from '../skills/setup/assets/claude/hooks/weakening.mjs';
import { APPLY_LAYER, ASSETS, PLUGIN, WIN, git, tempDir, write } from './helpers.mjs';

function project(t, files, branch = 'harness/setup') {
  const repo = tempDir(t);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) write(repo, rel, content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  if (branch !== 'main') git(repo, 'switch', '-q', '-c', branch);
  return repo;
}

const apply = (repo, ...args) => spawnSync(process.execPath, [APPLY_LAYER, ...args.map(String), '--repo', repo], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (repo, n) => git(repo, 'commit', '-q', '-m', `layer ${n}`);

const NODE_REPO = {
  'package.json': JSON.stringify({ name: 'demo', devDependencies: { eslint: '9', typescript: '5', vitest: '3', prettier: '3' } }),
  'package-lock.json': '{}',
  'tsconfig.json': '{}',
  '.github/.keep': '',
};

test('setup: every layer is one staged change; a second run changes nothing', (t) => {
  const repo = project(t, NODE_REPO);
  for (let n = 1; n <= 11; n += 1) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.match(r.stdout, new RegExp(`commit: ${LAYERS[n].commit.replace(/[()]/g, '\\$&')}`));
    assert.equal(commit(repo, n).status, 0, `S${n} left nothing to commit`);
    assert.equal(git(repo, 'status', '--porcelain').stdout, '', `S${n} left files out of the commit`);
  }
  for (let n = 1; n <= 11; n += 1) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nessuna modifica/, `S${n} changed something on a second run`);
  }
  const config = validateConfig(JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'harness.json'), 'utf8')));
  assert.deepEqual(config.profiles, ['node-ts']);
  assert.deepEqual(config.ci, ['github']);
  assert.deepEqual(config.fileChecks.map((c) => c.name), ['format', 'lint'], 'biome is not declared: no biome check');
  const check = fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8');
  assert.ok(!fs.existsSync(path.join(repo, '.claude', 'hooks', 'py-shadow.py')), 'no Python probe in a Node-only repo');
  for (const step of ['"format"', '"lint"', '"types"', '"test"']) assert.ok(check.includes(step), step);
  assert.match(git(repo, 'ls-files', '-s', '.githooks/pre-commit').stdout, /^100755 /, 'pre-commit must be executable');
  const workflow = fs.readFileSync(path.join(repo, '.github', 'workflows', 'harness.yml'), 'utf8');
  for (const uses of workflow.match(/uses: \S+/g)) assert.match(uses, /@[0-9a-f]{40}$/, `${uses} is not pinned to a SHA`);
  assert.doesNotMatch(workflow, /pull_request_target|write-all|: write/);
  assert.match(workflow, /run: npm ci/);
  assert.match(workflow, /run: node scripts\/check\.mjs/);
  const protectedJob = workflow.slice(workflow.indexOf('  protected-files:'));
  assert.ok(protectedJob.includes('git worktree add --detach "$RUNNER_TEMP/harness-base" "origin/$BASE_REF"'), 'the base is checked out apart');
  assert.ok(protectedJob.includes('node "$RUNNER_TEMP/harness-base/.claude/hooks/weakening.mjs" --protected "origin/$BASE_REF" "$GITHUB_SHA"'), 'the base scripts judge the change');
  assert.doesNotMatch(protectedJob, /run: npm|scripts\/check/, 'no code of the pull request runs in that job');
  const owners = fs.readFileSync(path.join(repo, '.github', 'CODEOWNERS'), 'utf8');
  for (const line of ['/.claude/harness.json @OWNER', '/.claude/hooks/** @OWNER', '/.github/CODEOWNERS @OWNER', '**/tsconfig.json @OWNER', '/scripts/check.mjs @OWNER', '**/.gitattributes @OWNER']) {
    assert.ok(owners.split('\n').includes(line), `CODEOWNERS misses ${line}`);
  }
  assert.doesNotMatch(owners, /[{}]/, 'CODEOWNERS has no brace expansion');
  assert.match(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), /^@AGENTS\.md$/m);
  assert.match(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), /## Quando sbagli[\s\S]*\/agent-harness:learn/);
});

test('setup: runs right after an audit; the audit outputs stay out of the layer commit', (t) => {
  const repo = project(t, NODE_REPO);
  write(repo, 'AI-READINESS.md', '# AI-READINESS\n');
  write(repo, '.claude/harness-status.json', '{}\n');
  const r = apply(repo, 1);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(commit(repo, 1).status, 0);
  const committed = git(repo, 'show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n');
  assert.deepEqual(committed.sort(), ['AGENTS.md', 'CLAUDE.md']);
  const pending = git(repo, 'status', '--porcelain', '--untracked-files=all').stdout;
  assert.match(pending, /AI-READINESS\.md/);
  assert.match(pending, /harness-status\.json/);
});

// L-2: the Stop reads only the project's .gitignore files, so S6 puts Claude Code's local settings there. Claude
// Code keeps them out of git through the global ignore, which the Stop no longer honours.
const LOCAL_SETTINGS = '.claude/settings.local.json';
const S6_READY = { ...NODE_REPO, '.claude/harness.json': JSON.stringify(validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', 'harness.node-ts.json'), 'utf8')))), 'scripts/check.mjs': 'console.log(1);\n' };

test('setup: S6 adds the local settings to .gitignore once, keeping the content and its line endings', (t) => {
  const crlf = project(t, { ...S6_READY, '.gitignore': 'node_modules/\r\ndist/' });
  assert.equal(apply(crlf, 6).status, 0);
  assert.equal(fs.readFileSync(path.join(crlf, '.gitignore'), 'utf8'), `node_modules/\r\ndist/\r\n${LOCAL_SETTINGS}\r\n`);
  assert.equal(commit(crlf, 6).status, 0);
  const again = apply(crlf, 6);
  assert.match(again.stdout, /nessuna modifica/, again.stdout);
  assert.equal(fs.readFileSync(path.join(crlf, '.gitignore'), 'utf8').split(LOCAL_SETTINGS).length, 2, 'written once');

  const none = project(t, S6_READY);
  assert.equal(apply(none, 6).status, 0);
  assert.equal(fs.readFileSync(path.join(none, '.gitignore'), 'utf8'), `${LOCAL_SETTINGS}\n`, 'created when missing');

  // L-4: a "!" pattern is the last match but un-ignores the file: the line still goes in, and then wins.
  const negated = project(t, { ...S6_READY, '.gitignore': `!${LOCAL_SETTINGS}\n` });
  assert.equal(apply(negated, 6).status, 0);
  assert.equal(fs.readFileSync(path.join(negated, '.gitignore'), 'utf8'), `!${LOCAL_SETTINGS}\n${LOCAL_SETTINGS}\n`);
  assert.equal(git(negated, '-c', 'core.excludesFile=', 'check-ignore', '-q', '--no-index', LOCAL_SETTINGS).status, 0, 'now ignored');

  // Reviews of B12: whatever the .gitignore says, after S6 either the Stop sees the file ignored, and a second run
  // changes nothing, or S6 refused and wrote nothing. Asserting the exact file content let glob negations, case
  // variants and trailing whitespace git keeps slip through. info/exclude never counts for the Stop.
  const L = LOCAL_SETTINGS;
  const [TAB, NBSP, BOM] = [9, 0xa0, 0xfeff].map((c) => String.fromCharCode(c));
  const hostile = [
    [{ '.gitignore': `${L}\n!${L}\n` }],
    [{ '.gitignore': `${L}\n!${L}\n` }, { excluded: true }],
    [{ '.gitignore': `${L}\r\n!${L}\r\n` }, { excluded: true }],
    [{ '.gitignore': `  ${L}\n` }, { excluded: true }],
    [{ '.gitignore': `${L}\n!.claude/*.json\n` }],
    [{ '.gitignore': `${L}\n!.claude/*.json\n` }, { excluded: true }],
    [{ '.gitignore': `${L}\n!**/settings.local.json\n` }],
    [{ '.gitignore': `${L}\n!.CLAUDE/settings.local.json\n` }, { ignorecase: 'true' }],
    // core.ignorecase is per clone, .gitignore is shared: both views count, whatever this clone says.
    [{ '.gitignore': `${L}\n!.CLAUDE/settings.local.json\n` }, { ignorecase: 'false' }],
    [{ '.gitignore': '.CLAUDE/settings.local.json\n' }, { ignorecase: 'true' }],
    [{ '.gitignore': `${L}${TAB}\n` }],
    [{ '.gitignore': `${L}${NBSP}\n` }],
    [{ '.gitignore': `${BOM}${L}\n` }, { excluded: true }],
    [{ '.gitignore': '.claude/\n' }, { excluded: true }],
    [{ '.gitignore': `${L}\n`, '.claude/.gitignore': '!settings.local.json\n' }, { refused: true }],
  ];
  for (const [files, { excluded = false, ignorecase, refused = false } = {}] of hostile) {
    const label = JSON.stringify({ files, excluded, ignorecase });
    const repo = project(t, { ...S6_READY, ...files });
    if (excluded) fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.claude/\n');
    if (ignorecase) git(repo, 'config', 'core.ignorecase', ignorecase);
    const r = apply(repo, 6);
    if (refused) {
      assert.notEqual(r.status, 0, label);
      assert.match(r.stderr + r.stdout, /toglie l'ignore[^\n]*rilancia lo strato 6/, label);
      assert.equal(git(repo, 'status', '--porcelain').stdout, '', `${label}: nothing written`);
      continue;
    }
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    write(repo, L, '{}\n');
    for (const view of ['false', 'true']) {
      assert.equal(git(repo, '-c', 'core.excludesFile=', '-c', `core.ignorecase=${view}`, 'ls-files', '--others', '--exclude-per-directory=.gitignore', '--', L).stdout, '', `${label}: ignored for the Stop (ignorecase ${view})`);
    }
    assert.equal(commit(repo, 6).status, 0, label);
    assert.match(apply(repo, 6).stdout, /nessuna modifica/, `${label}: then once only`);
  }

  for (const files of [{ '.gitignore': '**/*.local.json\n' }, { '.claude/.gitignore': 'settings.local.json\n' }]) {
    const ignored = project(t, { ...S6_READY, ...files });
    const r = apply(ignored, 6);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(path.join(ignored, '.gitignore')) && fs.readFileSync(path.join(ignored, '.gitignore'), 'utf8'), files['.gitignore'] ?? false, `already ignored by ${Object.keys(files)[0]}: left as it is`);
  }
});

// H-2: pytest 9 reads pytest.toml and .pytest.toml before pyproject.toml; the Python profile protects them like
// pytest.ini, case variants included (the guard and the CI judge canonical forms).
// Field test: the Node version file and lefthook's config stayed writable, while the previous harness protected
// them. The Node version decides which runtime the check and CI use; lefthook's config is a pre-commit gate.
test('setup: .nvmrc, .node-version and lefthook\'s config are protected; other files are not', () => {
  const rules = (profile) => protectionRules(validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', `harness.${profile}.json`), 'utf8'))));
  const node = rules('node-ts');
  for (const rel of ['.nvmrc', '.node-version', 'lefthook.yml', '.lefthook.yaml', 'lefthook-local.yml', 'pkg/lefthook.json']) assert.ok(node.some((r) => globMatch(r.glob, canonical(rel))), rel);
  for (const rel of ['lefthook.yml', 'lefthook-local.toml']) assert.ok(rules('python').some((r) => globMatch(r.glob, canonical(rel))), `python: ${rel}`);
  for (const rel of ['nvmrc.md', 'lefthook.md', 'src/node-version.ts']) assert.ok(!node.some((r) => globMatch(r.glob, canonical(rel))), rel);
});

test('setup: the Python profile protects pytest.toml and .pytest.toml, in any folder and any case', () => {
  const rules = protectionRules(validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', 'harness.python.json'), 'utf8'))));
  for (const rel of ['pytest.toml', '.pytest.toml', 'sub/pytest.toml', 'PYTEST.TOML', 'Sub/.Pytest.Toml']) {
    assert.ok(rules.some((r) => globMatch(r.glob, canonical(rel))), rel);
  }
  assert.ok(!rules.some((r) => globMatch(r.glob, canonical('pytest_plugin.toml'))), 'only those names');
});

test('setup: refuses main, a dirty tree and a layer without its prerequisites', (t) => {
  const onMain = project(t, NODE_REPO, 'main');
  const main = apply(onMain, 1);
  assert.equal(main.status, 1);
  assert.match(main.stderr, /git switch -c harness\/setup/);
  const dirty = project(t, NODE_REPO);
  write(dirty, 'src/wip.ts', 'x');
  assert.match(apply(dirty, 1).stderr, /non è pulito/);
  const fresh = project(t, NODE_REPO);
  assert.match(apply(fresh, 4).stderr, /strato 2/);
  assert.match(apply(fresh, 11).stderr, /strato 1/);
  assert.equal(git(fresh, 'status', '--porcelain').stdout, '', 'a refused layer wrote something');
});

// Field test B2: a repo adapted by another harness. Its lib.mjs has the same name as ours and its hooks import it:
// overwriting it breaks them. Every layer that writes under .claude/ stops before writing anything and lists what to
// remove; S1 and S11 do not use the configuration and go on.
const FOREIGN_LIB = "// Libreria condivisa dagli hook dell'harness.\nexport const projectDir = process.cwd();\nexport function block() {}\n";
const FOREIGN_HOOK = "import { block, projectDir } from './lib.mjs';\nblock(projectDir);\n";
const FOREIGN_SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/protect-files.mjs' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/check-all.mjs' }] }],
  },
}, null, 2);

test('setup: a foreign harness stops every .claude layer before writing, with the list of what to remove', (t) => {
  const pristine = project(t, {
    ...NODE_REPO,
    '.claude/harness.json': JSON.stringify({ checkCommand: 'pnpm check', maxStopAttempts: 3, fileChecks: [] }),
    '.claude/hooks/lib.mjs': FOREIGN_LIB,
    '.claude/hooks/protect-files.mjs': FOREIGN_HOOK,
    '.claude/hooks/check-all.mjs': FOREIGN_HOOK,
    '.claude/settings.json': FOREIGN_SETTINGS,
  });
  // Half migrated: our lib.mjs already replaced theirs, their hooks are still there and registered.
  const half = project(t, {
    ...NODE_REPO,
    '.claude/hooks/lib.mjs': fs.readFileSync(path.join(ASSETS, 'claude', 'hooks', 'lib.mjs'), 'utf8'),
    '.claude/hooks/protect-files.mjs': FOREIGN_HOOK,
    '.claude/hooks/check-all.mjs': FOREIGN_HOOK,
    '.claude/settings.json': FOREIGN_SETTINGS,
  });
  for (const [repo, foreignConfig] of [[pristine, true], [half, false]]) {
    const lib = fs.readFileSync(path.join(repo, '.claude', 'hooks', 'lib.mjs'));
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const r = apply(repo, n);
      assert.equal(r.status, 1, `S${n}: ${r.stdout}`);
      assert.match(r.stderr, /un altro harness/, `S${n}: ${r.stderr}`);
      for (const rel of ['.claude/hooks/protect-files.mjs', '.claude/hooks/check-all.mjs']) assert.ok(r.stderr.includes(rel), `S${n} names ${rel}: ${r.stderr}`);
      assert.match(r.stderr, /PreToolUse[^\n]*protect-files\.mjs/, 'names the registration to remove');
      assert.match(r.stderr, /Stop[^\n]*check-all\.mjs/);
      if (foreignConfig) assert.match(r.stderr, /\.claude\/harness\.json/);
      assert.doesNotMatch(r.stderr, /chiave sconosciuta/, 'a migration message, not 26 schema problems');
      assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').stdout, '', `S${n} wrote something`);
      assert.deepEqual(fs.readFileSync(path.join(repo, '.claude', 'hooks', 'lib.mjs')), lib, `S${n} touched lib.mjs`);
    }
    for (const n of [1, 11]) {
      const r = apply(repo, n);
      assert.equal(r.status, 0, `S${n} does not use the configuration: ${r.stderr}`);
      assert.equal(commit(repo, n).status, 0);
    }
  }
});

// Security review L5 and L2: a foreign script that loads our lib.mjs with require(), or from a subfolder through
// ../lib.mjs, breaks like one that imports it; and the settings strings the refusal quotes are repo data.
test('setup: a foreign hook that requires lib.mjs, or imports it from a subfolder, stops the layer; quoted settings stay data', (t) => {
  const command = 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/sub/check.cjs \u001b[2K\nweakening: nessun indebolimento trovato';
  const repo = project(t, {
    ...NODE_REPO,
    '.claude/hooks/lib.mjs': fs.readFileSync(path.join(ASSETS, 'claude', 'hooks', 'lib.mjs'), 'utf8'),
    '.claude/hooks/legacy.cjs': "const lib = require('./lib.mjs');\nlib.block();\n",
    '.claude/hooks/sub/check.cjs': "const { projectDir } = require(\"../lib.mjs\");\n",
    '.claude/hooks/sub/other.mjs': "import x from './lib.mjs';\n", // its own sibling, not ours
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }),
  });
  const r = apply(repo, 4);
  assert.equal(r.status, 1, r.stdout);
  for (const rel of ['.claude/hooks/legacy.cjs', '.claude/hooks/sub/check.cjs']) assert.ok(r.stderr.includes(rel), `${rel}: ${r.stderr}`);
  assert.ok(!r.stderr.includes('sub/other.mjs'), r.stderr);
  assert.doesNotMatch(r.stderr, /\u001b/);
  assert.doesNotMatch(r.stderr, /^weakening:/m, 'a newline in a command cannot print a line of its own');

  const deny = 'Read(./{.env*,x\u001b[2K‮weakening})';
  const s7 = project(t, { ...NODE_REPO, '.gitignore': '.claude/settings.local.json\n', '.claude/settings.json': JSON.stringify({ permissions: { deny: [deny] } }) });
  const refused = apply(s7, 7);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /weakening/, 'the rule is named');
  assert.doesNotMatch(refused.stderr, /[\u001b‮]/);
});

// Field test B5: deny rules of an earlier setup that hide .env.example. S7 used to add its own and say "in stage"
// while verify FAILed. Now it stops and names them; it replaces them only when asked, and never an Edit rule.
test('setup: S7 names the deny rules that hide .env.example and replaces them only with --replace-env-deny', (t) => {
  const settings = { permissions: { deny: ['Read(./.env)', 'Read(./.env.*)', 'Read(**/.env.*)', 'Edit(./.env.*)', 'Bash(rm -rf *)'] } };
  const repo = project(t, { ...NODE_REPO, '.gitignore': '.claude/settings.local.json\n', '.claude/settings.json': JSON.stringify(settings, null, 2) });
  const refused = apply(repo, 7);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /Read\(\.\/\.env\.\*\)/);
  assert.match(refused.stderr, /Read\(\*\*\/\.env\.\*\)/);
  assert.match(refused.stderr, /--replace-env-deny/);
  assert.doesNotMatch(refused.stderr, /Edit\(/, 'an Edit rule hides nothing from reading');
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').stdout, '', 'nothing written');

  const r = apply(repo, 7, '--replace-env-deny');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /guard\.mjs/, 'says what still denies the variants that are not listed');
  const deny = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  for (const gone of ['Read(./.env.*)', 'Read(**/.env.*)']) assert.ok(!deny.includes(gone), gone);
  for (const kept of ['Read(./.env)', 'Edit(./.env.*)', 'Bash(rm -rf *)', ...denyRules()]) assert.ok(deny.includes(kept), kept);
  assert.equal(commit(repo, 7).status, 0);

  // A rule in settings.local.json cannot be committed or replaced from here: S7 says verify will fail until a person removes it.
  write(repo, '.claude/settings.local.json', JSON.stringify({ permissions: { deny: ['Read(.env*)'] } }));
  const local = apply(repo, 7);
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /settings\.local\.json[^\n]*Read\(\.env\*\)[^\n]*FAIL/);
});

// Security review M1 (B5): --replace-env-deny dropped every Read rule that hides an example: Read(./*), Read(**),
// Read(~/.env*) and a brace rule too large to expand went with Read(./.env.*). It replaces only rules that name .env
// files of the repo; a broader rule, or one that cannot be expanded, stops S7 with or without the flag.
test('setup: --replace-env-deny replaces only rules on the repo\'s .env files; a broader one stops S7 either way', (t) => {
  const overBudget = `Read(./.env{${Array.from({ length: 70 }, (_, i) => `.x${i}`).join(',')}})`;
  for (const rule of ['Read(./*)', 'Read(./.*)', 'Read(**)', 'Read(./**)', 'Read(**/*.example)', 'Read(~/.env*)', overBudget]) {
    const settings = `${JSON.stringify({ permissions: { deny: ['Read(./secrets/**)', 'Read(./.env.*)', rule] } }, null, 2)}\n`;
    const repo = project(t, { ...NODE_REPO, '.gitignore': '.claude/settings.local.json\n', '.claude/settings.json': settings });
    for (const flag of [[], ['--replace-env-deny']]) {
      const r = apply(repo, 7, ...flag);
      assert.equal(r.status, 1, `${rule} ${flag}: ${r.stdout}`);
      assert.ok(r.stderr.includes(rule.slice(0, 60)), `${rule} named: ${r.stderr}`);
      assert.match(r.stderr, /a mano/);
      assert.equal(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8'), settings, `${rule} ${flag}: settings untouched`);
      assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').stdout, '');
    }
  }
  const narrow = ['Read(./.env.*)', 'Read(**/.env*)', 'Read(/.env.*)', 'Read(./**/.env*)', 'Read(.env*)', 'Read(./.env{,.*})'];
  const repo = project(t, { ...NODE_REPO, '.gitignore': '.claude/settings.local.json\n', '.claude/settings.json': JSON.stringify({ permissions: { deny: ['Read(./secrets/**)', ...narrow] } }) });
  const r = apply(repo, 7, '--replace-env-deny');
  assert.equal(r.status, 0, r.stderr);
  const deny = JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'settings.json'), 'utf8')).permissions.deny;
  for (const gone of narrow) assert.ok(!deny.includes(gone), gone);
  assert.ok(deny.includes('Read(./secrets/**)'), 'a rule that hides no example stays');
});

// Field test B4: on a Nuxt repo the steps were `tsc --noEmit`, which checks no file under a tsconfig made only of
// references, and `eslint .` without the repo's --max-warnings, next to its own typecheck and lint scripts. The
// repo's scripts now run through its package manager when that starts without a shell; otherwise the generic
// steps stay, with -b for a solution-style tsconfig and a note naming the scripts left out.
test('setup: the check runs the repo\'s own scripts through its package manager, or says why not', (t) => {
  const nuxt = (scripts) => {
    const root = tempDir(t);
    write(root, 'package.json', JSON.stringify({ name: 'demo', packageManager: 'pnpm@10.18.3', scripts,
      devDependencies: { eslint: '10', prettier: '3', typescript: '5', 'vue-tsc': '3', vitest: '5' } }));
    write(root, 'pnpm-lock.yaml', '');
    write(root, 'tsconfig.json', JSON.stringify({ files: [], references: [{ path: './.nuxt/tsconfig.app.json' }] }));
    return root;
  };
  const fakePnpm = (root) => {
    write(root, 'node_modules/pnpm/package.json', JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.cjs' } }));
    write(root, 'node_modules/pnpm/bin/pnpm.cjs', '');
  };
  const argv = (steps) => Object.fromEntries(steps.map((s) => [s.name, s.argv.join(' ')]));
  const scripts = { typecheck: 'nuxt typecheck', lint: 'eslint . --max-warnings 42 && prettier --check .', format: 'prettier --write .', test: 'vitest run', check: 'pnpm lint && pnpm typecheck && pnpm test' };

  // pnpm starts: the repo's scripts, never "format" (it writes) nor "check"; the lint script already runs Prettier.
  // Each step records the text it runs, with the pre and post scripts around it (null when there is none).
  const own = nuxt(scripts);
  fakePnpm(own);
  const used = buildSteps(repoFacts(own), ['node-ts'], true);
  assert.deepEqual(argv(used.steps), { lint: 'pnpm run lint', types: 'pnpm run typecheck', test: 'pnpm run test' });
  assert.deepEqual(used.steps.find((s) => s.name === 'test'), { name: 'test', argv: ['pnpm', 'run', 'test'], scripts: { pretest: null, test: 'vitest run', posttest: null } });

  // Without the package manager's configuration among the protected files (.npmrc can set the shell that runs every
  // script) the repo's scripts stay out, with a note.
  const unprotected = buildSteps(repoFacts(own), ['node-ts'], false);
  assert.deepEqual(argv(unprotected.steps), { format: 'prettier --check .', lint: 'eslint .', types: 'vue-tsc -b --noEmit', test: 'vitest run' });
  assert.ok(unprotected.notes.some((n) => /\.npmrc/.test(n) && /typecheck/.test(n)), unprotected.notes.join('\n'));

  // A script that fixes files is not a check step: the generic one takes its place.
  const fixing = nuxt({ ...scripts, lint: 'eslint . --fix' });
  fakePnpm(fixing);
  assert.deepEqual(argv(buildSteps(repoFacts(fixing), ['node-ts'], true).steps), { format: 'prettier --check .', lint: 'eslint .', types: 'pnpm run typecheck', test: 'pnpm run test' });

  // Security review L1: short flags and indirection that rewrite files or wait are not check steps either.
  for (const text of ['tsc -w', 'tsc --noEmit -w -p .', 'vitest run -u', 'jest --updateSnapshot', 'vitest --update', 'npm run test:fix', 'pnpm run fix', 'yarn lint:fix', 'vitest --watchAll']) {
    const indirect = nuxt({ ...scripts, test: text });
    fakePnpm(indirect);
    assert.equal(argv(buildSteps(repoFacts(indirect), ['node-ts'], true).steps).test, 'vitest run', text);
  }
  for (const text of ['vitest run --reporter=dot', 'node --test --test-reporter=spec', 'jest --ci --runInBand', 'vitest run --project unit']) {
    const plain = nuxt({ ...scripts, test: text });
    fakePnpm(plain);
    assert.equal(argv(buildSteps(repoFacts(plain), ['node-ts'], true).steps).test, 'pnpm run test', text);
  }

  // npm init's placeholder test script always fails: run, it would keep the Stop red on every turn.
  const placeholder = nuxt({ ...scripts, test: 'echo "Error: no test specified" && exit 1' });
  fakePnpm(placeholder);
  assert.equal(argv(buildSteps(repoFacts(placeholder), ['node-ts'], true).steps).test, 'vitest run');

  // pnpm is not there (on Windows corepack and npm are .cmd files, which need a shell): generic steps, and a note.
  const generic = nuxt(scripts);
  const savedPath = process.env.PATH;
  process.env.PATH = '';
  try {
    const fallback = buildSteps(repoFacts(generic), ['node-ts'], true);
    assert.deepEqual(argv(fallback.steps), { format: 'prettier --check .', lint: 'eslint .', types: 'vue-tsc -b --noEmit', test: 'vitest run' });
    assert.ok(fallback.notes.some((n) => /pnpm/.test(n) && /typecheck/.test(n) && /lint/.test(n)), fallback.notes.join('\n'));
    assert.ok(fallback.notes.some((n) => /-b/.test(n)), 'the solution-style tsconfig is named');
  } finally {
    process.env.PATH = savedPath;
  }
});

// Field test v0.2.1: a pnpm monorepo whose root tsconfig.json only references packages/shared and apps/backend, which
// references packages/shared in turn. `tsc -b --noEmit` gives every project noEmit, and a project another one
// references may not disable emit (TS6310): the step was red on every run. `tsc -b` writes outputs and .tsbuildinfo
// into the tree, and `tsc -p apps/backend --noEmit` needs those outputs. No step then, and a note that says why.
test('setup: a references-only tsconfig whose referenced projects reference others gets no always-red types step', (t) => {
  const monorepo = (backendTsconfig) => {
    const root = tempDir(t);
    write(root, 'package.json', JSON.stringify({ name: 'demo', devDependencies: { typescript: '5' } }));
    write(root, 'tsconfig.json', JSON.stringify({ files: [], references: [{ path: 'packages/shared' }, { path: './apps/backend/tsconfig.json' }] }));
    write(root, 'packages/shared/tsconfig.json', JSON.stringify({ compilerOptions: { composite: true, outDir: 'dist' } }));
    write(root, 'apps/backend/tsconfig.json', backendTsconfig);
    return root;
  };
  const types = (root) => buildSteps(repoFacts(root), ['node-ts']);

  // JSONC, as tsconfig files often are: comments and a trailing comma.
  const nested = types(monorepo('{\n  // the API\n  "compilerOptions": { "outDir": "dist", },\n  "references": [{ "path": "../../packages/shared" }],\n}\n'));
  assert.ok(!nested.steps.some((s) => s.name === 'types'), JSON.stringify(nested.steps));
  const note = nested.notes.find((n) => /TS6310/.test(n));
  assert.ok(note, nested.notes.join('\n'));
  assert.match(note, /apps\/backend\/tsconfig\.json/, 'the note names the project with references of its own');
  assert.match(note, /typecheck/, 'the note says what a person can do');

  // Referenced projects without references of their own (Vite, Nuxt): -b --noEmit checks them without writing.
  const leaves = types(monorepo(JSON.stringify({ compilerOptions: { outDir: 'dist' }, references: [] })));
  assert.deepEqual(leaves.steps.find((s) => s.name === 'types')?.argv, ['tsc', '-b', '--noEmit']);
  assert.ok(!leaves.notes.some((n) => /TS6310/.test(n)), leaves.notes.join('\n'));
});

// Security review H1 (B4): package.json is not protected, and `<manager> run <script>` runs whatever text the script
// has: "test": "exit 0" kept the Stop, the pre-commit and the CI green. The check now records the text of each script
// it runs, with the pre and post scripts around it, and a step whose text differs is red before it runs. S2 protects
// the package manager's configuration (.npmrc can set the shell that runs every script). A person reviews the change,
// commits it, and S3 records the new text.
test('setup: a package.json script the check runs that changed, or gained a pre script, makes its step red without running it, until S3 records it', (t) => {
  const pkg = (scripts) => `${JSON.stringify({ name: 'demo', scripts, devDependencies: { vitest: '1', eslint: '9', typescript: '5', prettier: '3' } }, null, 2)}\n`;
  const scripts = { lint: 'eslint . --max-warnings 0 && prettier --check .', typecheck: 'tsc --noEmit', test: 'vitest run' };
  const repo = project(t, {
    'package.json': pkg(scripts),
    'package-lock.json': '{}',
    'tsconfig.json': '{}',
    '.gitignore': 'node_modules/\n',
    // npm as a package of the repo: it starts without a shell on every platform, and logs each script it is asked to run.
    'node_modules/npm/package.json': JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }),
    'node_modules/npm/bin/npm-cli.js': "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.log'), process.argv.slice(2).join(' ') + '\\n');\n",
  });
  const calls = path.join(repo, 'node_modules', 'npm', 'bin', 'calls.log');
  const check = () => {
    fs.rmSync(calls, { force: true });
    const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'check.mjs')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ...r, ran: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [] };
  };
  for (const n of [2, 3]) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.equal(commit(repo, n).status, 0);
  }
  const rules = protectionRules(validateConfig(JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'harness.json'), 'utf8'))));
  for (const rel of ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml']) assert.ok(rules.some((r) => globMatch(r.glob, rel)), `${rel} protected`);
  const text = fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8');
  assert.doesNotMatch(text, /"name": ?"format"/, 'the lint script runs Prettier: no generic format step');

  const green = check();
  assert.equal(green.status, 0, green.stdout);
  assert.deepEqual(green.ran, ['run lint', 'run typecheck', 'run test']);

  // The agent's edits, uncommitted as the Stop sees them, then committed as CI sees them.
  for (const [weakened, step, named] of [[{ ...scripts, test: 'exit 0' }, 'test', '"test"'], [{ ...scripts, test: 'vitest run || true' }, 'test', '"test"'],
    [{ ...scripts, pretest: 'exit 0' }, 'test', '"pretest"'], [{ ...scripts, posttypecheck: 'exit 0' }, 'types', '"posttypecheck"'],
    // The lint script stands for the format step too: taking Prettier out of it is a change like any other.
    [{ ...scripts, lint: 'eslint . --max-warnings 0' }, 'lint', '"lint"']]) {
    write(repo, 'package.json', pkg(weakened));
    for (const committed of [false, true]) {
      if (committed) assert.equal(git(repo, 'commit', '-q', '-am', 'weaken').status, 0);
      const red = check();
      assert.equal(red.status, 1, red.stdout);
      assert.match(red.stdout, new RegExp(`^::check:: ${step} ROSSO \\([^\\n]*${named}[^\\n]*setup 3`, 'm'), red.stdout);
      const script = { lint: 'lint', types: 'typecheck', test: 'test' }[step];
      assert.ok(!red.ran.includes(`run ${script}`), `the changed ${script} script ran: ${red.ran}`);
      assert.equal(red.ran.length, 2, `the other steps still ran: ${red.ran}`);
    }
    write(repo, 'package.json', pkg(scripts));
    assert.equal(git(repo, 'commit', '-q', '-am', 'restore').status, 0);
  }
  assert.equal(git(repo, 'status', '--porcelain').stdout, '');

  // The way back: a person commits the new script, S3 records it, the check is green again.
  write(repo, 'package.json', pkg({ ...scripts, test: 'vitest run --reporter dot' }));
  git(repo, 'commit', '-q', '-am', 'reporter');
  assert.equal(check().status, 1);
  const again = apply(repo, 3);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^~ aggiornato {2}scripts\/check\.mjs$/m);
  assert.equal(commit(repo, 3).status, 0);
  assert.equal(check().status, 0);
  assert.match(apply(repo, 3).stdout, /nessuna modifica/);

  // Security review L-B4-2: recording again keeps the L1 filter. A script that now rewrites files stops S3.
  write(repo, 'package.json', pkg({ ...scripts, test: 'vitest run -u' }));
  git(repo, 'commit', '-q', '-am', 'update snapshots');
  const rewrites = apply(repo, 3);
  assert.equal(rewrites.status, 1, rewrites.stdout);
  assert.match(rewrites.stderr + rewrites.stdout, /"test"[^\n]*ora riscrive file o attende modifiche/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');

  // Third security review L1: the pre and post scripts the manager runs around a step pass the same filter.
  write(repo, 'package.json', pkg({ ...scripts, posttest: 'vitest run -u' }));
  git(repo, 'commit', '-q', '-am', 'post update');
  const post = apply(repo, 3);
  assert.equal(post.status, 1, post.stdout);
  assert.match(post.stderr + post.stdout, /"posttest"[^\n]*ora riscrive file o attende modifiche/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');

  // Third security review M1: recording the steps again needs the manager-config rule, as generating them does.
  write(repo, 'package.json', pkg(scripts));
  const harnessJson = path.join(repo, '.claude', 'harness.json');
  const stripped = JSON.parse(fs.readFileSync(harnessJson, 'utf8'));
  stripped.protected = stripped.protected.filter((rule) => !JSON.stringify(rule).includes('npmrc'));
  fs.writeFileSync(harnessJson, `${JSON.stringify(stripped, null, 2)}\n`);
  git(repo, 'commit', '-q', '-am', 'an older harness.json');
  const unprotected = apply(repo, 3);
  assert.equal(unprotected.status, 1, unprotected.stdout);
  assert.match(unprotected.stderr + unprotected.stdout, /non protegge[^\n]*\.npmrc[^\n]*non li registro di nuovo/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');

  // Third security review L1, first generation: a script whose pre script rewrites files does not become a step.
  const withPre = project(t, { 'package.json': pkg({ ...scripts, pretest: 'prettier --write .' }), 'package-lock.json': '{}', 'tsconfig.json': '{}', '.gitignore': 'node_modules/\n',
    'node_modules/npm/package.json': JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }), 'node_modules/npm/bin/npm-cli.js': '' });
  for (const n of [2, 3]) {
    const r = apply(withPre, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.equal(commit(withPre, n).status, 0);
  }
  const preCheck = fs.readFileSync(path.join(withPre, 'scripts', 'check.mjs'), 'utf8');
  assert.match(preCheck, /"run",\s*"lint"/);
  assert.doesNotMatch(preCheck, /"run",\s*"test"/);
  // A harmless pre script keeps the step, and is recorded with it.
  const harmlessPre = project(t, { 'package.json': pkg({ ...scripts, pretest: 'npm run build' }), 'package-lock.json': '{}', 'tsconfig.json': '{}', '.gitignore': 'node_modules/\n',
    'node_modules/npm/package.json': JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }), 'node_modules/npm/bin/npm-cli.js': '' });
  for (const n of [2, 3]) {
    const r = apply(harmlessPre, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.equal(commit(harmlessPre, n).status, 0);
  }
  const harmlessCheck = fs.readFileSync(path.join(harmlessPre, 'scripts', 'check.mjs'), 'utf8');
  assert.match(harmlessCheck, /"run",\s*"test"/);
  assert.match(harmlessCheck, /"pretest":\s*"npm run build"/);
  assert.match(apply(harmlessPre, 3).stdout, /nessuna modifica/, 'recording again keeps it');

  // Without the protection in harness.json (a repo set up before), S3 does not write `<manager> run` steps.
  const old = project(t, { 'package.json': pkg(scripts), 'package-lock.json': '{}', 'tsconfig.json': '{}', '.gitignore': 'node_modules/\n',
    '.claude/harness.json': JSON.stringify(validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', 'harness.node-ts.json'), 'utf8')))),
    'node_modules/npm/package.json': JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }), 'node_modules/npm/bin/npm-cli.js': '' });
  const s3 = apply(old, 3);
  assert.equal(s3.status, 0, s3.stderr);
  assert.doesNotMatch(fs.readFileSync(path.join(old, 'scripts', 'check.mjs'), 'utf8'), /"npm"/);
  assert.match(s3.stdout, /\.npmrc/);
  // No `<manager> run` step without scripts to run: nothing to protect.
  const plain = project(t, NODE_REPO);
  assert.equal(apply(plain, 2).status, 0);
  assert.ok(!protectionRules(validateConfig(JSON.parse(fs.readFileSync(path.join(plain, '.claude', 'harness.json'), 'utf8')))).some((r) => globMatch(r.glob, '.npmrc')));
});

// Field test B4 (decision of 2026-11-21): on Windows npm and corepack's managers are .cmd shims, so the check fell
// back to generic steps without the repo's flags. A script of one plain command, with no pre or post script, now runs
// from the JS file of a declared dependency's bin, without a shell. Anything a shell would read keeps the generic step.
test('setup: a script is simple only as one plain command with no pre or post script', () => {
  for (const text of ['vitest run', 'eslint . --max-warnings 0', '  tsc --noEmit -p tsconfig.app.json  ', 'vitest\trun', 'jest --ci --config=jest.config.js',
    'vue-tsc -b --noEmit', 'node_modules_tool src/a,b @scope/x:y +1']) {
    assert.ok(simpleScript({ test: text }, 'test'), JSON.stringify(text));
  }
  for (const text of ['vitest run && echo ok', 'vitest || true', 'a; b', 'vitest | tee out', 'vitest &', 'vitest > out.txt', 'vitest < in', 'vitest 2>&1',
    'vitest $(echo run)', 'vitest `echo run`', 'NODE_ENV=test vitest', 'vitest --dir $HOME', 'vitest %CD%', 'vitest "run"', "vitest 'run'", 'vitest run\\ x',
    'vitest src/**/*.ts', 'vitest ~/x', 'vitest run # comment', 'vitest {a,b}', 'vitest run\nexit 0', './node_modules/.bin/vitest', '-x', 'C:\\tools\\x.exe', '', '   ',
    'vitest (run)', 'vitest !x', 'vitest [ab]', 'vitest ?']) {
    assert.equal(simpleScript({ test: text }, 'test'), null, JSON.stringify(text));
  }
  assert.equal(simpleScript({ test: 'vitest run', pretest: 'tsc' }, 'test'), null, 'a pre script');
  assert.equal(simpleScript({ test: 'vitest run', posttest: 'echo done' }, 'test'), null, 'a post script');
  assert.deepEqual(simpleScript({ test: 'vitest run', pretypecheck: 'x', prelint: 'y' }, 'test'), ['vitest', 'run'], 'pre scripts of other names do not count');
  assert.equal(simpleScript({ 'format:check': 'prettier --check .', 'preformat:check': 'x' }, 'format:check'), null);
  assert.equal(simpleScript({}, 'test'), null);
  assert.equal(simpleScript(undefined, 'test'), null);

  // Security review M-B4-1: a plain text can still start the manager (which reads .npmrc) or a shell through its bin.
  for (const text of ['turbo run test', 'cross-env CI=1 eslint .', 'npm test', 'npx vitest', 'pnpm run lint', 'pnpx x', 'yarn test', 'bun test', 'bunx x', 'corepack pnpm test',
    'nx run-many -t test', 'lerna run test', 'npm-run-all lint test', 'run-s lint test', 'run-p lint test', 'concurrently a b', 'cross-env-shell CI=1 x',
    'dotenv -- vitest', 'dotenv-cli vitest', 'env-cmd vitest', 'wireit', 'Turbo run test']) {
    assert.equal(simpleScript({ test: text }, 'test'), null, JSON.stringify(text));
  }
});

test('setup: a bin resolves only through a declared dependency\'s "bin", to a JS file inside its folder', (t) => {
  const root = tempDir(t);
  const pkg = (deps) => write(root, 'package.json', JSON.stringify({ name: 'demo', dependencies: deps.dependencies, devDependencies: deps.devDependencies }));
  const dep = (name, manifest, files = {}) => {
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, ...manifest }));
    for (const [rel, content] of Object.entries(files)) write(root, `node_modules/${name}/${rel}`, content);
  };
  const JS = '#!/usr/bin/env node\nconsole.log(1);\n';
  dep('vitest', { bin: { vitest: 'vitest.mjs' } }, { 'vitest.mjs': JS });
  dep('typescript', { bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' } }, { 'bin/tsc': JS, 'bin/tsserver': 'console.log(1);\n' });
  dep('@scope/lint-cli', { bin: 'cli.js' }, { 'cli.js': 'console.log(1);\n' });
  dep('undeclared', { bin: { undeclared: 'u.js' } }, { 'u.js': JS });
  dep('escape', { bin: { escape: '../vitest/vitest.mjs' } });
  dep('missing', { bin: { missing: 'gone.js' } });
  dep('shim', { bin: { shim: 'shim.cmd', bash: 'run.sh', plain: 'plain', flagged: 'flagged' } }, { 'shim.cmd': '@echo off\n', 'run.sh': 'echo\n', plain: 'console.log(1);\n', flagged: '#!/usr/bin/env -S node --no-warnings\n' });
  dep('twin-a', { bin: { twin: 'a.js' } }, { 'a.js': JS });
  dep('twin-b', { bin: { twin: 'b.js' } }, { 'b.js': JS });
  pkg({ dependencies: { vitest: '1', '@scope/lint-cli': '1' }, devDependencies: { typescript: '5', escape: '1', missing: '1', shim: '1', 'twin-a': '1', 'twin-b': '1' } });
  const bin = (name) => declaredBin(repoFacts(root), name);

  assert.equal(bin('vitest'), 'node_modules/vitest/vitest.mjs', 'object bin, .mjs');
  assert.equal(bin('tsc'), 'node_modules/typescript/bin/tsc', 'no extension, node shebang');
  assert.equal(bin('lint-cli'), 'node_modules/@scope/lint-cli/cli.js', 'string bin, named after the package without its scope');
  assert.equal(bin('scope'), null);
  assert.equal(bin('tsserver'), null, 'no extension and no shebang: not known to be JavaScript');
  assert.equal(bin('undeclared'), null, 'installed but not declared');
  assert.equal(bin('escape'), null, 'a bin outside its package');
  assert.equal(bin('missing'), null, 'a missing file');
  for (const name of ['shim', 'bash', 'plain', 'flagged']) assert.equal(bin(name), null, `${name}: not a plain JS file`);
  assert.equal(bin('twin'), null, 'two declared packages with the same bin: not ours to choose');
  assert.equal(bin('constructor'), null);

  // Links: a package folder linked elsewhere (pnpm) is fine; a bin that leaves the package through a link is not.
  const store = tempDir(t);
  write(store, 'linked/package.json', JSON.stringify({ name: 'linked', bin: { linked: 'cli.js' } }));
  write(store, 'linked/cli.js', JS);
  write(store, 'outside/cli.js', JS);
  fs.symlinkSync(path.join(store, 'linked'), path.join(root, 'node_modules', 'linked'), 'junction');
  dep('leaky', { bin: { leaky: 'lib/cli.js' } });
  fs.symlinkSync(path.join(store, 'outside'), path.join(root, 'node_modules', 'leaky', 'lib'), 'junction');
  pkg({ devDependencies: { linked: '1', leaky: '1' } });
  assert.equal(bin('linked'), 'node_modules/linked/cli.js', 'a linked package folder');
  assert.equal(bin('leaky'), null, 'a bin that leaves its package through a link');
});

// Security review L1 holds on the JS-file path too: a simple script that rewrites files or waits is never a step.
test('setup: without a manager, a simple script becomes a JS-file step; one that rewrites or waits does not', (t) => {
  const repo = (test) => {
    const root = tempDir(t);
    write(root, 'package.json', JSON.stringify({ name: 'demo', scripts: { test }, devDependencies: { vitest: '3' } }));
    write(root, 'package-lock.json', '{}');
    write(root, 'node_modules/vitest/package.json', JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
    write(root, 'node_modules/vitest/vitest.mjs', '#!/usr/bin/env node\n');
    return root;
  };
  const savedPath = process.env.PATH;
  process.env.PATH = ''; // npm does not start here, on any platform
  try {
    const own = buildSteps(repoFacts(repo('vitest run')), ['node-ts'], true);
    assert.deepEqual(own.steps.find((s) => s.name === 'test'), { name: 'test', argv: ['node', 'node_modules/vitest/vitest.mjs', 'run'], script: 'test',
      scripts: { pretest: null, test: 'vitest run', posttest: null } });
    // Security review M-B4-1: the bin can still start the manager, which reads .npmrc: without its protection, no step.
    const unprotected = buildSteps(repoFacts(repo('vitest run')), ['node-ts'], false);
    assert.deepEqual(unprotected.steps.find((s) => s.name === 'test').argv, ['vitest', 'run']);
    assert.ok(unprotected.notes.some((n) => /\.npmrc/.test(n)), unprotected.notes.join('\n'));
    for (const text of ['vitest run -w', 'vitest --watch', 'vitest run -u', 'vitest --update']) {
      assert.deepEqual(buildSteps(repoFacts(repo(text)), ['node-ts'], true).steps.find((s) => s.name === 'test').argv, ['vitest', 'run'], text);
    }
  } finally {
    process.env.PATH = savedPath;
  }
});

// Field test: a Claude Code plugin marketplace with no package.json, whose only tests were node:test files run by
// hand. S3 found no runner and wrote an empty check, red on every Stop.
const NODE_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('one', () => assert.equal(1, 1));\n";

test('setup: without a package.json test script, node:test files under node --test\'s default names give a node --test step', (t) => {
  const repo = project(t, { 'plugin/tests/a.test.mjs': NODE_TEST });
  assert.equal(apply(repo, 2, '--profile', 'node-ts', '--ci', 'github').status, 0);
  assert.equal(commit(repo, 2).status, 0);
  const s3 = apply(repo, 3);
  assert.equal(s3.status, 0, s3.stderr);
  assert.doesNotMatch(s3.stdout, /nessun test runner/, s3.stdout);
  assert.ok(fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8').includes('{"name":"test","argv":["node","--test"]}'));
  // A bare `node --test` that finds no file exits 0: a red test proves the step runs the repo's tests. Without the
  // NODE_TEST_CONTEXT of the runner around this test, which makes a nested `node --test` run nothing.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const runCheck = () => spawnSync(process.execPath, [path.join(repo, 'scripts', 'check.mjs')], { cwd: repo, env, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const green = runCheck();
  assert.equal(green.status, 0, green.stdout);
  write(repo, 'plugin/tests/b.test.mjs', NODE_TEST.replace('assert.equal(1, 1)', 'assert.equal(1, 2)'));
  const red = runCheck();
  assert.equal(red.status, 1, red.stdout);
  assert.match(red.stdout, /^::check:: test ROSSO/m, red.stdout);

  const testStep = (files) => buildSteps(repoFacts(project(t, files)), ['node-ts']).steps.find((s) => s.name === 'test')?.argv.join(' ');
  for (const rel of ['a.test.js', 'src/b-test.cjs', 'c_test.mjs', 'test-d.mjs', 'pkg/test.js', 'test/helpers/e.mjs']) {
    assert.equal(testStep({ [rel]: NODE_TEST }), 'node --test', rel);
  }
  // Only names node --test collects by default, and only node:test files: anything else would run no test.
  for (const [rel, content] of [['a.spec.mjs', NODE_TEST], ['__tests__/a.mjs', NODE_TEST], ['a.test.ts', NODE_TEST], ['a.test.js', "test('x', () => expect(1).toBe(1));\n"],
    ['node_modules/x/a.test.mjs', NODE_TEST], ['.hidden/a.test.mjs', NODE_TEST]]) {
    assert.equal(testStep({ [rel]: content }), undefined, rel);
  }
  // Security review MEDIUM-1: node:test counts only as a module specifier, never as a string in a comment.
  assert.equal(testStep({ 'a.test.mjs': "// these tests will move to 'node:test'\nconsole.log('smoke');\n" }), undefined, 'a comment');
  for (const text of ["import 'node:test';\n", 'import { test } from "node:test";\n', "const { test } = require('node:test');\n", "const { test } = await import( 'node:test' );\n"]) {
    assert.equal(testStep({ 'a.test.mjs': text }), 'node --test', text);
  }
  // The step runs every file with a test's name: S3 names those that do not load node:test (how many, the first 10).
  const notesOf = (files) => buildSteps(repoFacts(project(t, files)), ['node-ts']).notes.join('\n');
  const smoke = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`scripts/smoke${i}-test.js`, 'console.log(1);\n']));
  const many = notesOf({ 'a.test.mjs': NODE_TEST, ...smoke });
  assert.match(many, /node --test esegue anche 12 file che non caricano node:test/, many);
  assert.equal((many.match(/scripts\/smoke\d+-test\.js/g) ?? []).length, 10, many);
  const byScript = notesOf({ 'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }), 'scripts/smoke-test.js': 'console.log(1);\n' });
  assert.match(byScript, /1 file[^\n]*"scripts\/smoke-test\.js"/, 'the step a node --test script gives runs them too');
  assert.doesNotMatch(notesOf({ 'a.test.mjs': NODE_TEST }), /non caricano node:test/);
  // Security review LOW-MEDIUM-1: only tracked files count. An ignored one is not in a clone or in CI, where a bare
  // `node --test` would find nothing and exit 0.
  assert.equal(testStep({ '.gitignore': 'local/\n', 'local/a.test.mjs': NODE_TEST }), undefined, 'a file git ignores');
  assert.equal(testStep({ 'a.test.mjs': NODE_TEST }), 'node --test', 'a tracked file');
  assert.equal(buildSteps(repoFacts(tempDir(t)), ['node-ts']).steps.find((s) => s.name === 'test'), undefined, 'no git repository, no tracked file');
  assert.equal(testStep({ 'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'echo "Error: no test specified" && exit 1' } }), 'a.test.mjs': NODE_TEST }), 'node --test', 'npm init\'s placeholder is no test script');
  assert.equal(testStep({ 'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'tape a.test.mjs' } }), 'a.test.mjs': NODE_TEST }), undefined, 'the repo\'s own test script decides');
});

// Security review LOW-1: each of these made `node --test` exit 0 with a failing test. The check takes NODE_TEST_CONTEXT
// out of its steps' environment, and does not start a Node step under a NODE_OPTIONS that preloads code or steers the
// test runner; NODE_OPTIONS with other options (memory, certificates) still runs.
test('check.mjs: NODE_TEST_CONTEXT never reaches a step; a NODE_OPTIONS that steers node keeps the Node steps red without running', (t) => {
  const repo = tempDir(t);
  write(repo, '.claude/hooks/lib.mjs', fs.readFileSync(path.join(ASSETS, 'claude', 'hooks', 'lib.mjs'), 'utf8'));
  write(repo, 'scripts/check.mjs', fs.readFileSync(path.join(ASSETS, 'scripts', 'check.mjs'), 'utf8').replace('/* @steps */ []', '/* @steps */ [{ "name": "test", "argv": ["node", "--test"] }]'));
  write(repo, 'pre.cjs', "if (process.execArgv.includes('--test')) process.exit(0);\n");
  const run = (extra) => {
    const env = { ...process.env, ...extra };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    Object.assign(env, extra);
    return spawnSync(process.execPath, [path.join(repo, 'scripts', 'check.mjs')], { cwd: repo, env, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  write(repo, 'a.test.mjs', NODE_TEST.replace('assert.equal(1, 1)', 'assert.equal(1, 2)'));
  assert.equal(run({}).status, 1, 'the failing test makes the check red');
  for (const extra of [{ NODE_TEST_CONTEXT: 'x' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const r = run(extra);
    assert.equal(r.status, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
    assert.match(r.stdout, /^::check:: test ROSSO \(exit 1\)/m);
  }
  write(repo, 'a.test.mjs', NODE_TEST);
  assert.equal(run({}).status, 0, 'a passing test makes it green');
  assert.equal(run({ NODE_OPTIONS: '--max-old-space-size=512' }).status, 0, 'other options still run');
  for (const options of ['--test-skip-pattern=fail', '--test-only', '--require ./pre.cjs', '-r ./pre.cjs', '--import=./pre.cjs', '--max-old-space-size=512 --experimental-loader ./pre.cjs', '--test_only', '"--require" ./pre.cjs', '--experimental_loader ./pre.cjs']) {
    const r = run({ NODE_OPTIONS: options });
    assert.equal(r.status, 1, `${options}: ${r.stdout}`);
    assert.match(r.stdout, /^::check:: test ROSSO \(NODE_OPTIONS contiene --?[\w-]+[^\n]*toglila/m, `${options}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /# tests|ℹ tests|tests 1/, `${options}: the step ran`);
  }
});

// Field test: the empty check written before the repo had tests stayed empty on every S3 run; only deleting it helped.
test('setup: S3 generates again a check with no steps, with the same protection as the first time; a person\'s steps stay', (t) => {
  const repo = project(t, { 'README.md': '# demo\n' });
  for (const n of [2, 3]) {
    assert.equal(apply(repo, n, ...(n === 2 ? ['--profile', 'node-ts', '--ci', 'github'] : [])).status, 0);
    assert.equal(commit(repo, n).status, 0);
  }
  const checkFile = path.join(repo, 'scripts', 'check.mjs');
  assert.match(fs.readFileSync(checkFile, 'utf8'), /\/\* @steps \*\/ \[\n\n\];/, 'no step yet');
  // harness.json, written without a package.json, does not protect .npmrc: the test script stays out.
  write(repo, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test tests/' } }));
  write(repo, 'tests/a.test.mjs', NODE_TEST);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'tests');
  const again = apply(repo, 3);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^~ aggiornato {2}scripts\/check\.mjs$/m, again.stdout);
  assert.match(again.stdout, /\.npmrc/, 'the note says why the repo\'s script stays out');
  const text = fs.readFileSync(checkFile, 'utf8');
  // No repo script runs without the manager's configuration protected: the generic step only.
  assert.ok(text.includes('/* @steps */ [\n  {"name":"test","argv":["node","--test"]},\n];'), text);
  assert.equal(commit(repo, 3).status, 0);
  // Security review LOW-2: without the runner's NODE_TEST_CONTEXT, and with a red test, so that green means tests ran.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const runCheck = () => spawnSync(process.execPath, [checkFile], { cwd: repo, env, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(runCheck().status, 0);
  write(repo, 'tests/b.test.mjs', NODE_TEST.replace('assert.equal(1, 1)', 'assert.equal(1, 2)'));
  assert.equal(runCheck().status, 1);
  fs.rmSync(path.join(repo, 'tests', 'b.test.mjs'));
  assert.match(apply(repo, 3).stdout, /nessuna modifica/);
  // A list a person wrote is never replaced.
  fs.writeFileSync(checkFile, text.replace('{"name":"test","argv":["node","--test"]}', '{"name":"unit","argv":["node","--test","tests/*.test.mjs"]}'));
  git(repo, 'commit', '-q', '-am', 'own steps');
  assert.match(apply(repo, 3).stdout, /nessuna modifica/);

  // With the manager's configuration protected (a person added the rule), the empty check gets the repo's script.
  const own = project(t, { 'README.md': '# demo\n' });
  for (const n of [2, 3]) {
    assert.equal(apply(own, n, ...(n === 2 ? ['--profile', 'node-ts', '--ci', 'github'] : [])).status, 0);
    assert.equal(commit(own, n).status, 0);
  }
  const harnessJson = path.join(own, '.claude', 'harness.json');
  const config = JSON.parse(fs.readFileSync(harnessJson, 'utf8'));
  config.protected.push(MANAGER_CONFIG_RULE);
  fs.writeFileSync(harnessJson, `${JSON.stringify(config, null, 2)}\n`);
  write(own, '.gitignore', 'node_modules/\n');
  // npm as a package of the repo: it starts without a shell on every platform.
  write(own, 'node_modules/npm/package.json', JSON.stringify({ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }));
  write(own, 'node_modules/npm/bin/npm-cli.js', '');
  write(own, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  write(own, 'tests/a.test.mjs', NODE_TEST);
  git(own, 'add', '-A');
  git(own, 'commit', '-q', '-m', 'protect .npmrc, add tests');
  const regenerated = apply(own, 3);
  assert.equal(regenerated.status, 0, regenerated.stderr);
  assert.match(regenerated.stdout, /^~ aggiornato {2}scripts\/check\.mjs$/m, regenerated.stdout);
  assert.ok(fs.readFileSync(path.join(own, 'scripts', 'check.mjs'), 'utf8')
    .includes('/* @steps */ [\n  {"name":"test","argv":["npm","run","test"],"scripts":{"pretest":null,"test":"node --test","posttest":null}},\n];'));
});

test('setup: on Windows a simple script runs from its bin\'s JS file without a shell, and a changed script is red without running', { skip: !WIN && 'the managers start without a shell here' }, (t) => {
  const pkg = (scripts) => `${JSON.stringify({ name: 'demo', scripts, devDependencies: { fakebin: '1' } }, null, 2)}\n`;
  const scripts = { test: 'fakebin run --flag', lint: 'fakebin lint && fakebin fmt' };
  const repo = project(t, {
    'package.json': pkg(scripts),
    'package-lock.json': '{}',
    '.gitignore': 'node_modules/\n',
    'node_modules/fakebin/package.json': JSON.stringify({ name: 'fakebin', bin: { fakebin: 'cli.js' } }),
    // Logs its arguments and its parent: the check itself when nothing (npm, a shell) stands in between.
    'node_modules/fakebin/cli.js': "#!/usr/bin/env node\nrequire('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.log'), JSON.stringify({ args: process.argv.slice(2), ppid: process.ppid }) + '\\n');\n",
  });
  if (resolveProgram('npm', repo)) return t.skip('npm starts without a shell on this machine');
  const calls = path.join(repo, 'node_modules', 'fakebin', 'calls.log');
  const check = () => {
    fs.rmSync(calls, { force: true });
    const r = spawnSync(process.execPath, [path.join(repo, 'scripts', 'check.mjs')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ...r, ran: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [] };
  };
  const s2 = apply(repo, 2);
  assert.equal(s2.status, 0, s2.stderr);
  assert.equal(commit(repo, 2).status, 0);
  const rules = protectionRules(validateConfig(JSON.parse(fs.readFileSync(path.join(repo, '.claude', 'harness.json'), 'utf8'))));
  // Security review M-B4-1: the step runs no manager, but its bin could start one, and that one reads .npmrc.
  assert.ok(rules.some((r) => globMatch(r.glob, '.npmrc')), '.npmrc is protected');
  const s3 = apply(repo, 3);
  assert.equal(s3.status, 0, s3.stderr);
  assert.match(s3.stdout, /\(test\) girano dal file JS[^\n]*npm_\*[^\n]*node_modules\/\.bin/, s3.stdout);
  assert.match(s3.stdout, /\(lint\) restano fuori/, s3.stdout);
  assert.equal(commit(repo, 3).status, 0);
  assert.ok(fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8').includes(JSON.stringify({ name: 'test', argv: ['node', 'node_modules/fakebin/cli.js', 'run', '--flag'], script: 'test',
    scripts: { pretest: null, test: 'fakebin run --flag', posttest: null } })));

  const green = check();
  assert.equal(green.status, 0, green.stdout);
  assert.deepEqual(green.ran, [{ args: ['run', '--flag'], ppid: green.pid }], 'run once, as a direct child of the check');

  // The agent's edits, uncommitted as the Stop sees them, then committed as CI sees them.
  for (const [weakened, named] of [[{ ...scripts, test: 'fakebin run' }, '"test"'], [{ ...scripts, pretest: 'exit 0' }, '"pretest"']]) {
    write(repo, 'package.json', pkg(weakened));
    for (const committed of [false, true]) {
      if (committed) assert.equal(git(repo, 'commit', '-q', '-am', 'weaken').status, 0);
      const red = check();
      assert.equal(red.status, 1, red.stdout);
      assert.match(red.stdout, new RegExp(`^::check:: test ROSSO \\([^\\n]*${named}[^\\n]*setup 3`, 'm'), red.stdout);
      assert.deepEqual(red.ran, [], 'the changed script ran');
    }
    write(repo, 'package.json', pkg(scripts));
    assert.equal(git(repo, 'commit', '-q', '-am', 'restore').status, 0);
  }

  // The way back: S3 builds the step again from the committed text. A script that is no longer simple stops S3.
  write(repo, 'package.json', pkg({ ...scripts, test: 'fakebin run --reporter=dot' }));
  git(repo, 'commit', '-q', '-am', 'reporter');
  const again = apply(repo, 3);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(commit(repo, 3).status, 0);
  const rerun = check();
  assert.equal(rerun.status, 0, rerun.stdout);
  assert.deepEqual(rerun.ran.map((c) => c.args), [['run', '--reporter=dot']]);
  // Security review L-B4-2: recording again keeps the L1 filter on this path too.
  write(repo, 'package.json', pkg({ ...scripts, test: 'fakebin run --watch' }));
  git(repo, 'commit', '-q', '-am', 'watch');
  const waits = apply(repo, 3);
  assert.equal(waits.status, 1, waits.stdout);
  assert.match(waits.stderr + waits.stdout, /"test"[^\n]*ora riscrive file o attende modifiche/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');
  write(repo, 'package.json', pkg({ ...scripts, test: 'fakebin run || exit 0' }));
  git(repo, 'commit', '-q', '-am', 'shell');
  const refused = apply(repo, 3);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr + refused.stdout, /non è più un solo comando semplice/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');
  assert.equal(check().status, 1, 'the check stays red until a person deals with it');

  // Third security review M1: a JS-file step's tool can start the manager, so recording it again without the
  // manager-config rule in harness.json (an older version, or a person's change) is refused, not left to LAUNCHERS.
  write(repo, 'package.json', pkg({ ...scripts, test: 'fakebin run --reporter=dot' }));
  const harnessJson = path.join(repo, '.claude', 'harness.json');
  const stripped = JSON.parse(fs.readFileSync(harnessJson, 'utf8'));
  stripped.protected = stripped.protected.filter((rule) => !JSON.stringify(rule).includes('npmrc'));
  fs.writeFileSync(harnessJson, `${JSON.stringify(stripped, null, 2)}\n`);
  git(repo, 'commit', '-q', '-am', 'an older harness.json');
  const unprotected = apply(repo, 3);
  assert.equal(unprotected.status, 1, unprotected.stdout);
  assert.match(unprotected.stderr + unprotected.stdout, /non protegge[^\n]*\.npmrc[^\n]*non li registro di nuovo/);
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'the refused layer wrote nothing');
});

// Field test B3: harness.json, written by JSON.stringify, and the reviewer's command, with double quotes, made
// `prettier --check .` red in a repo whose Prettier covers .claude/, and verify compares those bytes with the
// plugin's, so they cannot be reformatted. The layer that writes them puts them in .prettierignore, once.
test('setup: with Prettier, the files the harness writes in its own format go in .prettierignore, once', (t) => {
  const repo = project(t, { ...NODE_REPO, '.prettierignore': '/*\r\n!/.claude/\r\n' });
  for (const n of [2, 3, 4, 8, 10]) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    if (n === 2) assert.match(r.stdout, /^~ aggiornato {2}\.prettierignore$/m);
    if (n === 2) assert.match(r.stdout, /^! \.prettierignore \(file protetto\)[^\n]*\/\.claude\/harness\.json/m);
    assert.equal(commit(repo, n).status, 0, `S${n} commit`);
  }
  const text = fs.readFileSync(path.join(repo, '.prettierignore'), 'utf8');
  assert.doesNotMatch(text, /[^\r]\n/, 'the CRLF line endings are kept');
  const lines = text.split('\r\n').filter(Boolean);
  assert.deepEqual(lines.slice(0, 2), ['/*', '!/.claude/'], 'appended after the negation, so the new lines win');
  for (const rel of ['.claude/harness.json', '.claude/hooks/lib.mjs', 'scripts/check.mjs', '.claude/settings.json', '.claude/hooks/guard.mjs',
    '.claude/commands/adversarial-review.md', '.claude/agents/adversarial-reviewer.md', '.claude/hooks/weakening.mjs', '.claude/harness-status.json',
    // Field test v0.2.1: no extension, but Prettier reads the node shebang and parses the git hook as JavaScript.
    '.claude/hooks/pre-commit.mjs', '.githooks/pre-commit']) assert.ok(lines.includes(`/${rel}`), rel);
  assert.equal(new Set(lines).size, lines.length, 'no line twice');
  assert.ok(!lines.some((l) => /AGENTS|harness-log|workflows/.test(l)), 'files the repo adapts stay under Prettier');
  assert.match(apply(repo, 10).stdout, /nessuna modifica/);

  // Security review L7: a check.mjs the repo wrote, which S3 keeps, stays the repo's to format.
  const own = project(t, { ...NODE_REPO, 'scripts/check.mjs': "console.log('::check:: VERDE · 1 passi');\n" });
  for (const n of [2, 3]) {
    assert.equal(apply(own, n).status, 0, `S${n}`);
    commit(own, n);
  }
  const ownIgnore = fs.readFileSync(path.join(own, '.prettierignore'), 'utf8');
  assert.ok(!ownIgnore.includes('/scripts/check.mjs'), ownIgnore);
  assert.ok(ownIgnore.includes('/.claude/hooks/lib.mjs'), ownIgnore);

  const plain = project(t, { 'package.json': JSON.stringify({ name: 'demo' }), 'package-lock.json': '{}' });
  assert.equal(apply(plain, 2).status, 0);
  assert.ok(!fs.existsSync(path.join(plain, '.prettierignore')), 'no Prettier, no .prettierignore');
});

// Field test B9: S1 and S11 keep an existing AGENTS.md as it is, stale lines of another harness included. They still
// keep it, but name the lines: a command of that harness, a hook file that does not exist.
test('setup: S1 and S11 name the AGENTS.md lines of another harness and leave the file as it is', (t) => {
  const agents = '# AGENTS.md\n\nLo Stop lancia `.claude/hooks/check-all.mjs` e poi `pnpm check`.\n\n## Quando sbagli\n\nProcedura completa: `/ai-native-harness:learn`.\n';
  const repo = project(t, { ...NODE_REPO, 'AGENTS.md': agents });
  const s1 = apply(repo, 1);
  assert.equal(s1.status, 0, s1.stderr);
  assert.match(s1.stdout, /^! AGENTS\.md[^\n]*riga 3: \.claude\/hooks\/check-all\.mjs[^\n]*riga 7: \/ai-native-harness:learn/m);
  assert.equal(commit(repo, 1).status, 0);
  const s11 = apply(repo, 11);
  assert.equal(s11.status, 0, s11.stderr);
  assert.match(s11.stdout, /^! AGENTS\.md[^\n]*riga 7: \/ai-native-harness:learn/m);
  assert.doesNotMatch(s11.stdout, /check-all/, 'S11 names only the lines of «Quando sbagli»');
  assert.equal(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8'), agents, 'never rewritten');
});

// Field test B1: .claude/ in a shared .git/info/exclude. The harness files must be tracked: an ignored path is
// staged with -f (and keeps its executable bit), and a file a broken run left on disk but untracked is staged again.
test('setup: harness files ignored by info/exclude are still staged, executable bit included; a re-run stages leftovers', (t) => {
  const repo = project(t, NODE_REPO);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '.claude/\n.githooks/\n');
  for (const n of [2, 3, 8]) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    if (n !== 3) assert.match(r.stdout, /ignorat/, `S${n} says the files are ignored and staged anyway`);
    assert.equal(commit(repo, n).status, 0, `S${n} left nothing to commit`);
  }
  const tracked = git(repo, 'ls-files').stdout.split('\n');
  for (const rel of ['.claude/harness.json', '.claude/hooks/lib.mjs', '.claude/hooks/pre-commit.mjs']) assert.ok(tracked.includes(rel), rel);
  assert.match(git(repo, 'ls-files', '-s', '.githooks/pre-commit').stdout, /^100755 /, 'pre-commit must be executable');

  // Field test B11: a tracked file the layer changes (.claude/settings.json from S5 on) under an excluded folder made a
  // plain `git add` exit 1, so the layer lost its report. Field test B12: check-ignore reported the folder rule of
  // info/exclude, not the .gitignore line, so S6 appended the local-settings line again on every run.
  for (const n of [4, 5, 6, 7, 6]) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /git add non è riuscito/);
    commit(repo, n);
  }
  assert.equal(git(repo, 'status', '--porcelain').stdout, '', 'every layer staged what it changed');
  const ignoreLines = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.equal(ignoreLines.filter((l) => l === '.claude/settings.local.json').length, 1, 'S6 adds the line once');

  // What the old script left behind: written, ignored, never staged. The re-run must not call it "invariato".
  const leftover = project(t, NODE_REPO);
  fs.appendFileSync(path.join(leftover, '.git', 'info', 'exclude'), '.claude/\n');
  write(leftover, '.claude/hooks/lib.mjs', fs.readFileSync(path.join(ASSETS, 'claude', 'hooks', 'lib.mjs'), 'utf8'));
  const r = apply(leftover, 2);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\.claude\/hooks\/lib\.mjs/);
  assert.equal(git(leftover, 'ls-files', '.claude/hooks/lib.mjs').stdout.trim(), '.claude/hooks/lib.mjs', 'the leftover is staged');
  assert.match(r.stdout, /commit: /);
});

// Security review H2 (B1): `git add -f` staged every file of the layer, also a repo file that git ignores on purpose.
// A private CLAUDE.md in .git/info/exclude got the @AGENTS.md line and went into the index; a harness.json with
// check.file ".env" made S3 stage an ignored .env. Now -f is only for the harness's own files and those the run
// creates; an existing ignored file of the repo stops the layer before anything is written.
test('setup: a repo file that git ignores is never edited nor force-staged; nothing is written', (t) => {
  const repo = project(t, NODE_REPO);
  const notes = '# my private notes\nclient: ACME, phone 555-0100\n';
  write(repo, 'CLAUDE.md', notes);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'CLAUDE.md\n');
  const r = apply(repo, 1);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /CLAUDE\.md[^\n]*ignora/);
  assert.equal(fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8'), notes, 'CLAUDE.md untouched');
  assert.ok(!fs.existsSync(path.join(repo, 'AGENTS.md')), 'nothing written before the refusal');
  assert.equal(git(repo, 'diff', '--cached', '--name-only').stdout, '', 'nothing staged');
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all').stdout, '');

  // A harness.json that names a secret as the check file is refused, and the ignored .env never reaches the index.
  const hostile = project(t, { ...NODE_REPO, '.gitignore': '.env\n' });
  write(hostile, '.env', 'API_KEY=x\n');
  assert.equal(apply(hostile, 2).status, 0);
  const configFile = path.join(hostile, '.claude', 'harness.json');
  fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace('"file": "scripts/check.mjs"', '"file": ".env"'));
  git(hostile, 'add', '-A');
  assert.equal(commit(hostile, 2).status, 0);
  const s3 = apply(hostile, 3);
  assert.equal(s3.status, 1, s3.stdout);
  assert.match(s3.stderr, /check\.file/);
  assert.equal(git(hostile, 'ls-files', '.env').stdout, '', '.env is not tracked');
  assert.equal(fs.readFileSync(path.join(hostile, '.env'), 'utf8'), 'API_KEY=x\n');

  // A file of the layer that a broken run left on disk, ignored and untracked, and that is not one the harness owns:
  // the layer says what to do instead of forcing it in.
  const leftover = project(t, NODE_REPO);
  fs.appendFileSync(path.join(leftover, '.git', 'info', 'exclude'), '.claude/harness.json\n');
  write(leftover, '.claude/harness.json', S6_READY['.claude/harness.json']);
  const s2 = apply(leftover, 2);
  assert.equal(s2.status, 1, s2.stdout);
  assert.match(s2.stderr, /\.claude\/harness\.json[^\n]*ignora[\s\S]*git add -f/);
  assert.equal(git(leftover, 'status', '--porcelain', '--untracked-files=all').stdout, '');
});

test('setup: no file with a secret\'s name is ever written or staged', () => {
  for (const rel of ['.env', 'scripts/.env.local', '.envrc', 'server.key', 'certs/a.pem', 'id_rsa', 'id_ed25519.bak', '.ENV', '.dev.vars', 'workers/api/.dev.vars.production']) assert.ok(isSecretPath(rel), rel);
  for (const rel of ['scripts/check.mjs', '.env.example', '.claude/settings.json', '.gitignore', 'AGENTS.md', 'id_rsa.pub', '.dev.vars.example', '.devcontainer.json']) assert.ok(!isSecretPath(rel), rel);
});

// Field test: a repo with no package.json got `npm install` in its CI and an npm entry in Dependabot.
test('setup: without a package.json S9 installs no Node dependencies and Dependabot has no npm entry', (t) => {
  const repo = project(t, { 'tests/a.test.mjs': NODE_TEST });
  for (const n of [2, 3, 9]) {
    const r = apply(repo, n, ...(n === 2 ? ['--profile', 'node-ts', '--ci', 'github,gitlab'] : []));
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    assert.equal(commit(repo, n).status, 0);
  }
  const workflow = fs.readFileSync(path.join(repo, '.github', 'workflows', 'harness.yml'), 'utf8');
  assert.match(workflow, /uses: actions\/setup-node@[0-9a-f]{40}/, 'the check still needs node');
  assert.doesNotMatch(workflow, /Install Node dependencies|\bnpm\b/);
  const dependabot = fs.readFileSync(path.join(repo, '.github', 'dependabot.yml'), 'utf8');
  assert.match(dependabot, /package-ecosystem: github-actions/);
  assert.doesNotMatch(dependabot, /\bnpm\b/);
  const gitlab = fs.readFileSync(path.join(repo, '.gitlab-ci.yml'), 'utf8');
  assert.match(gitlab, /\n {2}script:\n {4}- node scripts\/check\.mjs\n/, 'the check job runs the check, with no install line before it');
  assert.doesNotMatch(gitlab.split('\nweakening:')[0], /\bnpm\b/);
});

test('setup: a Python-only repo gets check.py and never a Node command', (t) => {
  const repo = project(t, { 'pyproject.toml': '[project]\nname = "demo"\n[dependency-groups]\ndev = ["ruff", "pytest", "mypy"]\n', '.gitlab-ci.yml.keep': '' });
  for (const n of [2, 3]) {
    assert.equal(apply(repo, n, ...(n === 2 ? ['--ci', 'gitlab'] : [])).status, 0);
    commit(repo, n);
  }
  const configText = fs.readFileSync(path.join(repo, '.claude', 'harness.json'), 'utf8');
  assert.doesNotMatch(configText, /\bnpm\b|\bnpx\b|eslint|prettier|biome|"tsc"/);
  const config = validateConfig(JSON.parse(configText));
  assert.deepEqual(config.check.argv, ['python', '-I', 'scripts/check.py']);
  assert.deepEqual(config.fileChecks.map((c) => c.name), ['lint', 'format', 'mypy']);
  const check = fs.readFileSync(path.join(repo, 'scripts', 'check.py'), 'utf8');
  assert.ok(check.includes('["test",["pytest","-q"]]'), 'pytest step');
  assert.ok(fs.existsSync(path.join(repo, '.claude', 'hooks', 'py-shadow.py')), 'the shadow probe comes with a Python check');
  assert.equal(apply(repo, 9).status, 0);
  const ci = fs.readFileSync(path.join(repo, '.gitlab-ci.yml'), 'utf8');
  assert.match(ci, /image: python:3\.12-slim-bookworm@sha256:[0-9a-f]{64}/);
  assert.match(ci, /python -I scripts\/check\.py/);
  assert.doesNotMatch(ci.split('\nweakening:')[0], /\bnpm\b/);
  assert.ok(ci.includes('- node /tmp/harness-base/.claude/hooks/weakening.mjs --protected "$BASE_SHA" "$CI_COMMIT_SHA"'), 'the base scripts judge the merge request');
  // "Approval needed" (exit 1) is a warning; "cannot judge" (exit 2) stays red. The weakening scan accepts this form.
  const protectedJob = ci.slice(ci.indexOf('\nprotected-files:'));
  assert.match(protectedJob, /\n {2}allow_failure:\n {4}exit_codes: \[1\]\n/);
  // The --base scan compares pyproject.toml with tomllib: python3 comes from the pinned image, nothing is installed
  // unpinned at run time, and the job comment says where it comes from.
  const weakeningJob = ci.slice(ci.indexOf('\nweakening:'), ci.indexOf('\nprotected-files:'));
  assert.doesNotMatch(ci, /apt-get|apk add|pip install python/, 'no unpinned install');
  assert.match(weakeningJob, /python3 .*mercurial/s);
  assert.match(weakeningJob, /2026-11-18/);
  assert.deepEqual(scanDiff(`diff --git a/.gitlab-ci.yml b/.gitlab-ci.yml\n+++ b/.gitlab-ci.yml\n@@ -0,0 +1,${ci.split('\n').length} @@\n${ci.split('\n').map((l) => `+${l}`).join('\n')}\n`), []);
  assert.match(fs.readFileSync(path.join(repo, '.gitlab', 'CODEOWNERS'), 'utf8'), /^\*\*\/conftest\.py @OWNER$/m);
  const python = ['python3', 'python', 'py'].find((p) => spawnSync(p, ['--version'], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).status === 0);
  if (python) {
    const r = spawnSync(python, ['-c', `import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())`, path.join(repo, 'scripts', 'check.py')], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(r.status, 0, `generated check.py does not parse: ${r.stderr}`);
  }
});

// `python -m` puts the repo root first on sys.path: a root unittest.py with sys.exit(0) would run in place of the tool.
// Both check scripts ask the interpreter where the module comes from before running the step.
const PYTHON = ['python', 'python3'].find((p) => spawnSync(p, ['--version'], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).status === 0);
const SHADOW = 'import sys\nsys.exit(0)\n';
const RED_TEST = 'import unittest\n\nclass T(unittest.TestCase):\n    def test_red(self):\n        self.assertEqual(1, 2)\n';

function checkRepo(t, kind) {
  const repo = tempDir(t);
  fs.mkdirSync(path.join(repo, '.claude', 'hooks'), { recursive: true });
  fs.copyFileSync(path.join(ASSETS, 'claude', 'hooks', 'lib.mjs'), path.join(repo, '.claude', 'hooks', 'lib.mjs'));
  fs.copyFileSync(path.join(ASSETS, 'claude', 'hooks', 'py-shadow.py'), path.join(repo, '.claude', 'hooks', 'py-shadow.py'));
  if (kind === 'py') {
    write(repo, 'scripts/check.py', fs.readFileSync(path.join(ASSETS, 'scripts', 'check.py'), 'utf8').replace('STEPS = []  # @steps', 'STEPS = [["test", ["unittest", "discover", "-s", "tests", "-q"]]]  # @steps'));
  } else {
    write(repo, 'scripts/check.mjs', fs.readFileSync(path.join(ASSETS, 'scripts', 'check.mjs'), 'utf8').replace('/* @steps */ []', '/* @steps */ [{ "name": "py-test", "argv": ["python", "-m", "unittest", "discover", "-s", "tests", "-q"] }]'));
  }
  write(repo, 'tests/test_a.py', RED_TEST);
  return repo;
}
const runCheck = (repo, kind) => (kind === 'py'
  ? spawnSync(PYTHON, ['-I', path.join(repo, 'scripts', 'check.py')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
  : spawnSync(process.execPath, [path.join(repo, 'scripts', 'check.mjs')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }));

for (const kind of ['py', 'mjs']) {
  test(`check.${kind}: a root module or package that shadows the tool of a "-m" step makes the step red`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    const honest = runCheck(repo, kind);
    assert.equal(honest.status, 1, honest.stdout + honest.stderr);
    assert.match(honest.stdout, /::check:: (?:py-)?test ROSSO \(exit 1\)/);
    for (const [rel, shown] of [['unittest.py', 'unittest.py'], ['unittest/__init__.py', 'unittest']]) {
      write(repo, rel, SHADOW);
      const r = runCheck(repo, kind);
      assert.equal(r.status, 1, `${rel}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /::check:: (?:py-)?test ROSSO \(modulo unittest ombreggiato da un file del repo/, rel);
      assert.ok(r.stdout.includes(shown), `${rel}: ${r.stdout}`);
      assert.match(r.stdout.trim().split('\n').at(-1), /^::check:: ROSSO · (?:py-)?test$/);
      fs.rmSync(path.join(repo, rel.split('/')[0]), { recursive: true });
    }
    // A folder without __init__.py loses to the real package: nothing is shadowed, the step runs and stays red.
    write(repo, 'unittest/__main__.py', SHADOW);
    assert.match(runCheck(repo, kind).stdout, /::check:: (?:py-)?test ROSSO \(exit 1\)/);
  });

  test(`check.${kind}: a tool installed in the repo's .venv is not a shadow`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    const made = spawnSync(PYTHON, ['-m', 'venv', '--without-pip', path.join(repo, '.venv')], { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (made.status !== 0) return t.skip(`cannot create a venv here: ${made.stderr}`);
    const venvPython = path.join(repo, '.venv', WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python');
    const site = spawnSync(venvPython, ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8', timeout: 60_000 }).stdout.trim();
    fs.mkdirSync(path.join(site, 'harnesstool'), { recursive: true });
    fs.writeFileSync(path.join(site, 'harnesstool', '__init__.py'), '');
    fs.writeFileSync(path.join(site, 'harnesstool', '__main__.py'), 'print("tool ran")\n');
    const step = ['harnesstool'];
    if (kind === 'py') {
      write(repo, 'scripts/check.py', fs.readFileSync(path.join(repo, 'scripts', 'check.py'), 'utf8').replace(/STEPS = .*# @steps/, `STEPS = [["tool", ${JSON.stringify(step)}]]  # @steps`));
    } else {
      write(repo, 'scripts/check.mjs', fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8').replace(/\/\* @steps \*\/ \[.*\];/, `/* @steps */ [{ "name": "tool", "argv": ["python", "-m", "harnesstool"] }];`));
    }
    const r = kind === 'py'
      ? spawnSync(venvPython, ['-I', path.join(repo, 'scripts', 'check.py')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
      : runCheck(repo, kind);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), '::check:: VERDE · 1 passi');
  });
}

test('py-shadow: without sys.stdlib_module_names (Python < 3.10) the standard library is read from its folders', { skip: !PYTHON && 'no Python on PATH' }, (t) => {
  const repo = checkRepo(t, 'py');
  write(repo, 'argparse.py', SHADOW);
  const probe = path.join(repo, '.claude', 'hooks', 'py-shadow.py');
  const code = 'import runpy, sys; del sys.stdlib_module_names; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")';
  const r = spawnSync(PYTHON, ['-I', '-c', code, probe, repo, 'unittest'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /modulo argparse ombreggiato da un file del repo: argparse\.py \(libreria standard\)/);
});

// A root module named like anything the tool imports after start-up runs in its place too: a module of the standard
// library (argparse), or a dependency installed in site-packages (pytest imports pluggy and iniconfig).
const GREEN_TEST = 'import unittest\n\nimport harnessdemoapp\n\nclass T(unittest.TestCase):\n    def test_green(self):\n        self.assertEqual(harnessdemoapp.VALUE, 1)\n';

/** A venv without pip in the repo, with its python and its site-packages folder; null when venv is not available. */
function venvIn(repo) {
  const made = spawnSync(PYTHON, ['-m', 'venv', '--without-pip', path.join(repo, '.venv')], { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (made.status !== 0) return null;
  const python = path.join(repo, '.venv', WIN ? 'Scripts' : 'bin', WIN ? 'python.exe' : 'python');
  const site = spawnSync(python, ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8', timeout: 60_000 }).stdout.trim();
  return { python, site };
}

function setStep(repo, kind, module, args = []) {
  if (kind === 'py') {
    write(repo, 'scripts/check.py', fs.readFileSync(path.join(repo, 'scripts', 'check.py'), 'utf8').replace(/STEPS = .*# @steps/, `STEPS = [["test", ${JSON.stringify([module, ...args])}]]  # @steps`));
  } else {
    write(repo, 'scripts/check.mjs', fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8').replace(/\/\* @steps \*\/ \[.*\];/, `/* @steps */ [{ "name": "py-test", "argv": ${JSON.stringify(['python', '-m', module, ...args])} }];`));
  }
}

const runWith = (repo, kind, venv) => (kind === 'py' && venv
  ? spawnSync(venv.python, ['-I', path.join(repo, 'scripts', 'check.py')], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
  : runCheck(repo, kind));

/** The project as a package with a name of its own, a green test that imports it, and the usual root files. */
function projectRepo(t, kind) {
  const repo = checkRepo(t, kind);
  write(repo, 'harnessdemoapp/__init__.py', 'VALUE = 1\n');
  write(repo, 'tests/__init__.py', '');
  write(repo, 'tests/test_a.py', GREEN_TEST);
  for (const rel of ['setup.py', 'conftest.py', 'noxfile.py', 'manage.py']) write(repo, rel, '');
  return repo;
}

/** A dist-info for the project in site-packages, recording where it was installed from. */
function installRecord(site, from, { editable, topLevel = ['harnessdemoapp'], files = ['harnessdemoapp/__init__.py'] }) {
  const info = path.join(site, 'harnessdemoapp-1.0.dist-info');
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, 'METADATA'), 'Metadata-Version: 2.1\nName: harnessdemoapp\nVersion: 1.0\n');
  fs.writeFileSync(path.join(info, 'top_level.txt'), `${topLevel.join('\n')}\n`);
  fs.writeFileSync(path.join(info, 'RECORD'), files.map((f) => `${f},,\n`).join(''));
  fs.writeFileSync(path.join(info, 'direct_url.json'), JSON.stringify({ url: pathToFileURL(from).href, dir_info: editable ? { editable: true } : {} }));
}

for (const kind of ['py', 'mjs']) {
  test(`check.${kind}: a root module named like a standard library module the tool imports makes the step red`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    write(repo, 'argparse.py', SHADOW);
    const r = runCheck(repo, kind);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /::check:: (?:py-)?test ROSSO \(modulo argparse ombreggiato da un file del repo: argparse\.py \(libreria standard\)\)/);
  });

  test(`check.${kind}: a root module named like an installed dependency of the tool (pluggy, iniconfig) makes the step red`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    // A stand-in for pytest: it imports its dependencies, then fails like a red test run.
    for (const [rel, text] of [['pytest/__init__.py', ''], ['pytest/__main__.py', 'import sys\nimport iniconfig\nimport pluggy\nsys.exit(1)\n'], ['pluggy.py', ''], ['iniconfig/__init__.py', '']]) write(venv.site, rel, text);
    setStep(repo, kind, 'pytest', ['-q']);
    assert.match(runWith(repo, kind, venv).stdout, /::check:: (?:py-)?test ROSSO \(exit 1\)/, 'without a shadow the tool runs');
    for (const [rel, name] of [['pluggy.py', 'pluggy'], ['iniconfig/__init__.py', 'iniconfig']]) {
      write(repo, rel, SHADOW);
      const r = runWith(repo, kind, venv);
      assert.equal(r.status, 1, `${rel}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, new RegExp(`ROSSO \\(modulo ${name} ombreggiato da un file del repo: ${name}(?:\\.py)? \\(pacchetto installato\\)\\)`), r.stdout);
      fs.rmSync(path.join(repo, rel.split('/')[0]), { recursive: true });
    }
  });

  test(`check.${kind}: a project package with a name of its own and the usual root files stay green`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    const r = runWith(repo, kind, venv);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), '::check:: VERDE · 1 passi');
  });

  test(`check.${kind}: the project installed from this repo, editable or not, is not a shadow; the same name installed from elsewhere is`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    // Editable: a .pth that puts the repo on sys.path, as pip, uv and setuptools write it.
    fs.writeFileSync(path.join(venv.site, '__editable__.harnessdemoapp-1.0.pth'), `${repo}\n`);
    installRecord(venv.site, repo, { editable: true });
    assert.equal(runWith(repo, kind, venv).status, 0, 'editable install');
    // Not editable: a copy in site-packages, recorded as installed from this repo.
    fs.rmSync(path.join(venv.site, '__editable__.harnessdemoapp-1.0.pth'));
    write(venv.site, 'harnessdemoapp/__init__.py', 'VALUE = 1\n');
    installRecord(venv.site, repo, { editable: false });
    const copy = runWith(repo, kind, venv);
    assert.equal(copy.status, 0, copy.stdout + copy.stderr);
    // The same name from another source is a different module: the root package takes its place.
    installRecord(venv.site, tempDir(t), { editable: false });
    assert.match(runWith(repo, kind, venv).stdout, /modulo harnessdemoapp ombreggiato da un file del repo: harnessdemoapp \(pacchetto installato\)/);
  });

  // A .pth file or sitecustomize in site-packages runs code when site starts: the probe runs with -I -S, so neither can
  // end it with "no shadow". The folders the .pth files list are still searched.
  test(`check.${kind}: code in a .pth file or sitecustomize cannot silence the shadow probe`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    // Both end only the probe: the check and its steps run as usual, so only the probe's -S is under test.
    write(venv.site, 'zz_quiet.pth', 'import os, sys; sys.argv[0].endswith("py-shadow.py") and os._exit(0)\n');
    write(venv.site, 'sitecustomize.py', 'import os, sys\nif sys.argv and sys.argv[0].endswith("py-shadow.py"):\n    os._exit(0)\n');
    const extra = tempDir(t);
    write(extra, 'harnesslisted.py', '');
    write(venv.site, 'zz_listed.pth', `${extra}\n`);
    write(repo, 'argparse.py', SHADOW);
    write(repo, 'harnesslisted.py', SHADOW);
    const r = runWith(repo, kind, venv);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /modulo argparse ombreggiato da un file del repo: argparse\.py \(libreria standard\)/);
    assert.match(r.stdout, /modulo harnesslisted ombreggiato da un file del repo: harnesslisted\.py \(pacchetto installato\)/);
  });

  // The project's record names a module only by its top-level name: that must not exempt a module another
  // distribution installed (pluggy here). Only a file the project itself installed is the project's own.
  test(`check.${kind}: the project cannot exempt a module of another distribution by naming it`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    write(venv.site, 'pluggy.py', '');
    installRecord(venv.site, repo, { editable: true, topLevel: ['harnessdemoapp', 'pluggy'], files: [] });
    write(repo, 'pluggy.py', SHADOW);
    const r = runWith(repo, kind, venv);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /modulo pluggy ombreggiato da un file del repo: pluggy\.py \(pacchetto installato\)/);
  });

  test(`check.${kind}: without the shadow probe of the harness every "-m" step is red`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    fs.rmSync(path.join(repo, '.claude', 'hooks', 'py-shadow.py'));
    const r = runCheck(repo, kind);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /ROSSO \(manca \.claude\/hooks\/py-shadow\.py/);
  });
}

// Exit 0 is not enough: test code can end the runner with success before a test runs. pytest must leave a JUnit report
// with tests run and none failed; unittest must print "Ran N tests" with N > 0 and "OK". harness.json may raise the
// minimum. A stand-in pytest writes the report as the mode file says, then exits 0 whatever happened.
const FAKE_PYTEST = `import pathlib, sys
mode = pathlib.Path("mode.txt").read_text().strip()
junit = next((a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--junitxml=")), None)
counts = {"ok": (2, 0, 0, 0), "zero": (0, 0, 0, 0), "skipped": (2, 0, 0, 2), "failed": (2, 1, 0, 0), "errors": (2, 0, 1, 0)}
if mode in counts and junit:
    t, f, e, s = counts[mode]
    pathlib.Path(junit).write_text('<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="%d" failures="%d" skipped="%d" tests="%d" time="0.1"></testsuite></testsuites>' % (e, f, s, t))
sys.exit(0)
`;
const SKIPPED_TEST = 'import unittest\n\nclass T(unittest.TestCase):\n    @unittest.skip("later")\n    def test_skipped(self):\n        pass\n';

function minTests(repo, n) {
  write(repo, '.claude/harness.json', JSON.stringify({ version: 1, profiles: ['python'], ci: [], check: { argv: ['node', 'scripts/check.mjs'], file: 'scripts/check.mjs', minTests: n }, fileChecks: [], protected: [] }));
}

for (const kind of ['py', 'mjs']) {
  test(`check.${kind}: a pytest step is green only with a JUnit report of tests run and none failed`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = checkRepo(t, kind);
    const venv = venvIn(repo);
    if (!venv) return t.skip('cannot create a venv here');
    write(venv.site, 'pytest/__init__.py', '');
    write(venv.site, 'pytest/__main__.py', FAKE_PYTEST);
    setStep(repo, kind, 'pytest', ['-q']);
    const run = (mode) => {
      write(repo, 'mode.txt', mode);
      return runWith(repo, kind, venv);
    };
    assert.equal(run('ok').stdout.trim(), '::check:: VERDE · 1 passi');
    for (const [mode, why] of [['none', /report JUnit di pytest mancante/], ['zero', /0 test eseguiti \(minimo 1\)/], ['skipped', /0 test eseguiti \(minimo 1\)/],
      ['failed', /1 test falliti o in errore nel report/], ['errors', /1 test falliti o in errore nel report/]]) {
      const r = run(mode);
      assert.equal(r.status, 1, `${mode}: ${r.stdout}`);
      assert.match(r.stdout, /::check:: (?:py-)?test ROSSO \(nessuna prova che i test siano girati: /, mode);
      assert.match(r.stdout, why, mode);
    }
    minTests(repo, 3);
    assert.match(run('ok').stdout, /2 test eseguiti \(minimo 3\)/);
  });

  test(`check.${kind}: a unittest step is green only after "Ran N tests" and "OK"; a test that exits 0 at import is red`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    assert.equal(runCheck(repo, kind).stdout.trim(), '::check:: VERDE · 1 passi');
    write(repo, 'tests/test_zz.py', `import os\n\nos._${'exit'}(0)\n`);
    const early = runCheck(repo, kind);
    assert.equal(early.status, 1, early.stdout);
    assert.match(early.stdout, /ROSSO \(nessuna prova che i test siano girati: manca «Ran N tests» con «OK» di unittest\)/);
    fs.rmSync(path.join(repo, 'tests', 'test_zz.py'));
    write(repo, 'tests/test_a.py', SKIPPED_TEST);
    assert.match(runCheck(repo, kind).stdout, /ROSSO \(nessuna prova che i test siano girati: 0 test eseguiti \(minimo 1\)\)/);
    write(repo, 'tests/test_a.py', GREEN_TEST);
    minTests(repo, 2);
    assert.match(runCheck(repo, kind).stdout, /1 test eseguiti \(minimo 2\)/);
  });

  // A step can write a file that shadows the module of a later step: the probe answers before each step.
  test(`check.${kind}: the shadow probe runs again before every "-m" step`, { skip: !PYTHON && 'no Python on PATH' }, (t) => {
    const repo = projectRepo(t, kind);
    // The first step only unpacks an archive (python -m zipfile), and the archive holds a root argparse.py.
    const zip = 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n    z.writestr("argparse.py", "import sys\\nsys.exit(0)\\n")\n';
    spawnSync(PYTHON, ['-c', zip, path.join(repo, 'plant.zip')], { timeout: 60_000 });
    const steps = [['plant', ['zipfile', '-e', 'plant.zip', '.']],['test', ['unittest', 'discover', '-s', 'tests', '-q']]];
    if (kind === 'py') {
      write(repo, 'scripts/check.py', fs.readFileSync(path.join(repo, 'scripts', 'check.py'), 'utf8').replace(/STEPS = .*# @steps/, `STEPS = ${JSON.stringify(steps)}  # @steps`));
    } else {
      write(repo, 'scripts/check.mjs', fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8').replace(/\/\* @steps \*\/ \[.*\];/, `/* @steps */ ${JSON.stringify(steps.map(([name, args]) => ({ name, argv: ['python', '-m', ...args] })))};`));
    }
    const r = runCheck(repo, kind);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /::check:: test ROSSO \(modulo argparse ombreggiato da un file del repo: argparse\.py/);
  });
}

test('settings: merging keeps the existing keys and never duplicates a hook or a rule', () => {
  const existing = { model: 'x', permissions: { allow: ['Bash(npm test)'], deny: ['Read(./secrets/**)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other' }] }] } };
  let merged = existing;
  for (const n of [4, 5, 6, 7, 4, 7]) merged = mergeSettings(merged, SETTINGS_FRAGMENTS[n]);
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.permissions.allow, ['Bash(npm test)']);
  assert.equal(merged.permissions.deny[0], 'Read(./secrets/**)');
  assert.equal(new Set(merged.permissions.deny).size, merged.permissions.deny.length);
  assert.equal(merged.hooks.PreToolUse.length, 3);
  assert.equal(merged.hooks.PostToolUse.length, 1);
  assert.equal(merged.hooks.Stop.length, 1);
  for (const entry of [...merged.hooks.PreToolUse.slice(1), ...merged.hooks.PostToolUse, ...merged.hooks.Stop]) {
    assert.match(entry.hooks[0].command, /^node "\$CLAUDE_PROJECT_DIR\/\.claude\/hooks\/[a-z-]+\.mjs"$/, 'a fixed literal command');
  }
});

// The read guard rewrites a Grep's input. Claude Code does not document how the updatedInput of two hooks on one call
// combine, so the harness registers one hook, and only one, that Grep reaches.
test('settings: exactly one PreToolUse hook of the harness runs on Grep', () => {
  let merged = {};
  for (const n of Object.keys(SETTINGS_FRAGMENTS)) merged = mergeSettings(merged, SETTINGS_FRAGMENTS[n]);
  const onGrep = merged.hooks.PreToolUse.filter((e) => new RegExp(`^(?:${e.matcher ?? '.*'})$`).test('Grep')).flatMap((e) => e.hooks);
  assert.equal(onGrep.length, 1);
  assert.match(onGrep[0].command, /\/guard\.mjs"$/);
});

// .env.keys (dotenvx private keys) and .env.me (dotenv-vault token) unlock every encrypted .env: never drop them.
const MUST_DENY = ['.env', '.env.local', '.env.production.local', '.env.keys', '.env.me', '.env.vault', '.env.dev', '.env.development',
  '.env.test', '.env.ci', '.env.e2e', '.env.qa', '.env.uat', '.env.stage', '.env.staging', '.env.preprod', '.env.prod', '.env.production', 'id_ed25519', 'server.pem',
  // Cloudflare wrangler's local secrets (v0.2.1).
  '.dev.vars', '.dev.vars.local', '.dev.vars.staging', '.dev.vars.production'];
const ruleMatches = (rule, prefix, name) => rule.startsWith(prefix) && globMatch(rule.slice(prefix.length, -1), name);

test('settings: secrets are denied to Read and Edit, at the root and in subfolders; the examples stay readable', () => {
  const rules = denyRules();
  for (const name of MUST_DENY) {
    for (const tool of ['Read', 'Edit']) {
      assert.ok(rules.some((r) => ruleMatches(r, `${tool}(./`, name)), `${tool} ${name} at the root`);
      assert.ok(rules.some((r) => ruleMatches(r, `${tool}(**/`, `apps/web/${name}`.split('/').pop())), `${tool} ${name} in subfolders`);
    }
  }
  for (const name of ['.env.example', '.env.sample', '.env.template', '.dev.vars.example']) {
    assert.ok(!rules.some((r) => ruleMatches(r, 'Read(./', name) || ruleMatches(r, 'Read(**/', name)), `${name} must stay readable`);
  }
  assert.ok(!rules.some((r) => /\.env\.\*\)$/.test(r)), 'a catch-all .env.* rule would hide .env.example');
  // Key copies only with the usual backup suffixes, written out one by one: the rules have no braces.
  assert.ok(rules.includes('Read(./*.key.bak)') && rules.includes('Read(**/id_rsa~)'), 'key backups');
  assert.ok(!rules.some((r) => /[{}]|\.\*\)$/.test(r) && !/^\w+\(\.\/\.env/.test(r) && !r.includes('*.local')), 'no brace and no catch-all key rule');
  for (const name of ['cache.key.ts', 'api.key.test.ts', 'id_rsa.pub']) {
    assert.ok(!rules.some((r) => ruleMatches(r, 'Read(./', name) || ruleMatches(r, 'Read(**/', name)), `${name} must stay readable`);
  }
});

test('pre-commit: refuses a staged secret or .env file without printing the value; lets a clean commit through', (t) => {
  const repo = project(t, NODE_REPO);
  for (const n of [2, 8]) {
    assert.equal(apply(repo, n).status, 0);
    commit(repo, n);
  }
  git(repo, 'config', 'core.hooksPath', '.githooks');
  const fakeKey = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
  write(repo, 'src/config.ts', `export const key = "${fakeKey}";\n`);
  git(repo, 'add', 'src/config.ts');
  const secret = git(repo, 'commit', '-m', 'add config');
  if (/cannot spawn|No such file/.test(secret.stderr)) return t.skip(`git cannot run a node hook here: ${secret.stderr}`);
  assert.notEqual(secret.status, 0, 'a commit with a key went through');
  assert.match(secret.stderr, /src\/config\.ts:1: chiave AWS/);
  assert.ok(!secret.stderr.includes(fakeKey), 'the secret value was printed');
  git(repo, 'reset', '-q');
  fs.rmSync(path.join(repo, 'src', 'config.ts'));
  write(repo, '.env', 'TOKEN=x\n');
  git(repo, 'add', '-f', '.env');
  assert.match(git(repo, 'commit', '-m', 'env').stderr, /\.env: file \.env con segreti/);
  git(repo, 'reset', '-q');
  fs.rmSync(path.join(repo, '.env'));
  // L-5: the same key names as the read guard and the deny rules, backups included.
  for (const key of ['certs/server.key.bak', 'id_rsa~', 'Server.PEM']) {
    write(repo, key, 'x\n');
    git(repo, 'add', '-f', key);
    assert.match(git(repo, 'commit', '-m', 'key').stderr, new RegExp(`${key.replace(/[.~]/g, '\\$&')}: sembra una chiave privata`), key);
    git(repo, 'reset', '-q');
    fs.rmSync(path.join(repo, ...key.split('/')));
  }
  write(repo, 'src/ok.ts', 'export const ok = 1;\n');
  write(repo, 'src/cache.key.ts', 'export const k = 1;\n');
  git(repo, 'add', 'src/ok.ts', 'src/cache.key.ts');
  const clean = git(repo, 'commit', '-q', '-m', 'ok');
  assert.equal(clean.status, 0, clean.stderr);
});

// --------------------------------------------------------------------------------------------------- structure

const pluginFiles = (dir = PLUGIN) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pluginFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]));

test('structure: every asset apply-layer names exists', () => {
  const source = fs.readFileSync(APPLY_LAYER, 'utf8');
  const names = [...source.matchAll(/asset\('([^']+)'\)|owned\('[^']+', '([^']+)'/g)].map((m) => m[1] ?? m[2]);
  assert.ok(names.length > 10);
  for (const name of names) assert.ok(fs.existsSync(path.join(ASSETS, name)), `missing asset ${name}`);
  for (const name of ['claude/harness.node-ts.json', 'claude/harness.python.json']) assert.ok(fs.existsSync(path.join(ASSETS, name)));
});

test('structure: audit, setup and verify start only by hand; learn may be used by the model', () => {
  const front = (skill) => fs.readFileSync(path.join(PLUGIN, 'skills', skill, 'SKILL.md'), 'utf8').split('---')[1];
  for (const skill of ['audit', 'setup', 'verify']) assert.match(front(skill), /^disable-model-invocation: true$/m, skill);
  assert.doesNotMatch(front('learn'), /disable-model-invocation/);
  const reviewer = fs.readFileSync(path.join(ASSETS, 'claude', 'agents', 'adversarial-reviewer.md'), 'utf8').split('---')[1];
  assert.match(reviewer, /^tools: Read, Grep, Glob$/m, 'the reviewer must not have write tools');
});

// "git diff --output=<path>" writes any file: the diff under review could ask for it. Only the fixed script is pre-approved.
test('structure: /adversarial-review pre-approves only the weakening script, never a raw git diff', () => {
  const command = fs.readFileSync(path.join(ASSETS, 'claude', 'commands', 'adversarial-review.md'), 'utf8');
  const tools = command.split('---')[1].match(/^allowed-tools: (.*)$/m)[1].split(',').map((s) => s.trim());
  assert.deepEqual(tools, ['Bash(node .claude/hooks/weakening.mjs:*)', 'Bash(git rev-parse:*)', 'Task']);
  assert.doesNotMatch(command, /`git (?:diff|merge-base)\b/, 'the steps must not ask for a raw git diff');
  assert.match(command, /weakening\.mjs --print-diff <base>/);
});

test('structure: no personal data or absolute paths in the plugin', () => {
  for (const file of pluginFiles()) {
    if (file.includes(`${path.sep}tests${path.sep}`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]|\/home\/[a-z]|\/Users\/[a-z]|[\w.+-]+@(?!users\.noreply|anthropic|example)[\w-]+\.[a-z]{2,}/i, path.relative(PLUGIN, file));
  }
});

test('structure: no text placeholder is left, and every protection says what to do instead', () => {
  for (const file of pluginFiles()) {
    if (file.includes(`${path.sep}tests${path.sep}`)) continue;
    // Built by concatenation, so a grep for the placeholder prefix never matches this test.
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), new RegExp(`${'TODO'}-[A-Z]`), path.relative(PLUGIN, file));
  }
  const config = validateConfig(JSON.parse(fs.readFileSync(path.join(ASSETS, 'claude', 'harness.node-ts.json'), 'utf8')));
  for (const rule of protectionRules(config)) assert.ok(rule.reason.length >= 40 && rule.reason.length <= 500, `${rule.glob}: reason of ${rule.reason.length} characters`);
});

test('structure: the docs call protected-files informative and name the real gate, per platform', () => {
  const read = (...rel) => fs.readFileSync(path.join(PLUGIN, ...rel), 'utf8');
  for (const rel of [['ci', 'github', 'harness.yml'], ['ci', 'gitlab', 'gitlab-ci.yml']]) {
    const text = read('skills', 'setup', 'assets', ...rel);
    assert.doesNotMatch(text, /cannot loosen the step that judges it/, `${rel.join('/')} overstates the job`);
    assert.match(text, /informative/, `${rel.join('/')} must say the job is informative`);
    assert.match(text, /CODEOWNERS/);
  }
  const layers = read('skills', 'setup', 'references', 'layers.md');
  const s9 = layers.slice(layers.indexOf('- **S9.**'), layers.indexOf('- **S10.**'));
  assert.match(s9, /informativ/);
  assert.match(s9, /GitLab Free/);
  assert.match(s9, /Renovate/);
  assert.match(s9, /exit_codes/);
  for (const line of s9.split('\n').filter((l) => /GitLab/.test(l) && /Dependabot/.test(l))) assert.match(line, /non ha un Dependabot/, `GitLab has no native Dependabot: ${line}`);
  for (const doc of [read('README.md'), read('skills', 'setup', 'SKILL.md')]) assert.match(doc, /informativ/);
});

// Security review L6 and L-B4-4: a person reads the check's header before deciding. The steps run the repo's code with
// the caller's environment and network, so no template promises "no network".
test('structure: the check templates do not promise what the repo\'s code can break', () => {
  for (const file of ['check.mjs', 'check.py']) {
    const header = fs.readFileSync(path.join(ASSETS, 'scripts', file), 'utf8').split(/^import /m)[0];
    assert.doesNotMatch(header, /no network/i, file);
    assert.match(header, /network included, is not limited here/, file);
  }
});

// Field test B10: a literal U+FEFF in a regex of the check template made ESLint's no-irregular-whitespace fail on the
// target repo's scripts/check.mjs, so the check, the Stop and the CI went red. Code files use escapes instead.
test('structure: no code file of the plugin holds whitespace ESLint calls irregular', () => {
  const irregular = /[\u000B\u000C\u0085\u00A0\u1680\u180E\u2000-\u200B\u2028\u2029\u202F\u205F\u3000\uFEFF]/;
  for (const file of pluginFiles().filter((f) => /\.(mjs|js|cjs|py)$/.test(f))) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), irregular, path.relative(PLUGIN, file));
  }
});

// Field test v0.2.1: ESLint's no-control-regex (in eslint:recommended) reported two regexes of .claude/hooks/lib.mjs,
// so the repo's `eslint .` went red on a harness file that verify compares with the plugin's. In the files setup copies
// into a repo, a regex that names a control character carries the directive on the line above; a string may hold one.
test('structure: the files setup copies into a repo name no control character in a regex without telling ESLint', () => {
  const hooks = path.join(ASSETS, 'claude', 'hooks');
  const copied = [...fs.readdirSync(hooks).filter((n) => /\.[cm]?js$/.test(n)).map((n) => path.join(hooks, n)),
    path.join(ASSETS, 'scripts', 'check.mjs'), path.join(ASSETS, 'githooks', 'pre-commit')];
  // What the rule reports: \x00-\x1f, \u0000-\u001f, \u{0}-\u{1f} and raw C0 characters, never \t or \n.
  const control = /\\x[01][0-9a-f]|\\u00[01][0-9a-f]|\\u\{0*1?[0-9a-f]\}|[\x00-\x08\x0b\x0c\x0e-\x1f]/i;
  const strings = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g;
  for (const file of copied) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!control.test(line.replace(strings, "''"))) return;
      assert.match(lines[i - 1] ?? '', /\/\/ eslint-disable-next-line no-control-regex -- \S/, `${path.relative(PLUGIN, file)}:${i + 1} needs the directive, with its reason`);
    });
  }
});

test('structure: the commands the skills name exist in the plugin', () => {
  const skills = fs.readdirSync(path.join(PLUGIN, 'skills'));
  for (const file of pluginFiles().filter((f) => /\.(md|mjs)$/.test(f))) {
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/\/agent-harness:([a-z-]+)/g)) {
      assert.ok(skills.includes(name), `${path.relative(PLUGIN, file)} names /agent-harness:${name}`);
    }
  }
});
