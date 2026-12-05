// The temporary copy verify works in: no credential file is copied, and an interrupt removes the copy and its links
// without touching what they point to. Also the checks verify exports that need no adapted repo (brokenHooks).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { brokenHooks, makeSandbox, removeSandbox } from '../skills/verify/scripts/verify.mjs';
import { PLUGIN, makeRepo, tempDir, write } from './helpers.mjs';

const VERIFY = path.join(PLUGIN, 'skills', 'verify', 'scripts', 'verify.mjs');

test('verify sandbox: credential files never reach the temporary copy', (t) => {
  const credentials = ['.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.pgpass', 'credentials.json', 'infra/prod.tfvars', 'infra/prod.tfvars.json', '.env.local', '.dev.vars', 'workers/api/.dev.vars.production', 'certs/server.key',
    'credentials', '.aws/credentials', '.docker/config.json', 'deploy/.docker/config.json', 'kubeconfig', '.kube/config', 'ops/.kube/config', 'vpn/office.ovpn'];
  const repo = makeRepo(t, { files: Object.fromEntries(credentials.map((rel) => [rel, 'token=placeholder\n'])) });
  const box = makeSandbox(repo);
  try {
    for (const rel of credentials) assert.ok(!fs.existsSync(path.join(box.dir, ...rel.split('/'))), `${rel} was copied`);
    assert.ok(fs.existsSync(path.join(box.dir, 'src', 'app.ts')), 'an ordinary file was not copied');
  } finally {
    removeSandbox(box);
  }
  assert.ok(!fs.existsSync(box.base));
});

// Field test B7: the copy had only the files git sees, so a Nuxt repo's .nuxt (ignored, written by nuxt prepare)
// was missing: types and test went red in the copy and green in the worktree. The generated folders are copied,
// never linked (a tool there would write into the repo), without secrets or build output.
test('verify sandbox: generated framework folders that git ignores are copied, not linked, without secrets or build output', (t) => {
  const repo = makeRepo(t, { files: { '.gitignore': '.nuxt\n.svelte-kit\n.quasar\n' } });
  write(repo, '.nuxt/tsconfig.app.json', '{}\n');
  write(repo, '.nuxt/types/imports.d.ts', 'export {};\n');
  write(repo, '.nuxt/.env', 'TOKEN=placeholder\n');
  write(repo, '.nuxt/dist/server/index.mjs', 'export {};\n');
  write(repo, '.svelte-kit/tsconfig.json', '{}\n');
  // Field test v0.2.1: a Quasar repo's tsconfig.json extends .quasar/tsconfig.json.
  write(repo, '.quasar/tsconfig.json', '{}\n');
  const box = makeSandbox(repo);
  try {
    const at = (rel) => path.join(box.dir, ...rel.split('/'));
    for (const rel of ['.nuxt/tsconfig.app.json', '.nuxt/types/imports.d.ts', '.svelte-kit/tsconfig.json', '.quasar/tsconfig.json']) assert.ok(fs.existsSync(at(rel)), `${rel} was not copied`);
    assert.ok(!fs.lstatSync(at('.nuxt')).isSymbolicLink(), '.nuxt is a link into the repo');
    assert.ok(!fs.existsSync(at('.nuxt/.env')), 'a secret was copied');
    assert.ok(!fs.existsSync(at('.nuxt/dist')), 'build output was copied');
  } finally {
    removeSandbox(box);
  }
});

// Field test B6: hooks of another harness stayed registered after setup replaced their ./lib.mjs. Every call ended
// in a SyntaxError at import while S4-S6 passed. A missing script, one that does not parse and one that imports a
// name lib.mjs no longer has are named, on the layer of their event; a hook that works, and ours, are not.
test('verify: registered hooks that fail on every call are named, without running them', (t) => {
  const repo = makeRepo(t, { files: {
    '.claude/hooks/check-all.mjs': "import { asOutput, loadConfig as load } from './lib.mjs';\nprocess.exit(load ? 0 : 1);\n",
    '.claude/hooks/broken.mjs': 'export const x = ;\n',
    '.claude/hooks/fine.mjs': "import { loadConfig } from './lib.mjs';\nconsole.log(typeof loadConfig);\n",
    '.claude/settings.json': JSON.stringify({ hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR"/.claude/hooks/check-all.mjs' }] }],
      PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/broken.mjs"' }] }],
      PreToolUse: [
        { matcher: 'Read|Grep', hooks: [{ type: 'command', command: 'node .claude/hooks/gone.mjs' }] },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.mjs"' }, { type: 'command', command: 'node .claude/hooks/fine.mjs' }] },
      ],
    } }),
    '.claude/settings.local.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/gone.mjs' }] }] } }),
  } });
  const found = brokenHooks(repo);
  const one = (pattern) => {
    const hits = found.filter((f) => pattern.test(f.text));
    assert.equal(hits.length, 1, `${pattern} in\n${found.map((f) => f.text).join('\n')}`);
    return hits[0];
  };
  assert.equal(one(/^\.claude\/settings\.json: Stop[^\n]*check-all\.mjs importa da \.\/lib\.mjs asOutput,? /).layer, 6);
  assert.equal(one(/^\.claude\/settings\.json: PostToolUse su Edit\|Write[^\n]*broken\.mjs non passa node --check/).layer, 5);
  assert.equal(one(/^\.claude\/settings\.json: PreToolUse su Read\|Grep[^\n]*gone\.mjs non esiste/).layer, 7);
  assert.equal(one(/^\.claude\/settings\.local\.json: SessionStart[^\n]*gone\.mjs non esiste/).layer, 4);
  assert.equal(found.length, 4, found.map((f) => f.text).join('\n'));
  assert.ok(found.every((f) => !f.text.includes(repo)), 'an absolute path in a message');
});

// Security review L3: each "import {" without its "}" made the named-import scan read to the end of the file. A
// registered hook (it passes node --check) of one named import and then "// import {" lines stalled verify for
// minutes; ~1 MiB took 40 s. The scan is linear, and the named import is still read.
test('verify: a hook full of unclosed "import {" lines is read fast; its named import is still read', (t) => {
  const repo = makeRepo(t, { files: {
    '.claude/hooks/slow.mjs': `import { notInOurLib } from './lib.mjs';\nconsole.log(notInOurLib);\n${'// import { a, b\n'.repeat(60_000)}`,
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/slow.mjs' }] }] } }),
  } });
  const started = Date.now();
  const found = brokenHooks(repo);
  assert.ok(Date.now() - started < 15_000, `brokenHooks took ${Date.now() - started} ms`);
  assert.equal(found.length, 1, found.map((f) => f.text).join('\n'));
  assert.match(found[0].text, /slow\.mjs importa da \.\/lib\.mjs notInOurLib/);
});

// Security review L6: `node --check` parses without running the file, but Node applies NODE_OPTIONS first, and a
// "--require ./pre.cjs" there ran a repo file. verify starts it without the variable.
test('verify: the parse check of a registered hook runs nothing, NODE_OPTIONS included', (t) => {
  const repo = makeRepo(t, { files: {
    'pre.cjs': "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran.txt'), 'x');\n",
    '.claude/hooks/other.mjs': 'export const x = 1;\n',
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/other.mjs' }] }] } }),
  } });
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--require ./pre.cjs';
  try {
    assert.deepEqual(brokenHooks(repo), []);
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
  assert.ok(!fs.existsSync(path.join(repo, 'ran.txt')), 'the NODE_OPTIONS preload ran');
});

for (const [signal, code] of [['SIGINT', 130], ['SIGHUP', 129]]) test(`verify sandbox: ${signal} removes the copy and the node_modules link, never the real node_modules`, (t) => {
  const repo = makeRepo(t, { files: { '.gitignore': 'node_modules/\n' } });
  write(repo, 'node_modules/keep/index.js', 'module.exports = 1;\n');
  const tmp = tempDir(t, 'agent-harness-tmp-');
  // Delivers the interrupt from inside the process once the copy exists: the same handler a real Ctrl+C reaches,
  // and the only way to reach it on Windows, where a signal from outside cannot be caught.
  const preload = write(tempDir(t), 'interrupt.cjs', `const fs = require('node:fs');
const os = require('node:os');
const timer = setInterval(() => {
  if (fs.readdirSync(os.tmpdir()).some((n) => n.startsWith('agent-harness-verify-'))) {
    clearInterval(timer);
    process.emit('${signal}', '${signal}');
  }
}, 20);
timer.unref();
`);
  const r = spawnSync(process.execPath, ['--require', preload, VERIFY, '--repo', repo], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 300_000,
    env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, GIT_TERMINAL_PROMPT: '0' },
  });
  assert.equal(r.status, code, `verify ended with ${r.status}: ${r.stderr}`);
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('agent-harness-verify-')), [], 'the temporary copy was left behind');
  assert.ok(fs.existsSync(path.join(repo, 'node_modules', 'keep', 'index.js')), 'the real node_modules was touched');
});
