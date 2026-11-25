// write-status.mjs: from AI-READINESS.md to .claude/harness-status.json (schema 2), and the contract the second
// brain's reader relies on. Set HARNESS_PROGETTI to the path of harness-progetti.py to run the reader as well.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { checkStatusText, layerApplied, localToday, readChecklist } from '../skills/audit/scripts/write-status.mjs';
import { SETTINGS_FRAGMENTS, mergeSettings } from '../skills/setup/scripts/apply-layer.mjs';
import { WRITE_STATUS, git, tempDir } from './helpers.mjs';

const CHECKLIST = readChecklist();
const STATUS_KEYS = ['commit', 'date', 'estensioni_pass', 'estensioni_totale', 'fail', 'fail_alta', 'harness', 'na', 'pass', 'schema', 'strati_mancanti'];

/** One report entry, with priority and layer from the checklist unless overridden. */
function entry(id, { stato = 'PASS', priorita, strato, split = false } = {}) {
  const expected = CHECKLIST[id];
  const p = priorita ?? (expected.high ? 'Alta' : 'Bassa');
  const s = strato ?? `S${expected.layer}`;
  const fields = split ? [`  - Stato: ${stato}`, `  - Priorità: ${p}`, `  - Strato: ${s}`] : [`  - ${stato === null ? '' : `Stato: ${stato} · `}Priorità: ${p} · Strato: ${s}`];
  return [`- [${stato === 'FAIL' ? ' ' : 'x'}] ${id}. Voce ${id}: mario.rossi@example.com, C:\\Users\\mario\\repo`, ...fields, '  - Prova: Stato: FAIL · nel testo della prova', ''].join('\n');
}

function report({ overrides = {}, skip = [], extensions = Array(7).fill({}), date = '2026-11-11', extra = '', bom = false } = {}) {
  const core = [];
  for (let n = 1; n <= 46; n += 1) if (!skip.includes(n)) core.push(entry(String(n), overrides[n]));
  const ext = extensions ? ['## Estensioni', '', ...extensions.map((e, i) => entry(`E${i + 1}`, e))] : [];
  const text = ['# AI-READINESS', '', ...(date ? [`**Data:** ${date}`] : []), '**Repo:** demo', '', '## Contesto', '', ...core, ...ext, extra].join('\n');
  return bom ? `\uFEFF${text}` : text;
}

function makeDir(t) {
  const root = tempDir(t, 'harness status ');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  return { root, repo, statusFile: path.join(repo, '.claude', 'harness-status.json') };
}

function run(repo, ...args) {
  const r = spawnSync(process.execPath, [WRITE_STATUS, repo, ...args], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.error, undefined);
  return r;
}

const readStatus = (fx) => JSON.parse(fs.readFileSync(fx.statusFile, 'utf8'));

test('checklist: 46 questions and E1-E7, each with a priority and a layer from S1 to S11', () => {
  const ids = Object.keys(CHECKLIST);
  assert.deepEqual(ids, [...Array.from({ length: 46 }, (_, i) => String(i + 1)), ...Array.from({ length: 7 }, (_, i) => `E${i + 1}`)]);
  for (const id of ids) assert.ok(CHECKLIST[id].layer >= 1 && CHECKLIST[id].layer <= 11, id);
});

test('status: counts PASS/FAIL/N/A, high-priority FAILs and the missing layers, schema 2', (t) => {
  const fx = makeDir(t);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ overrides: { 2: { stato: 'FAIL' }, 13: { stato: 'FAIL', split: true }, 24: { stato: 'FAIL' }, 43: { stato: 'N/A' }, 44: { stato: 'N/A' } } }));
  const r = run(fx.repo);
  assert.equal(r.status, 0, r.stderr);
  const status = readStatus(fx);
  assert.deepEqual(Object.keys(status).sort(), STATUS_KEYS);
  assert.deepEqual(
    { ...status, commit: 'x' },
    { schema: 2, harness: 'agent-harness', date: '2026-11-11', commit: 'x', pass: 41, fail: 3, na: 2, fail_alta: 2, estensioni_pass: 7, estensioni_totale: 7, strati_mancanti: [1, 3] },
  );
  assert.equal(status.commit, null, 'not a git repo: no commit');
  const bytes = fs.readFileSync(fx.statusFile);
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM written');
  assert.deepEqual(checkStatusText(bytes.toString('utf8')), []);
});

test('status: extensions are a second number; N/A ones do not count in the total', (t) => {
  const fx = makeDir(t);
  const extensions = [{}, { stato: 'FAIL' }, { stato: 'FAIL' }, {}, { stato: 'N/A' }, {}, { stato: 'FAIL' }];
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ extensions }));
  assert.equal(run(fx.repo).status, 0);
  const status = readStatus(fx);
  assert.equal(status.pass, 46);
  assert.equal(status.estensioni_pass, 3);
  assert.equal(status.estensioni_totale, 6);
  assert.deepEqual(status.strati_mancanti, [3, 11]);
});

test('status: a report with a BOM is read; the short commit of a git repo is kept', (t) => {
  const fx = makeDir(t);
  git(fx.repo, 'init', '-q');
  if (git(fx.repo, 'commit', '-q', '--allow-empty', '-m', 'init').status !== 0) return t.skip('git commit not available');
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ bom: true }));
  assert.equal(run(fx.repo).status, 0);
  assert.match(readStatus(fx).commit, /^[0-9a-f]{7,40}$/);
});

// Field test B8: after setup the audit FAILs that are about the project (no knip, no feature flags) proposed again
// the layers already applied. A layer in place is never missing; one with a FAIL and not in place still is.
test('status: a layer already applied is not missing, even with a FAIL on one of its questions', (t) => {
  const fx = makeDir(t);
  const firstOf = (layer) => Object.keys(CHECKLIST).find((id) => !id.startsWith('E') && CHECKLIST[id].layer === layer);
  const failing = [1, 3, 4, 7, 11].map(firstOf);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ overrides: Object.fromEntries(failing.map((id) => [id, { stato: 'FAIL' }])) }));
  assert.equal(run(fx.repo).status, 0);
  assert.deepEqual(readStatus(fx).strati_mancanti, [1, 3, 4, 7, 11], 'nothing applied: every layer with a FAIL is missing');

  // S1, S4 and S11 in place; S7's guard is registered on writes only, which is S4's hook, not S7's.
  fs.writeFileSync(path.join(fx.repo, 'AGENTS.md'), '# AGENTS.md\n\n## Quando sbagli\n\nUna riga nel registro.\n');
  fs.writeFileSync(path.join(fx.repo, 'CLAUDE.md'), '@AGENTS.md\n');
  fs.mkdirSync(path.join(fx.repo, 'docs'));
  fs.writeFileSync(path.join(fx.repo, 'docs', 'harness-log.md'), '# Registro\n');
  fs.mkdirSync(path.join(fx.repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, '.claude', 'settings.json'), JSON.stringify(mergeSettings({}, SETTINGS_FRAGMENTS[4]), null, 2));
  assert.equal(run(fx.repo).status, 0);
  assert.deepEqual(readStatus(fx).strati_mancanti, [3, 7]);
});

// Security review L4: any .gitlab-ci.yml counted S9 as applied, and any .claude/harness.json S2, another harness's
// too, so strati_mancanti hid a missing CI gate. S9 needs the weakening job S9 writes; S2 a configuration that
// validates. No checklist question is on S2 today: its rule is checked on layerApplied itself.
test('status: another harness\'s CI or harness.json does not count as S9 or S2; ours does', (t) => {
  const fx = makeDir(t);
  const firstOf = (layer) => Object.keys(CHECKLIST).find((id) => !id.startsWith('E') && CHECKLIST[id].layer === layer);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ overrides: { [firstOf(9)]: { stato: 'FAIL' } } }));
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(fx.repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(fx.repo, rel), content);
  };
  put('.gitlab-ci.yml', 'test:\n  script:\n    - npm test\n    # - node .claude/hooks/weakening.mjs --base FETCH_HEAD\n');
  put('.github/workflows/harness.yml', 'name: harness\non: push\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n');
  put('.claude/harness.json', JSON.stringify({ hooks: ['lint'], strict: true }));
  assert.equal(layerApplied(fx.repo, 2), false, 'a foreign harness.json');
  assert.equal(layerApplied(fx.repo, 9), false, 'foreign pipelines');
  assert.equal(run(fx.repo).status, 0);
  assert.deepEqual(readStatus(fx).strati_mancanti, [9], 'foreign CI: S9 still missing');

  const assets = path.join(path.dirname(WRITE_STATUS), '..', '..', 'setup', 'assets');
  put('.claude/harness.json', fs.readFileSync(path.join(assets, 'claude', 'harness.node-ts.json')));
  put('.gitlab-ci.yml', fs.readFileSync(path.join(assets, 'ci', 'gitlab', 'gitlab-ci.yml')));
  assert.equal(layerApplied(fx.repo, 2), true, 'our harness.json');
  assert.equal(layerApplied(fx.repo, 9), true, 'our GitLab pipeline');
  assert.equal(run(fx.repo).status, 0);
  assert.deepEqual(readStatus(fx).strati_mancanti, [], 'ours: applied');
  fs.rmSync(path.join(fx.repo, '.gitlab-ci.yml'));
  assert.equal(layerApplied(fx.repo, 9), false, 'a foreign harness.yml alone');
  put('.github/workflows/harness.yml', fs.readFileSync(path.join(assets, 'ci', 'github', 'harness.yml')));
  assert.equal(layerApplied(fx.repo, 9), true, 'our GitHub workflow');
});

test('status: never copies names, emails or paths from the report', (t) => {
  const fx = makeDir(t);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report());
  assert.equal(run(fx.repo).status, 0);
  const text = fs.readFileSync(fx.statusFile, 'utf8');
  assert.doesNotMatch(text, /mario|example\.com|Users|[A-Za-z]:\\/);
});

const today = localToday();
const tomorrow = (() => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();

const INVALID = [
  ['a missing question', { skip: [17] }, /domanda 17/i],
  ['a question answered twice', { extra: entry('9') }, /domanda 9/i],
  ['an entry without "Stato"', { overrides: { 21: { stato: null } } }, /domanda 21/i],
  ['an unknown status', { overrides: { 21: { stato: 'FORSE' } } }, /domanda 21.*PASS, FAIL o N\/A/is],
  ['a priority that differs from the checklist', { overrides: { 1: { priorita: 'Bassa' } } }, /domanda 1:.*Alta/is],
  ['a layer that differs from the checklist', { overrides: { 18: { strato: 'S1' } } }, /domanda 18:.*S3/is],
  ['a layer out of range', { overrides: { 18: { strato: 'S19' } } }, /domanda 18/i],
  ['a missing date', { date: null }, /\*\*Data:\*\*/],
  ['a date that does not exist', { date: '2026-02-31' }, /\*\*Data:\*\*/],
  ['a date in the future', { date: tomorrow }, /futuro/],
  ['a partial extension section', { extensions: [{}, {}, {}] }, /estension/i],
  ['no extension section', { extensions: null }, /E1, E2, E3, E4, E5, E6, E7/],
];
for (const [name, options, message] of INVALID) {
  test(`status: refuses a report with ${name} and writes nothing`, (t) => {
    const fx = makeDir(t);
    fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report(options));
    const r = run(fx.repo);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, message);
    assert.equal(fs.existsSync(fx.statusFile), false);
  });
}

test('status: an invalid report leaves the previous status untouched', (t) => {
  const fx = makeDir(t);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report());
  assert.equal(run(fx.repo).status, 0);
  const before = fs.readFileSync(fx.statusFile, 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ skip: [1] }));
  assert.equal(run(fx.repo).status, 1);
  assert.equal(fs.readFileSync(fx.statusFile, 'utf8'), before);
});

test('status: refuses a report outside the repo and a symlinked .claude', (t) => {
  const fx = makeDir(t);
  fs.writeFileSync(path.join(fx.root, 'outside.md'), report());
  assert.match(run(fx.repo, '--report', '../outside.md').stderr, /fuori dal repo/);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report());
  const outside = path.join(fx.root, 'outside');
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(fx.repo, '.claude'), 'junction');
  } catch (error) {
    return t.skip(`cannot create a link here: ${error.code}`);
  }
  const r = run(fx.repo);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /link/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

// ------------------------------------------------------------------------------------------- contract of the bytes

const valid = { schema: 2, harness: 'agent-harness', date: '2026-11-01', commit: null, pass: 40, fail: 4, na: 2, fail_alta: 1, estensioni_pass: 3, estensioni_totale: 6, strati_mancanti: [1, 3] };
const text = (over) => JSON.stringify({ ...valid, ...over });

test('contract: a valid status passes', () => {
  assert.deepEqual(checkStatusText(text({})), []);
});

const BAD = [
  ['a BOM', `\uFEFF${text({})}`, /BOM/],
  ['a boolean count', text({ fail_alta: true }), /fail_alta/],
  ['46.0', text({}).replace('"pass":40', '"pass":40.0'), /pass/],
  ['an exponent', text({}).replace('"pass":40', '"pass":4e1'), /pass/],
  ['a string count', text({ na: '2' }), /na/],
  ['a negative count', text({ na: -1, pass: 43 }), /na/],
  ['a duplicated key', text({}).replace('"pass":40', '"pass":1,"pass":40'), /pass/],
  ['a wrong sum', text({ pass: 39 }), /46/],
  ['fail_alta above fail', text({ fail_alta: 5 }), /fail_alta/],
  ['a date in the future', text({ date: tomorrow }), /futuro/],
  ['a date that does not exist', text({ date: '2026-02-30' }), /date/],
  ['schema 1', text({ schema: 1 }), /schema/],
  ['another harness', text({ harness: 'other' }), /harness/],
  ['an unknown key', text({ report: 'x' }), /chiave inattesa/],
  ['unsorted layers', text({ strati_mancanti: [3, 1] }), /strati_mancanti/],
  ['a layer out of range', text({ strati_mancanti: [12] }), /strati_mancanti/],
  ['a commit that is not a SHA', text({ commit: 'main' }), /commit/],
  ['an array root', '[]', /oggetto/],
];
for (const [name, value, message] of BAD) {
  test(`contract: refuses ${name}`, () => {
    const problems = checkStatusText(value, today);
    assert.ok(problems.some((p) => message.test(p)), `${name}: ${problems.join(' | ')}`);
  });
}

test('reader: harness-progetti.py reads the status as conforme or da adeguare', { skip: !process.env.HARNESS_PROGETTI && 'set HARNESS_PROGETTI to the reader script' }, (t) => {
  const python = ['python3', 'py'].find((p) => spawnSync(p, p === 'py' ? ['-3', '--version'] : ['--version'], { timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).status === 0);
  if (!python) return t.skip('python not found');
  const fx = makeDir(t);
  fs.writeFileSync(path.join(fx.repo, 'AI-READINESS.md'), report({ date: today, overrides: { 1: { stato: 'FAIL' } } }));
  assert.equal(run(fx.repo).status, 0);
  const vault = path.join(fx.root, 'vault');
  fs.mkdirSync(path.join(vault, 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'projects', 'demo', 'STATE.md'), `# demo\n- **Repo:** ${fx.repo}\n- **Harness:** adeguare (${today})\n`);
  const args = [...(python === 'py' ? ['-3'] : []), '-I', process.env.HARNESS_PROGETTI, '--vault', vault, '--oggi', today, '--json'];
  const r = spawnSync(python, args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(r.status, 0, r.stderr);
  const [demo] = JSON.parse(r.stdout);
  assert.equal(demo.stato, 'da adeguare');
  assert.equal(demo.report.fail_alta, 1);
});
