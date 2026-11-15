// The temporary copy verify works in: no credential file is copied, and an interrupt removes the copy and its links
// without touching what they point to.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeSandbox, removeSandbox } from '../skills/verify/scripts/verify.mjs';
import { PLUGIN, makeRepo, tempDir, write } from './helpers.mjs';

const VERIFY = path.join(PLUGIN, 'skills', 'verify', 'scripts', 'verify.mjs');

test('verify sandbox: credential files never reach the temporary copy', (t) => {
  const credentials = ['.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.pgpass', 'credentials.json', 'infra/prod.tfvars', 'infra/prod.tfvars.json', '.env.local', 'certs/server.key',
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
