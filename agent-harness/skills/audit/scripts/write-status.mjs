#!/usr/bin/env node
// Writes .claude/harness-status.json from an audit report (AI-READINESS.md).
//
// Why a script and not an instruction to the model: other tools (a dashboard, a script in another repo) read this
// file to know where a project stands, so the numbers must come from the report itself, counted the same way every
// time. Priority and layer of every entry are checked against references/checklist.md, not trusted from the report.
// The file holds numbers, a date and a commit only: nothing is copied from the report text, so no name, e-mail,
// path or secret can reach it.
//
// Usage: node write-status.mjs [repo] [--report <path inside the repo, default AI-READINESS.md>]
// Exit 0 and one summary line on stdout; exit 1 and what to fix on stderr. An invalid report never overwrites a
// previous status file. Time and space: O(lines of the report + lines of the checklist).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProgram, validateConfig } from '../../setup/assets/claude/hooks/lib.mjs';
import { SETTINGS_FRAGMENTS, hookEntries } from '../../setup/scripts/apply-layer.mjs';

const CORE_QUESTIONS = 46;
const EXTENSIONS = 7;
const LAYERS = 11;
const STATUS_FILE = 'harness-status.json';
const MAX_STATUS_BYTES = 64 * 1024;
const CHECKLIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'references', 'checklist.md');

const ENTRY = /^- \[[ xX]\] (E?\d+)\. /;
const HEADING = /^#{1,6} /;
const FIELD_LINE = /^\s+- (.*)$/;
const FIELD = /^(Stato|Priorità|Strato):\s*(.*)$/;
const MAX_FIELD_LINE = 500; // a real answer line is a few dozen characters
const DATE = /^\*\*Data:\*\*\s*(\d{4})-(\d{2})-(\d{2})\s*$/m;

/** A problem the caller can fix: printed as is, without a stack trace. */
class Refusal extends Error {}

const realDate = (y, m, d) => {
  const day = new Date(Date.UTC(y, m - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
};

/** Today in the local calendar, as the vault reader sees it (Python's date.today()). */
export function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** { id: { high, layer } } from the checklist shipped with the plugin. */
export function readChecklist(file = CHECKLIST) {
  const entries = {};
  let id = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const start = line.match(/^- (E?\d+)\. /);
    if (start) id = start[1];
    const meta = id && line.match(/^\s+Priorità: (Alta|Bassa) · Strato: S(\d+)\s*$/);
    if (meta) {
      entries[id] = { high: meta[1] === 'Alta', layer: Number(meta[2]) };
      id = null;
    }
  }
  return entries;
}

function parseArgs(argv) {
  const options = { repo: '.', report: 'AI-READINESS.md' };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--report') {
      i += 1;
      if (!argv[i]) throw new Refusal('--report vuole un percorso, relativo alla radice del repo.');
      options.report = argv[i];
    } else if (argv[i].startsWith('--')) {
      throw new Refusal(`Opzione sconosciuta: ${argv[i]}. Uso: write-status.mjs [repo] [--report <percorso>]`);
    } else positional.push(argv[i]);
  }
  if (positional.length > 1) throw new Refusal('Un solo repo per volta. Uso: write-status.mjs [repo] [--report <percorso>]');
  if (positional.length === 1) options.repo = positional[0];
  return options;
}

/** True when `child` is strictly inside `parent`. Both must already be resolved. */
function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readReport(repo, reportArg) {
  const wanted = path.resolve(repo, reportArg);
  if (!isInside(repo, wanted)) throw new Refusal(`Il report "${reportArg}" è fuori dal repo: indica un percorso dentro la radice del repo.`);
  if (!fs.existsSync(wanted)) {
    throw new Refusal(`Non trovo ${reportArg}. Esegui prima /agent-harness:audit, che scrive il report (default AI-READINESS.md), poi rilancia questo script.`);
  }
  if (path.extname(wanted).toLowerCase() !== '.md') throw new Refusal(`Il report deve essere un file .md: "${reportArg}" non lo è.`);
  // A link inside the repo may still point outside it. Everything after this line uses the resolved path, so the
  // file that was checked is the file that is read.
  const real = fs.realpathSync(wanted);
  if (!isInside(repo, real)) throw new Refusal(`Il report "${reportArg}" è un link che porta fuori dal repo: non lo leggo.`);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Refusal(`Il report "${reportArg}" non è un file.`);
  // A hard link cannot be told apart from the file it shares content with, and that file may live outside the repo.
  if (stat.nlink > 1) throw new Refusal(`Il report "${reportArg}" ha più di un nome sul disco (hard link): non lo leggo. Copialo in un file suo.`);
  return fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
}

/** Splits the report into entries: { id, fields } for every "- [x] 12. ..." block. */
function parseEntries(text) {
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const start = line.match(ENTRY);
    if (start) {
      current = { id: start[1], fields: {} };
      entries.push(current);
    } else if (HEADING.test(line)) {
      current = null;
    } else if (current && line.length <= MAX_FIELD_LINE) {
      const body = line.match(FIELD_LINE)?.[1];
      // Only a line that starts with a label carries fields ("Stato: PASS · Priorità: Alta · Strato: S1");
      // a "Prova:" line that happens to contain "Stato:" further on does not.
      if (!body || !FIELD.test(body)) continue;
      for (const part of body.split(' · ')) {
        const field = part.match(FIELD);
        // First value wins: a later line with the same label must not rewrite the answer.
        if (field && !(field[1] in current.fields)) current.fields[field[1]] = field[2].trim();
      }
    }
  }
  return entries;
}

const label = (id) => (id.startsWith('E') ? `Estensione ${id}` : `Domanda ${id}`);

/** Checks every entry and returns the answers; throws one Refusal listing everything to fix. */
function validate(entries, text, checklist, today) {
  const problems = [];
  const answers = new Map();
  for (const { id, fields } of entries) {
    if (answers.has(id)) {
      problems.push(`${label(id)}: compare due volte, tienine una sola.`);
      continue;
    }
    const expected = checklist[id];
    if (!expected) {
      problems.push(`${label(id)}: non esiste nella checklist (domande 1–${CORE_QUESTIONS}, estensioni E1–E${EXTENSIONS}).`);
      continue;
    }
    const status = fields.Stato;
    if (status === undefined) problems.push(`${label(id)}: manca "Stato: PASS | FAIL | N/A".`);
    // The value found is never echoed: it is report text, and may be a secret or a terminal escape sequence.
    else if (!['PASS', 'FAIL', 'N/A'].includes(status)) problems.push(`${label(id)}: "Stato" deve essere PASS, FAIL o N/A.`);
    const priority = expected.high ? 'Alta' : 'Bassa';
    if (fields.Priorità !== priority) problems.push(`${label(id)}: "Priorità" deve essere ${priority}, come nella checklist.`);
    const layers = (fields.Strato ?? '').match(/\d+/g)?.map(Number) ?? [];
    if (layers.length !== 1 || layers[0] !== expected.layer) problems.push(`${label(id)}: "Strato" deve essere S${expected.layer}, come nella checklist.`);
    answers.set(id, { status, high: expected.high, layer: expected.layer });
  }

  for (let n = 1; n <= CORE_QUESTIONS; n += 1) {
    if (!answers.has(String(n))) problems.push(`Manca la domanda ${n}: il report risponde a tutte le ${CORE_QUESTIONS} domande di references/checklist.md.`);
  }
  const extensionIds = Array.from({ length: EXTENSIONS }, (_, i) => `E${i + 1}`);
  const missingExtensions = extensionIds.filter((id) => !answers.has(id));
  if (missingExtensions.length > 0) problems.push(`Mancano le estensioni ${missingExtensions.join(', ')}: il report ha tutte le ${CORE_QUESTIONS} domande e tutte le ${EXTENSIONS} estensioni.`);

  const date = text.match(DATE);
  const iso = date && `${date[1]}-${date[2]}-${date[3]}`;
  if (!date || !realDate(Number(date[1]), Number(date[2]), Number(date[3]))) problems.push('Nell\'intestazione serve la riga "**Data:** AAAA-MM-GG" con una data che esiste.');
  else if (iso > today) problems.push(`La data del report (${iso}) è nel futuro: usa la data di oggi.`);

  if (problems.length > 0) throw new Refusal(`Il report non è valido, non scrivo ${STATUS_FILE}:\n- ${problems.join('\n- ')}`);
  return { answers, date: iso, extensionIds };
}

/**
 * True when a layer is already in the repo, read from its files only (no hook, no check runs here). A FAIL on a
 * question of an applied layer is about the project, and running setup again would not change it: verify judges
 * whether the layer works. S4-S7: their fixed hook command is registered in .claude/settings.json.
 */
const OUR_CI_GATE = /^\s*(?:-\s*)?(?:run:\s*)?node \.claude\/hooks\/weakening\.mjs --base\b/m;

export function layerApplied(repo, layer) {
  const has = (rel) => fs.existsSync(path.join(repo, ...rel.split('/')));
  const text = (rel) => (has(rel) ? fs.readFileSync(path.join(repo, ...rel.split('/')), 'utf8') : '');
  const json = (rel) => {
    try {
      return JSON.parse(text(rel).replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
  };
  if (SETTINGS_FRAGMENTS[layer]) {
    const registered = hookEntries(json('.claude/settings.json'));
    // As verify reads it: the matcher names at least the layer's tools.
    const covers = (matcher, want) => (want ?? '').split('|').filter(Boolean).every((tool) => matcher.split('|').map((s) => s.trim()).includes(tool));
    return Object.entries(SETTINGS_FRAGMENTS[layer].hooks).every(([event, entries]) => entries.every((want) => registered.some((h) => h.event === event
      && covers(h.matcher, want.matcher) && h.command === want.hooks[0].command)));
  }
  switch (layer) {
    case 1: return has('AGENTS.md') && /^@AGENTS\.md\s*$/m.test(text('CLAUDE.md'));
    // Security review L4: another harness's file of the same name is not this layer.
    case 2:
      try {
        return Boolean(validateConfig(json('.claude/harness.json')));
      } catch {
        return false;
      }
    case 3: {
      const file = json('.claude/harness.json')?.check?.file;
      return typeof file === 'string' && !file.split('/').includes('..') ? has(file) : has('scripts/check.mjs') || has('scripts/check.py');
    }
    case 8: return has('.githooks/pre-commit') && has('.claude/hooks/pre-commit.mjs');
    // The weakening gate is the job S9 writes on both platforms: any other pipeline leaves the layer missing.
    case 9: return ['.github/workflows/harness.yml', '.gitlab-ci.yml'].some((rel) => OUR_CI_GATE.test(text(rel)));
    case 10: return has('.claude/agents/adversarial-reviewer.md') && has('.claude/commands/adversarial-review.md');
    case 11: return has('docs/harness-log.md') && /^## Quando sbagli\s*$/m.test(text('AGENTS.md'));
    default: return false;
  }
}

function summarize({ answers, date, extensionIds }, commit, applied = () => false) {
  const core = [...answers].filter(([id]) => !id.startsWith('E')).map(([, answer]) => answer);
  const extensions = extensionIds.filter((id) => answers.has(id)).map((id) => answers.get(id));
  const count = (list, status) => list.filter((a) => a.status === status).length;
  const failed = [...core, ...extensions].filter((a) => a.status === 'FAIL');
  return {
    schema: 2,
    harness: 'agent-harness',
    date,
    commit,
    pass: count(core, 'PASS'),
    fail: count(core, 'FAIL'),
    na: count(core, 'N/A'),
    fail_alta: core.filter((a) => a.status === 'FAIL' && a.high).length,
    estensioni_pass: count(extensions, 'PASS'),
    // N/A extensions cannot apply to this repo: they do not count against it.
    estensioni_totale: extensions.length - count(extensions, 'N/A'),
    // A layer with a FAIL that is not in place yet: the ones setup proposes.
    strati_mancanti: [...new Set(failed.map((a) => a.layer))].filter((n) => !applied(n)).sort((a, b) => a - b),
  };
}

const STATUS_KEYS = ['schema', 'harness', 'date', 'commit', 'pass', 'fail', 'na', 'fail_alta', 'estensioni_pass', 'estensioni_totale', 'strati_mancanti'];

/**
 * The contract of harness-status.json, checked on the bytes as they are written: what the second brain's reader
 * accepts, plus the schema-2 keys. Returns the list of problems, empty when the text is valid.
 * On the text and not only on the parsed value: JSON.parse turns 46.0 into 46 and keeps the last of two equal keys.
 */
export function checkStatusText(text, today = localToday()) {
  if (typeof text !== 'string') return ['non è testo'];
  if (text.charCodeAt(0) === 0xfeff) return ['inizia con un BOM: il lettore apre il file in utf-8 e lo scarterebbe'];
  if (Buffer.byteLength(text) > MAX_STATUS_BYTES) return ['pesa più di 64 KiB'];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return ['non è JSON valido'];
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ['la radice non è un oggetto'];
  const problems = [];
  for (const key of Object.keys(value)) if (!STATUS_KEYS.includes(key)) problems.push(`chiave inattesa ${JSON.stringify(key.slice(0, 40))}`);
  for (const key of ['pass', 'fail', 'na', 'fail_alta', 'estensioni_pass', 'estensioni_totale']) {
    const tokens = [...text.matchAll(new RegExp(`"${key}"\\s*:\\s*([^,}\\s]+)`, 'g'))].map((m) => m[1]);
    if (tokens.length !== 1 || !/^(0|[1-9]\d*)$/.test(tokens[0]) || !Number.isSafeInteger(value[key])) problems.push(`${key}: un intero JSON >= 0, una volta sola (niente booleani, niente 46.0)`);
  }
  if (problems.length === 0) {
    if (value.pass + value.fail + value.na !== CORE_QUESTIONS) problems.push(`pass + fail + na deve fare ${CORE_QUESTIONS}`);
    if (value.fail_alta > value.fail) problems.push('fail_alta non può superare fail');
    if (value.estensioni_pass > value.estensioni_totale || value.estensioni_totale > EXTENSIONS) problems.push(`estensioni_pass <= estensioni_totale <= ${EXTENSIONS}`);
  }
  const m = typeof value.date === 'string' && value.date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m || !realDate(Number(m[1]), Number(m[2]), Number(m[3]))) problems.push('date: AAAA-MM-GG, una data che esiste');
  else if (value.date > today) problems.push('date: nel futuro');
  if (value.schema !== 2) problems.push('schema: deve valere 2');
  if (value.harness !== 'agent-harness') problems.push('harness: deve valere "agent-harness"');
  if (value.commit !== null && !(typeof value.commit === 'string' && /^[0-9a-f]{7,40}$/.test(value.commit))) problems.push('commit: SHA corto o null');
  const layers = value.strati_mancanti;
  const sortedUnique = Array.isArray(layers) && layers.every((n, i) => Number.isInteger(n) && n >= 1 && n <= LAYERS && (i === 0 || n > layers[i - 1]));
  if (!sortedUnique) problems.push(`strati_mancanti: numeri da 1 a ${LAYERS}, ordinati e senza doppioni`);
  return problems;
}

function shortCommit(repo) {
  const git = resolveProgram('git', repo);
  if (!git) return null;
  const r = spawnSync(git.command, ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', shell: false, timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const sha = (r.stdout ?? '').trim();
  return r.status === 0 && /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/** Writes the file without ever following a link out of the repo, and without leaving a half-written file. */
function writeStatus(repo, text) {
  const dir = path.join(repo, '.claude');
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) fs.mkdirSync(dir);
  else if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isInside(repo, fs.realpathSync(dir))) {
    throw new Refusal('.claude è un link o non è una cartella: non scrivo attraverso un link. Sostituiscilo con una cartella vera.');
  }
  const target = path.join(dir, STATUS_FILE);
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Refusal(`.claude/${STATUS_FILE} è un link: non scrivo attraverso un link. Cancellalo e rilancia.`);
  }
  const temporary = path.join(dir, `${STATUS_FILE}.${process.pid}.tmp`);
  try {
    // A Buffer from a JS string never starts with a BOM; 'wx' refuses a file (or link) already there.
    fs.writeFileSync(temporary, Buffer.from(text, 'utf8'), { flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Reads the report, writes the status, returns it. Throws Refusal. */
export function run(argv, today = localToday()) {
  const options = parseArgs(argv);
  if (!fs.existsSync(options.repo) || !fs.statSync(options.repo).isDirectory()) throw new Refusal(`"${options.repo}" non è una cartella.`);
  const repo = fs.realpathSync(options.repo);
  const text = readReport(repo, options.report);
  const status = summarize(validate(parseEntries(text), text, readChecklist(), today), shortCommit(repo), (layer) => layerApplied(repo, layer));
  const json = `${JSON.stringify(status, null, 2)}\n`;
  const problems = checkStatusText(json, today);
  if (problems.length > 0) throw new Refusal(`Lo stato calcolato non rispetta il contratto, non lo scrivo:\n- ${problems.join('\n- ')}`);
  writeStatus(repo, json);
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const status = run(process.argv.slice(2));
    console.log(
      `.claude/${STATUS_FILE}: ${status.pass} PASS, ${status.fail} FAIL (${status.fail_alta} ad alta priorità), ${status.na} N/A · estensioni ${status.estensioni_pass}/${status.estensioni_totale}`,
    );
  } catch (error) {
    // An unexpected error message may carry an absolute path (and so a user name): only its code is printed.
    console.error(error instanceof Refusal ? error.message : `write-status: errore inatteso (${error.code ?? error.name}). Nessun file è stato scritto.`);
    process.exit(1);
  }
}
