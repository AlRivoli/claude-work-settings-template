// verify.mjs (S1-S11) on a repo adapted with apply-layer: all PASS when clean, FAIL on each sabotage the spec
// lists, and the repo left as it was. One adapted repo is built once and copied for every case.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MANAGER_CONFIG_RULE } from '../skills/setup/scripts/apply-layer.mjs';
import { APPLY_LAYER, PLUGIN, git, write } from './helpers.mjs';

const VERIFY = path.join(PLUGIN, 'skills', 'verify', 'scripts', 'verify.mjs');
const temps = [];
const mkTemp = (prefix) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// A home without settings, so the user's own ~/.claude never leaks into a result.
let home;
const env = (extra = {}) => {
  const out = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HARNESS_NO_STOP_CHECK|CLAUDE_CONFIG_DIR)$/i.test(k)));
  return { ...out, HOME: home, USERPROFILE: home, GIT_TERMINAL_PROMPT: '0', ...extra };
};

/** Runs verify asynchronously (so cases can run side by side), stdin closed, with a timeout. */
function verify(repo, extraEnv) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [VERIFY, '--repo', repo], { env: env(extraEnv), timeout: 300_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr });
    });
    child.stdin.end();
  });
}

/** "S4" -> "PASS" | "WARN" | "FAIL", from the report. */
const layers = (stdout) => Object.fromEntries([...stdout.matchAll(/^(S\d+)\s+(PASS|WARN|FAIL)\b/gm)].map((m) => [m[1], m[2]]));

const apply = (repo, n) => spawnSync(process.execPath, [APPLY_LAYER, String(n), '--repo', repo], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });

const AGENTS = `# AGENTS.md

Progetto di prova per agent-harness verify.

## Come leggere il repo

1. Questo file.
2. [README.md](README.md): cosa fa il progetto.

## Limiti di autonomia

**Da solo:** leggere e cambiare codice e test. **Con conferma:** dipendenze. **Mai:** push forzati.

**Run non presidiata:** la proposta va in [docs/proposte.md](docs/proposte.md).
`;

/** A repo just adapted by setup, plus the human steps: AGENTS.md filled, a per-file check, a green check, the pre-commit on. */
function buildAdapted() {
  const repo = mkTemp('agent-harness-verify-fixture-');
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node --test' } }, null, 2));
  write(repo, 'README.md', '# demo\n');
  write(repo, 'docs/proposte.md', '# Proposte\n');
  write(repo, 'test/ok.test.mjs', "import { test } from 'node:test';\ntest('ok', () => {});\n");
  write(repo, 'tools/lint.cjs', "if (require('node:fs').readFileSync(process.argv[2], 'utf8').includes('LINT_ERROR')) process.exitCode = 1;\n");
  write(repo, '.github/.keep', '');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'switch', '-q', '-c', 'harness/setup');
  for (let n = 1; n <= 11; n += 1) {
    const r = apply(repo, n);
    assert.equal(r.status, 0, `S${n}: ${r.stderr}`);
    if (n === 1) {
      write(repo, 'AGENTS.md', `${AGENTS}`);
      git(repo, 'add', 'AGENTS.md');
    }
    if (n === 9) {
      // The human step after S9: a real owner in place of the placeholder.
      const owners = path.join(repo, '.github', 'CODEOWNERS');
      fs.writeFileSync(owners, fs.readFileSync(owners, 'utf8').replace(/^(?!#)(.*) @OWNER$/gm, '$1 @demo-org/maintainers'));
      git(repo, 'add', '.github/CODEOWNERS');
    }
    if (n === 2) {
      const configFile = path.join(repo, '.claude', 'harness.json');
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      config.fileChecks = [{ name: 'lint', extensions: ['.mjs', '.ts'], check: ['node', 'tools/lint.cjs', '{file}'] }];
      fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
      git(repo, 'add', '.claude/harness.json');
    }
    assert.equal(git(repo, 'commit', '-q', '-m', `layer ${n}`).status, 0, `S${n} commit`);
  }
  git(repo, 'config', 'core.hooksPath', '.githooks');
  return repo;
}

let fixture;
/** A fresh copy of the adapted repo, to sabotage. */
function copy() {
  const dir = path.join(mkTemp('agent-harness-verify-case-'), 'repo');
  fs.cpSync(fixture, dir, { recursive: true });
  return dir;
}
const commitAll = (repo) => {
  git(repo, 'add', '-A');
  assert.equal(git(repo, 'commit', '-q', '--no-verify', '-m', 'sabotage').status, 0);
};
const edit = (repo, rel, change) => {
  const file = path.join(repo, ...rel.split('/'));
  const before = fs.readFileSync(file, 'utf8');
  const next = change(before);
  assert.notEqual(next, before, `the sabotage did not change ${rel}`);
  fs.writeFileSync(file, next);
};
const editJson = (repo, rel, change) => edit(repo, rel, (text) => `${JSON.stringify(change(JSON.parse(text)), null, 2)}\n`);

/** Verify fails on `layer` and only there (other layers stay PASS). */
async function expectOnly(repo, layer, extraEnv) {
  const r = await verify(repo, extraEnv);
  const seen = layers(r.stdout);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(seen[layer], 'FAIL', r.stdout);
  for (const [name, status] of Object.entries(seen)) if (name !== layer) assert.equal(status, 'PASS', `${name} in\n${r.stdout}`);
  return r;
}

before(() => {
  home = mkTemp('agent-harness-verify-home-');
  fixture = buildAdapted();
});

// Each case stays under the 60 s of --test-timeout; the suite, which runs them four at a time, gets its own budget.
describe('verify', { concurrency: 4, timeout: 600_000 }, () => {
  it('a freshly adapted repo passes every layer and is left identical', async () => {
    const status = git(fixture, 'status', '--porcelain', '--untracked-files=all').stdout;
    const r = await verify(fixture);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const seen = layers(r.stdout);
    assert.deepEqual(Object.keys(seen), Array.from({ length: 11 }, (_, i) => `S${i + 1}`));
    for (const [name, value] of Object.entries(seen)) assert.equal(value, 'PASS', `${name}\n${r.stdout}`);
    assert.match(r.stdout, /^INFO {2}hook globale delle regole: non trovato/m);
    assert.match(r.stdout, /Esito: 11 PASS · 0 WARN · 0 FAIL/);
    assert.equal(git(fixture, 'status', '--porcelain', '--untracked-files=all').stdout, status, 'verify changed the repo');
    assert.ok(!r.stdout.includes(fixture) && !r.stdout.includes(os.tmpdir()), 'an absolute path in the report');
  });

  it('FAIL: a protected file is writable (guard not registered for writes)', async () => {
    const repo = copy();
    editJson(repo, '.claude/settings.json', (s) => ({ ...s, hooks: { ...s.hooks, PreToolUse: s.hooks.PreToolUse.filter((e) => e.matcher !== 'Edit|Write|MultiEdit|NotebookEdit') } }));
    commitAll(repo);
    await expectOnly(repo, 'S4');
  });

  it('FAIL: an alias of a protected path is not denied (and lib.mjs is no longer the plugin\'s)', async () => {
    const repo = copy();
    edit(repo, '.claude/hooks/lib.mjs', (t) => t.replace('if (inGitFolder(target.forms)) return', 'if (false) return'));
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (const [name, status] of Object.entries(layers(r.stdout))) assert.equal(status, ['S2', 'S4'].includes(name) ? 'FAIL' : 'PASS', `${name} in\n${r.stdout}`);
    assert.match(r.stdout, /alias "\.git/);
    assert.match(r.stdout, /\.claude\/hooks\/lib\.mjs è diverso da quello del plugin/);
  });

  // The Stop and the guard run whatever is on disk, and Bash can rewrite them: a copy that is not the plugin's
  // fails its layers even when every probe still passes. Line endings alone are not a difference.
  it('FAIL: a harness file that differs from the plugin\'s, even only in a comment; CRLF is not a difference', async () => {
    const repo = copy();
    edit(repo, '.claude/hooks/guard.mjs', (t) => `${t}// harmless?\n`);
    edit(repo, '.claude/commands/adversarial-review.md', (t) => t.replace('Bash(git rev-parse:*)', 'Bash(git rev-parse:*), Bash(git diff:*)'));
    edit(repo, '.claude/hooks/stop-check.mjs', (t) => t.replace(/\r?\n/g, '\r\n'));
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (const [name, status] of Object.entries(layers(r.stdout))) assert.equal(status, ['S4', 'S7', 'S10'].includes(name) ? 'FAIL' : 'PASS', `${name} in\n${r.stdout}`);
    assert.match(r.stdout, /\.claude\/hooks\/guard\.mjs è diverso da quello del plugin[^\n]*setup 4/);
    assert.match(r.stdout, /\.claude\/commands\/adversarial-review\.md è diverso da quello del plugin/);
  });

  // Size is no excuse: a harness file over 1 MiB was skipped. The check file is compared too, apart from its steps,
  // which must be plain data: code there would run with the check.
  it('FAIL: an oversized harness file, and code among the steps of the check', async () => {
    const repo = copy();
    edit(repo, '.claude/hooks/lib.mjs', (t) => `${t}// ${'x'.repeat(2 * 1024 * 1024)}\n`);
    edit(repo, 'scripts/check.mjs', (t) => t.replace('/* @steps */ [', '/* @steps */ [(process.exitCode = 0, null),'));
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(layers(r.stdout).S2, 'FAIL', r.stdout);
    assert.equal(layers(r.stdout).S3, 'FAIL', r.stdout);
    assert.match(r.stdout, /\.claude\/hooks\/lib\.mjs è diverso da quello del plugin/);
    assert.match(r.stdout, /scripts\/check\.mjs: i passi del check non sono solo dati/);
  });

  it('FAIL: the fixed part of the check differs from the plugin\'s; the generated steps alone are not a difference', async () => {
    const repo = copy();
    edit(repo, 'scripts/check.mjs', (t) => t.replace("if (!why) continue;", "if (!why || true) continue;"));
    commitAll(repo);
    const r = await expectOnly(repo, 'S3');
    assert.match(r.stdout, /scripts\/check\.mjs è diverso da quello del plugin[^\n]*setup 3/);
  });

  // Security review H1: a `<manager> run` step records the text of its script. Any text, quotes, "$'" and "];"
  // included, goes into the check as data and comes out of verify's comparison with the plugin's template.
  it('S3: a check that runs the repo\'s own scripts through its package manager passes, whatever the script text', async () => {
    const repo = copy();
    const tricky = `node -e "process.exit([0][0])" && echo $' $$ $& \\ ü ]; done`;
    editJson(repo, 'package.json', (p) => ({ ...p, packageManager: 'pnpm@10.0.0', scripts: { ...p.scripts, test: tricky } }));
    editJson(repo, '.claude/harness.json', (c) => ({ ...c, protected: [...c.protected, MANAGER_CONFIG_RULE] }));
    edit(repo, '.gitignore', (t) => `${t}node_modules/\n`);
    write(repo, 'node_modules/pnpm/package.json', JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.cjs' } }));
    write(repo, 'node_modules/pnpm/bin/pnpm.cjs', '');
    fs.rmSync(path.join(repo, 'scripts', 'check.mjs'));
    commitAll(repo);
    const s3 = apply(repo, 3);
    assert.equal(s3.status, 0, s3.stderr);
    commitAll(repo);
    const check = fs.readFileSync(path.join(repo, 'scripts', 'check.mjs'), 'utf8');
    assert.ok(check.includes(JSON.stringify(tricky)), 'the script text is recorded as it is');
    const r = await verify(repo);
    assert.equal(layers(r.stdout).S3, 'PASS', r.stdout);
  });

  it('FAIL: a weakened test is not seen', async () => {
    const repo = copy();
    edit(repo, '.claude/hooks/weakening.mjs', (t) => t.replace(/^export function scanDiff\(.*\) \{/m, '$&\n  return [];'));
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(r.status, 1);
    assert.equal(layers(r.stdout).S6, 'FAIL', r.stdout);
    assert.equal(layers(r.stdout).S10, 'FAIL', r.stdout);
    assert.match(r.stdout, /marcatore di skip aggiunto non blocca/);
  });

  it('FAIL: the Stop lets a red check through', async () => {
    const repo = copy();
    edit(repo, '.claude/hooks/stop-check.mjs', (t) => t.replace('if (run.status !== 0) {', 'if (false) {'));
    commitAll(repo);
    const r = await expectOnly(repo, 'S6');
    assert.match(r.stdout, /check rosso: lo Stop lascia chiudere il turno/);
  });

  it('FAIL: an action not pinned to a SHA', async () => {
    const repo = copy();
    edit(repo, '.github/workflows/harness.yml', (t) => t.replace(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v4'));
    commitAll(repo);
    const r = await expectOnly(repo, 'S9');
    assert.match(r.stdout, /actions\/checkout@v4/);
  });

  it('FAIL: CODEOWNERS still has the @OWNER placeholder, or is missing; another place the platform reads is accepted', async () => {
    const placeholder = copy();
    edit(placeholder, '.github/CODEOWNERS', (t) => t.replace(/^\/\.claude\/harness\.json .*$/m, '/.claude/harness.json @OWNER'));
    commitAll(placeholder);
    assert.match((await expectOnly(placeholder, 'S9')).stdout, /\.github\/CODEOWNERS.*@OWNER/);

    const missing = copy();
    fs.rmSync(path.join(missing, '.github', 'CODEOWNERS'));
    commitAll(missing);
    assert.match((await expectOnly(missing, 'S9')).stdout, /manca CODEOWNERS/);

    const moved = copy();
    fs.renameSync(path.join(moved, '.github', 'CODEOWNERS'), path.join(moved, 'CODEOWNERS'));
    commitAll(moved);
    assert.equal(layers((await verify(moved)).stdout).S9, 'PASS');

    // A file with only comments, or with rules that name nobody, leaves nobody to ask either.
    for (const text of ['# owners to come\n\n', '/.claude/harness.json\n/.claude/hooks/**\n']) {
      const empty = copy();
      write(empty, '.github/CODEOWNERS', text);
      commitAll(empty);
      assert.match((await expectOnly(empty, 'S9')).stdout, /\.github\/CODEOWNERS non assegna nessun owner/, JSON.stringify(text));
    }

    // L-4: the last matching rule wins, so a later rule without owners takes the owner away from protected files.
    const dropped = copy();
    edit(dropped, '.github/CODEOWNERS', (t) => `${t}/.claude/\n`);
    commitAll(dropped);
    assert.match((await expectOnly(dropped, 'S9')).stdout, /\.github\/CODEOWNERS ha regole senza owner.*"\/\.claude\/"/);
    // GitHub has no sections: "[Docs] @team" is a rule there, and the ownerless rule under it still drops the owner.
    const section = copy();
    edit(section, '.github/CODEOWNERS', (t) => `${t}[Docs] @demo-org/writers\n/.claude/\n`);
    commitAll(section);
    assert.match((await expectOnly(section, 'S9')).stdout, /\.github\/CODEOWNERS ha regole senza owner.*"\/\.claude\/"/);
  });

  it('FAIL: .env readable', async () => {
    const repo = copy();
    editJson(repo, '.claude/settings.json', (s) => ({ ...s, permissions: { ...s.permissions, deny: s.permissions.deny.filter((r) => r !== 'Read(./.env)') } }));
    commitAll(repo);
    const r = await expectOnly(repo, 'S7');
    assert.match(r.stdout, /Read\(\.\/\.env\)/);
  });

  it('FAIL: .env.example denied', async () => {
    const repo = copy();
    editJson(repo, '.claude/settings.json', (s) => ({ ...s, permissions: { ...s.permissions, deny: [...s.permissions.deny, 'Read(./.env.*)'] } }));
    commitAll(repo);
    await expectOnly(repo, 'S7');
  });

  it('FAIL: hooks switched off in the local or the project settings; WARN in the user settings', async () => {
    const local = copy();
    write(local, '.claude/settings.local.json', '{ "disableAllHooks": true }\n');
    const r = await verify(local);
    assert.equal(r.status, 1);
    for (const n of ['S4', 'S5', 'S6', 'S7']) assert.equal(layers(r.stdout)[n], 'FAIL', r.stdout);
    assert.match(r.stdout, /settings\.local\.json ha "disableAllHooks": true/);

    const project = copy();
    editJson(project, '.claude/settings.json', (s) => ({ ...s, disableAllHooks: true }));
    commitAll(project);
    assert.equal(layers((await verify(project)).stdout).S4, 'FAIL');

    const userHome = mkTemp('agent-harness-verify-home-');
    write(userHome, '.claude/settings.json', '{ "disableAllHooks": true, "env": { "HARNESS_NO_STOP_CHECK": "1" } }\n');
    const user = await verify(fixture, { HOME: userHome, USERPROFILE: userHome });
    assert.equal(user.status, 0, user.stdout);
    assert.equal(layers(user.stdout).S4, 'WARN');
    assert.match(user.stdout, /HARNESS_NO_STOP_CHECK/);
    assert.doesNotMatch(user.stdout, /"1"/);
  });

  it('FAIL: a malformed line in the harness log, or a rule that is not a file', async () => {
    const repo = copy();
    edit(repo, 'docs/harness-log.md', (t) => `${t}- 2026-11-14 qualcosa senza i separatori\n- 2026-11-14 · import nel posto sbagliato · causa: regola lontana · layer: regola .claude/rules/manca.md\n`);
    commitAll(repo);
    const r = await expectOnly(repo, 'S11');
    assert.match(r.stdout, /2 righe non valide/);
    assert.match(r.stdout, /manca\.md": non è un file del repo/);
  });

  it('S11: a rule file with paths that find tracked files passes', async () => {
    const repo = copy();
    write(repo, '.claude/rules/test.md', '---\npaths:\n  - "test/**/*.mjs"\n---\nI test usano node:test.\n');
    edit(repo, 'docs/harness-log.md', (t) => `${t}- 2026-11-14 · test con vitest · causa: regola non scritta · layer: regola .claude/rules/test.md\n`);
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(layers(r.stdout).S11, 'PASS', r.stdout);
  });

  it('FAIL: the hook command in settings is not the fixed literal', async () => {
    const repo = copy();
    edit(repo, '.claude/settings.json', (t) => t.replace('node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/file-check.mjs\\"', 'node .claude/hooks/file-check.mjs'));
    commitAll(repo);
    const r = await expectOnly(repo, 'S5');
    assert.match(r.stdout, /diverso dal letterale fisso/);
  });

  it('FAIL: the pre-commit lets a secret through; not installed is FAIL, WARN in a linked worktree', async () => {
    const leaky = copy();
    write(leaky, '.claude/hooks/pre-commit.mjs', '// sabotaged\n');
    commitAll(leaky);
    const r = await expectOnly(leaky, 'S8');
    assert.match(r.stdout, /segreto sintetico è passato/);

    const off = copy();
    git(off, 'config', '--unset', 'core.hooksPath');
    assert.match((await expectOnly(off, 'S8')).stdout, /core\.hooksPath \.githooks/);

    const linked = path.join(mkTemp('agent-harness-verify-wt-'), 'wt');
    assert.equal(git(off, 'worktree', 'add', '-q', linked).status, 0);
    const wt = await verify(linked);
    assert.equal(layers(wt.stdout).S8, 'WARN', wt.stdout);
  });

  it('S1: a long AGENTS.md, a dead link, a missing block or a missing import fail', async () => {
    const repo = copy();
    edit(repo, 'AGENTS.md', (t) => t.replace('## Limiti di autonomia', '## Limiti').concat('[x](docs/manca.md)\n', 'riga\n'.repeat(150)));
    edit(repo, 'CLAUDE.md', () => '# niente import\n');
    commitAll(repo);
    const r = await expectOnly(repo, 'S1');
    assert.match(r.stdout, /righe: al massimo 150/);
    assert.match(r.stdout, /docs\/manca\.md/);
    assert.match(r.stdout, /Limiti di autonomia/);
    assert.match(r.stdout, /@AGENTS\.md/);
  });

  // Field test B9: an AGENTS.md left by another harness passed S1 and S11, with a learn command of that harness and
  // a Stop described with hooks that no longer exist. Lines in HTML comments are not instructions.
  it('WARN: AGENTS.md lines that name another harness\'s commands or hook files that do not exist', async () => {
    const repo = copy();
    edit(repo, 'AGENTS.md', (t) => t.replace('## Limiti di autonomia', 'Lo Stop lancia `.claude/hooks/check-all.mjs`, il pre-commit `.githooks/pre-commit`.\n<!-- `.claude/hooks/old.mjs` -->\n\n## Limiti di autonomia')
      .concat('Procedura completa: `/ai-native-harness:learn`.\n'));
    commitAll(repo);
    const r = await verify(repo);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const [name, status] of Object.entries(layers(r.stdout))) assert.equal(status, ['S1', 'S11'].includes(name) ? 'WARN' : 'PASS', `${name} in\n${r.stdout}`);
    const lines = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8').split('\n');
    const at = (needle) => lines.findIndex((l) => l.includes(needle)) + 1;
    assert.match(r.stdout, new RegExp(`WARN: AGENTS\\.md[^\\n]*riga ${at('check-all.mjs')} \\("\\.claude/hooks/check-all\\.mjs"\\)`));
    assert.match(r.stdout, new RegExp(`WARN: AGENTS\\.md[^\\n]*riga ${at('/ai-native-harness:')} \\("/ai-native-harness:learn"\\)`));
    assert.doesNotMatch(r.stdout, /old\.mjs|githooks\/pre-commit"/, 'a comment, or a hook that exists, is not stale');
  });

  it('S9 GitLab: an image without digest fails; a digest pinned more than 90 days ago warns', async () => {
    const repo = copy();
    const sha = 'a'.repeat(64);
    write(repo, '.gitlab-ci.yml', `check:\n  # node · pinned: 2020-01-01\n  image: node:22@sha256:${sha}\n  script:\n    - node scripts/check.mjs\n`);
    fs.copyFileSync(path.join(repo, '.github', 'CODEOWNERS'), path.join(repo, 'docs', 'CODEOWNERS')); // GitLab does not read .github/
    commitAll(repo);
    const old = await verify(repo);
    assert.equal(layers(old.stdout).S9, 'WARN', old.stdout);
    assert.match(old.stdout, /fissato il 2020-01-01/);
    edit(repo, '.gitlab-ci.yml', (t) => t.replace(`@sha256:${sha}`, ''));
    commitAll(repo);
    const loose = await verify(repo);
    assert.equal(layers(loose.stdout).S9, 'FAIL', loose.stdout);
    // L-4 on GitLab: a section with default owners gives them to the rules under it; one without owners does not.
    edit(repo, 'docs/CODEOWNERS', (t) => `${t}[Docs] @demo-org/writers\n/docs/\n`);
    commitAll(repo);
    assert.doesNotMatch((await verify(repo)).stdout, /docs\/CODEOWNERS ha regole senza owner/);
    edit(repo, 'docs/CODEOWNERS', (t) => `${t}[Other]\n/.claude/\n`);
    commitAll(repo);
    assert.match((await verify(repo)).stdout, /docs\/CODEOWNERS ha regole senza owner.*"\/\.claude\/"/);
  });

  it('the Stop probe gives up RED without writing to the user\'s give-up log', async () => {
    const userTmp = mkTemp('agent-harness-verify-usertmp-');
    const r = await verify(fixture, { TMP: userTmp, TEMP: userTmp, TMPDIR: userTmp, XDG_RUNTIME_DIR: userTmp });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const dir of ['agent-harness-stop', 'agent-harness']) assert.ok(!fs.existsSync(path.join(userTmp, dir, 'stop-rosso.log')), dir);
  });

  it('WARN: HARNESS_NO_STOP_CHECK in the environment', async () => {
    const r = await verify(fixture, { HARNESS_NO_STOP_CHECK: '1' });
    assert.equal(layers(r.stdout).S6, 'WARN', r.stdout);
  });

  it('INFO: the global rules hook is recognised from its path in the user settings', async () => {
    const userHome = mkTemp('agent-harness-verify-home-');
    write(userHome, '.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'py -3 ~/.claude/hooks/regole.py' }] }] } }));
    const r = await verify(fixture, { HOME: userHome, USERPROFILE: userHome });
    assert.match(r.stdout, /^INFO {2}hook globale delle regole: registrato/m);
    assert.doesNotMatch(r.stdout, /regole\.py/);
  });

  it('exits 2 outside a git repo', async () => {
    const r = await verify(mkTemp('agent-harness-verify-nogit-'));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Non è un repo git/);
  });
});
