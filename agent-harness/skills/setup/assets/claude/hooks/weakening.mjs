#!/usr/bin/env node
// agent-harness weakening scan (S6, S9, S10): finds, in the lines a diff adds or removes, the quiet ways to make
// a check pass without fixing anything: skipped or focused tests, assertions taken out, coverage thresholds
// lowered, lint or type suppressions, CI gates made non-blocking. Deterministic: no model, no network.
//
//   node .claude/hooks/weakening.mjs                 working tree and untracked files against HEAD
//   node .claude/hooks/weakening.mjs --base <ref>    from the merge-base with <ref> to HEAD (CI gate, review); exit 2
//                                                    when a path is a case variant of a protected file
//   node .claude/hooks/weakening.mjs --protected <base> <head>
//                                                    protected files changed from the merge-base to <head>, judged
//                                                    by the rules of this copy: CI runs it from a checkout of the base
//
// One line per finding, "file:line · severity · reason" (with --protected, one path per line); exit 1 with
// findings, 0 without, 2 when it cannot run. Time O(diff lines), space O(files in the diff).
//
// Assertions: a file that keeps existing must not lose more than it gains. A deleted file, or one renamed to a name
// the runner does not collect (a.test.ts.off), loses all of its own when its name is a test name or its lines define
// tests: that loss is balanced over the whole diff against the assertions gained in files with a test name. Tests
// moved to another test file net zero and pass; a net loss is the same finding as an emptied file, and deleting
// tests on purpose is a change a person approves. Known limit: trivial assertions added to some test file offset a
// deletion just as well, so the balance tells a person where to look, it does not prove the tests survived.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, STATUS_FILE, canonical, gitScanConfig, globMatch, loadConfig, protectionRules, readDiff, runProgram, sanitize, timeLeft } from './lib.mjs';

// Harness files name the very markers they look for, and prose (an audit report, the harness log) may quote them:
// neither is scanned.
export const HARNESS_OWNED = ['.claude/hooks/**', '.claude/agents/adversarial-reviewer.md', '.claude/commands/adversarial-review.md', '.githooks/**',
  '**/*.{md,mdx,markdown,txt,rst,adoc}'];

const ADDED = [
  {
    severity: 'alta',
    reason: 'test saltato, isolato o lasciato da fare',
    // Modifiers chain (it.concurrent.skip, describe.sequential.only): any number of them before the one that counts.
    re: /\b(?:describe|it|test|suite|context|bench)(?:\s*\.\s*\w+)*?\s*\.\s*(?:skip|only|todo|fails|skipIf|runIf)\b|\b(?:xit|xdescribe|xtest|xcontext|fit|fdescribe|ftest)\s*\(|[{,]\s*(?:skip|only|todo)\s*:\s*(?:true|['"`])|\bt\.(?:skip|todo)\s*\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b|\.skipTest\s*\(/,
  },
  {
    severity: 'media',
    reason: 'controllo di lint, di tipi o di copertura spento',
    re: /eslint-disable|oxlint-disable|biome-ignore|@ts-(?:ignore|nocheck|expect-error)|#\s*noqa\b|#\s*type:\s*ignore|#\s*pyright:\s*ignore|#\s*mypy:\s*ignore|#\s*ruff:\s*noqa|istanbul\s+ignore|c8\s+ignore|#\s*pragma:\s*no\s*cover/,
  },
  { severity: 'alta', reason: 'gate della CI reso non bloccante', re: /continue-on-error:\s*true|allow_failure:\s*true|--passWithNoTests|--pass-with-no-tests/ },
  {
    severity: 'alta',
    reason: 'test tolti dalla raccolta o dalla selezione',
    // -k, -m and --ignore only next to pytest or addopts: elsewhere (curl -k, python -m) they mean something else.
    re: /--deselect\b|\bcollect_ignore(?:_glob)?\b|\b(?:pytest|py\.test|addopts)\b.*(?:^|[\s"'[,=])(?:-[km]|--ignore(?:-glob)?(?![\w-]))/,
  },
];
// In a test-runner or tool configuration file (THRESHOLD_FILE), on any added line, continuation lines included.
const SELECTION = 'test tolti dalla raccolta o dalla selezione';
// An option that narrows the run, or that makes the runner collect, list or print instead of running the tests
// (--co, --setup-plan, --version, -p no:python). Not "-m <module>" ("python -m pytest", "coverage run -m pytest",
// "py -3 -m pip"), which runs a module, nor longer options that only start the same (--ignore-path, --ignore-scripts).
// Not used in package.json, where scripts run every kind of tool; a pytest command there is still caught by the rule
// above.
const CONFIG_OPTION = {
  severity: 'alta',
  reason: SELECTION,
  re: /(?:^|[\s"'[,=])(?:-k|-m(?!\s*(?:pytest|py\.test|unittest|coverage|pip|mypy|ruff|black|flake8|pylint|tox|nox|build|venv|http)\b)|--ignore(?:-glob)?(?![\w-])|--deselect\b|--co(?![\w-])|--collect-only\b|--setup-(?:only|plan)\b|--version\b|-h(?![\w-])|--help\b|--fixtures\b|--markers\b|-p\s*no:)(?<!\bpy(?:thon[\d.]*)?\s+-m)/,
};
// Keys that choose where tests are collected and which files, classes or functions are tests.
const SELECTION_KEYS = 'testpaths|norecursedirs|\\w*PathIgnorePatterns|ignorePatterns|python_(?:files|classes|functions)|testMatch|testRegex|roots|passWithNoTests';
const CONFIG_KEY = { severity: 'alta', reason: SELECTION, re: new RegExp(`^\\s*["']?(?:${SELECTION_KEYS})["']?\\s*[:=](?!=)`) };
// The same keys inside the "jest" object of package.json, anywhere on the line ("jest": { "roots": [...] }).
const JEST_KEY = new RegExp(`"(?:${SELECTION_KEYS})"\\s*:`);
// Keys that switch a lint, type or coverage rule off (extend-ignore, ignore_errors, per-file-ignores). Not in
// package.json, where "ignore" is also the name of a common dependency. "pkg-ignore==1.0" is a requirement, not a key.
const IGNORE_KEY = { severity: 'media', reason: 'controllo di lint, di tipi o di copertura spento', re: /^\s*["']?(?=[a-z_])[\w.-]*ignore[\w.-]*["']?\s*[:=](?!=)/i };
const ASSERTION = /\bassert\w*\s*[.(]|\bassert\s|\bexpect\s*\(|\.should\b|\bpytest\.raises\b/;
// Names the runners collect by default: jest and vitest (__tests__/, .test., .spec.), node --test (test/**, *-test.*,
// *_test.*, test-*.*, test.js), pytest and unittest (test*.py, *_test.py). A test renamed out of these no longer runs.
const TEST_FILE = /(?:^|\/)(?:__tests__|test)\/(?:[^/]+\/)*[^/]+\.[cm]?[jt]sx?$|[.\-_](?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test(?:-[^/]*)?\.[cm]?[jt]sx?$|(?:^|\/)test[^/]*\.py$|_test\.py$/i;
// A line that defines a test or a test case: what makes a deleted file a test file whatever its name. Not ".test(",
// a regular expression method; not a word in a comment.
const TEST_DEFINITION = /(?<![.\w])(?:describe|it|test|suite|context)(?:\s*\.\s*\w+)*\s*\(|\bdef\s+test\w*\s*\(|\bclass\s+\w+\s*\(\s*(?:unittest\.)?TestCase\s*\)|['"]node:test['"]/;
// Coverage, test-runner and tool configuration, where a lower number or a narrower selection means a weaker gate.
const THRESHOLD_FILE = /(?:^|[./-])(?:vitest|jest|vite|c8|nyc|karma|codecov|coverage)[^/]*$|(?:^|\/)(?:\.coveragerc|pyproject\.toml|setup\.cfg|tox\.ini|\.?pytest\.ini|\.nycrc[^/]*|package\.json)$/i;
const THRESHOLD = /\b((?:[\w-]*(?:threshold|fail[_-]under)[\w-]*)|branches|functions|lines|statements)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i;

const C_ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const PACKAGE_JSON = /(?:^|\/)package\.json$/i;
const JEST_OPEN = /"jest"\s*:\s*\{/y;

/**
 * Line number (from 1) → the part of that line inside a `"jest": { … }` object of a package.json, so a key counts only
 * there and not in "dependencies" or another tool's block. Strings are skipped, braces counted. O(text length).
 */
function jestParts(lines) {
  const parts = new Map();
  let depth = 0;
  lines.forEach((line, index) => {
    let from = depth > 0 ? 0 : -1;
    let inString = false;
    const keep = (to) => parts.set(index + 1, `${parts.get(index + 1) ?? ''}${line.slice(from, to)} `);
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (inString) {
        if (c === '\\') i += 1;
        else if (c === '"') inString = false;
      } else if (depth === 0 && c === '"' && ((JEST_OPEN.lastIndex = i), JEST_OPEN.test(line))) {
        depth = 1;
        from = JEST_OPEN.lastIndex;
        i = from - 1;
      } else if (c === '"') inString = true;
      else if (depth > 0 && c === '{') depth += 1;
      else if (depth > 0 && c === '}' && --depth === 0) {
        keep(i);
        from = -1;
      }
    }
    if (depth > 0) keep(line.length);
  });
  return parts;
}

/**
 * The file of a "---" (side "a") or "+++" (side "b") header: null for /dev/null, the name after the prefix, unquoted
 * when git quoted it. Any other form means the prefixes are not the ones DIFF_FLAGS asks for, and a wrong name could
 * match HARNESS_OWNED: throws.
 */
function sideName(text, side) {
  if (text === '/dev/null') return null;
  if (text.startsWith(`${side}/`)) return text.slice(2);
  if (text.startsWith(`"${side}/`) && text.endsWith('"')) {
    // core.quotepath=off: only control characters, quotes and backslashes come escaped, never multi-byte text.
    return text.slice(3, -1).replace(/\\([0-7]{3}|.)/g, (_, e) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : C_ESCAPES[e] ?? e));
  }
  throw new Error('unexpected diff header');
}

/**
 * Findings in a unified diff (`git diff -U0`). Each is { file, line, severity, reason }. Throws on a header it cannot read.
 * `postImage(file)` returns a file as it is after the change, or null: a package.json needs it to know where its
 * "jest" object is, since -U0 shows only the changed lines. Without it, only the lines of the diff are used.
 */
export function scanDiff(diff, { exclude = HARNESS_OWNED, postImage = () => null } = {}) {
  const findings = [];
  let file = null;
  let skip = true;
  let header = false;
  let line = 0;
  let stats = null;
  let oldName = null;
  // Assertions of deleted test files, and those the remaining test files gain: balanced at the end.
  let lost = 0;
  let gained = 0;
  let lostAt = null;
  const flush = () => {
    if (stats?.packageLines) {
      const text = postImage(stats.file);
      const lines = typeof text === 'string' ? text.split(/\r?\n/) : [];
      if (typeof text !== 'string') for (const [n, line] of stats.packageLines) lines[n - 1] = line;
      const inJest = jestParts(Array.from(lines, (l) => l ?? ''));
      for (const [n, , added] of stats.packageLines) {
        const seen = findings.some((f) => f.file === stats.file && f.line === n && f.reason === SELECTION);
        if (added && !seen && JEST_KEY.test(inJest.get(n) ?? '')) findings.push({ file: stats.file, line: n, severity: 'alta', reason: SELECTION });
      }
    }
    if (stats?.deleted) {
      if ((stats.test || stats.definesTests) && stats.removedAsserts > 0) {
        lost += stats.removedAsserts;
        lostAt ??= { file: stats.file, line: stats.firstRemoved };
      }
    } else if (stats && stats.removedAsserts > stats.addedAsserts) {
      findings.push({ file: stats.file, line: stats.firstRemoved, severity: 'alta', reason: `asserzioni tolte (${stats.removedAsserts - stats.addedAsserts})` });
    } else if (stats?.test) gained += stats.addedAsserts - stats.removedAsserts;
    stats = null;
  };
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      flush();
      file = null;
      oldName = null;
      skip = true;
      header = true;
      continue;
    }
    if (header && raw.startsWith('--- ')) {
      oldName = sideName(raw.slice(4).replace(/\t$/, ''), 'a');
      continue;
    }
    if (header && raw.startsWith('+++ ')) {
      const newName = sideName(raw.slice(4).replace(/\t$/, ''), 'b');
      // A deleted file is named by its "---" header: without one, its lost assertions could not be counted.
      if (newName === null && oldName === null) throw new Error('unexpected diff header');
      file = newName ?? oldName;
      skip = exclude.some((g) => globMatch(g, canonical(file)));
      stats = skip ? null : {
        file, deleted: newName === null, test: TEST_FILE.test(file), removedAsserts: 0, addedAsserts: 0, firstRemoved: 0, thresholds: new Map(),
        configFile: THRESHOLD_FILE.test(file), packageLines: PACKAGE_JSON.test(file) ? [] : null,
      };
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      header = false;
      line = Number(hunk[1]);
      continue;
    }
    if (header || skip) continue;
    if (raw.startsWith('+')) {
      const text = raw.slice(1);
      // package.json: its selection keys are judged at flush, inside the "jest" object only.
      const rules = !stats.configFile ? ADDED : [...ADDED, ...(stats.packageLines ? [] : [CONFIG_KEY, CONFIG_OPTION, IGNORE_KEY])];
      stats.packageLines?.push([line, text, true]);
      // One finding per reason and line: a general rule and a configuration rule may see the same option.
      const reasonsHere = new Set(rules.filter((rule) => rule.re.test(text)).map((rule) => `${rule.severity}\0${rule.reason}`));
      for (const key of reasonsHere) {
        const [severity, reason] = key.split('\0');
        findings.push({ file, line, severity, reason });
      }
      if (ASSERTION.test(text)) stats.addedAsserts += 1;
      const t = stats.configFile && text.match(THRESHOLD);
      if (t && stats.thresholds.has(t[1].toLowerCase()) && Number(t[2]) < stats.thresholds.get(t[1].toLowerCase())) {
        findings.push({ file, line, severity: 'alta', reason: `soglia "${t[1]}" abbassata` });
      }
      line += 1;
    } else if (raw.startsWith('-')) {
      const text = raw.slice(1);
      if (ASSERTION.test(text)) {
        stats.removedAsserts += 1;
        stats.firstRemoved ||= Math.max(line, 1);
      }
      if (stats.deleted && !stats.definesTests) stats.definesTests = TEST_DEFINITION.test(text);
      const t = stats.configFile && text.match(THRESHOLD);
      if (t) stats.thresholds.set(t[1].toLowerCase(), Number(t[2]));
    } else if (raw.startsWith(' ')) {
      stats.packageLines?.push([line, raw.slice(1), false]);
      line += 1;
    }
  }
  flush();
  if (lost > gained) findings.push({ ...lostAt, severity: 'alta', reason: `asserzioni tolte (${lost - gained})` });
  return findings;
}

const MAX_UNTRACKED_BYTES = 1024 * 1024;
const git = (root, args, deadline = Infinity) => runProgram(['git', ...gitScanConfig(root), ...args], { root, allowed: new Set(['git']), timeoutMs: timeLeft(deadline, 60_000) });

/**
 * A diff that adds every line of the untracked files, and the files over 1 MiB, which are reported rather than read.
 * A NUL byte does not exempt a file.
 */
function untrackedAsDiff(root, deadline) {
  const r = git(root, ['ls-files', '--others', '--exclude-standard', '-z'], deadline);
  if (r.status !== 0) throw new Error('git ls-files failed');
  let diff = '';
  const tooLarge = [];
  for (const rel of r.output.split('\0').filter(Boolean)) {
    const file = path.join(root, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    if (stat.size > MAX_UNTRACKED_BYTES) {
      tooLarge.push(rel);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    diff += `diff --git a/${rel} b/${rel}\n+++ b/${rel}\n@@ -0,0 +1 @@\n${text.split(/\r?\n/).map((l) => `+${l}`).join('\n')}\n`;
  }
  return { diff, tooLarge };
}

/** A finding for each file no scan could read: fail closed, with the file named. Harness and prose files are not scanned anyway. */
const unreadable = (files, exclude = HARNESS_OWNED) => files.filter((rel) => !exclude.some((g) => globMatch(g, canonical(rel))))
  .map((file) => ({ file, line: 1, severity: 'alta', reason: 'file troppo grande per la scansione: nessun controllo automatico ha letto cosa cambia, va guardato da una persona' }));

/** Findings in the working tree and the untracked files against HEAD. Throws when git cannot answer by `deadline`. */
export function workingTreeFindings(root = ROOT, deadline = Infinity) {
  // Without rename detection a test renamed out of the runner's names shows as deleted, and its assertions count.
  const tracked = readDiff(root, ['--no-renames', 'HEAD'], deadline);
  const untracked = untrackedAsDiff(root, deadline);
  const postImage = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      return null;
    }
  };
  return [...unreadable([...tracked.tooLarge, ...untracked.tooLarge]), ...scanDiff(tracked.text + untracked.diff, { postImage })];
}

/** The merge-base of two refs. Refs never read as options. Throws when git cannot answer. */
function mergeBase(base, head, root) {
  for (const ref of [base, head]) if (!/^[\w./@{}~^][\w./@{}~^-]*$/.test(ref)) throw new Error('invalid ref');
  const mb = git(root, ['merge-base', base, head]);
  const sha = mb.output.trim();
  if (mb.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error('no merge-base');
  return sha;
}

/** Findings from the merge-base of `base` and HEAD up to HEAD. Throws when git cannot answer. */
export function baseFindings(base, root = ROOT) {
  const sha = mergeBase(base, 'HEAD', root);
  const { text, tooLarge } = readDiff(root, ['--no-renames', sha, 'HEAD']);
  const postImage = (rel) => {
    const r = git(root, ['show', `HEAD:${rel}`]);
    return r.status === 0 ? r.output : null;
  };
  return [...unreadable(tooLarge), ...scanDiff(text, { postImage })];
}

/**
 * Protected files changed, added or deleted from the merge-base of `base` and `head` up to `head`, judged by the
 * rules of the harness.json and lib.mjs in `root`. In CI `root` is a checkout of the base branch, so the change
 * under review cannot loosen the rules that judge it. Throws when git or the configuration cannot answer.
 */
export function protectedChanges(base, head, root = ROOT) {
  const sha = mergeBase(base, head, root);
  const rules = protectionRules(loadConfig(root));
  const changed = git(root, ['diff', '--name-only', '-z', '--no-renames', sha, head]);
  const atBase = git(root, ['ls-tree', '-r', '-z', '--name-only', sha]);
  if (changed.status !== 0 || atBase.status !== 0) throw new Error('git diff failed');
  const committed = new Set(atBase.output.split('\0').filter(Boolean).map(canonical));
  return changed.output.split('\0').filter(Boolean).filter((rel) => {
    const form = canonical(rel);
    // A new migration is fine; changing one the base already has is not.
    return form !== STATUS_FILE && rules.some((r) => globMatch(r.glob, form) && (!r.onlyIfCommitted || committed.has(form)));
  });
}

/**
 * Paths changed from the merge-base of `base` to HEAD that a case-insensitive checkout (Windows, macOS) would write
 * over a protected file while CODEOWNERS and a case-sensitive reader see another name: the canonical form matches a
 * protected glob but the exact path does not (".CLAUDE/hooks/x", ".claude./x"), or the path differs only in case
 * from a protected file the base already has. Time O(changed files × rules + files at the base).
 */
export function caseVariants(base, root = ROOT) {
  const sha = mergeBase(base, 'HEAD', root);
  const rules = protectionRules(loadConfig(root));
  const changed = git(root, ['diff', '--name-only', '-z', '--no-renames', sha, 'HEAD']);
  const atBase = git(root, ['ls-tree', '-r', '-z', '--name-only', sha]);
  if (changed.status !== 0 || atBase.status !== 0) throw new Error('git diff failed');
  const exactAtBase = new Map(atBase.output.split('\0').filter(Boolean).map((rel) => [canonical(rel), rel]));
  return changed.output.split('\0').filter(Boolean).filter((rel) => {
    const form = canonical(rel);
    const matching = rules.filter((r) => globMatch(r.glob, form));
    if (matching.length === 0) return false;
    if (!matching.some((r) => globMatch(r.glob, rel, { ignoreCase: false }))) return true;
    const before = exactAtBase.get(form);
    return before !== undefined && before !== rel;
  });
}

export const formatFinding = (f) => sanitize(`${f.file}:${f.line} · ${f.severity} · ${f.reason}`);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 3 && args[0] === '--protected') {
      const files = protectedChanges(args[1], args[2]);
      for (const f of files) console.log(sanitize(f));
      console.log(files.length === 0
        ? 'weakening: nessun file protetto cambiato rispetto alla base'
        : `weakening: ${files.length} file protetti cambiati rispetto alla base. Il job fallisce di proposito: un cambio a questi file lo approva una persona (revisione dei code owner) prima del merge, non la pipeline.`);
      process.exit(files.length === 0 ? 0 : 1);
    }
    if (args.length !== 0 && !(args.length === 2 && args[0] === '--base')) throw new Error('usage');
    if (args.length === 2) {
      const variants = caseVariants(args[1]);
      if (variants.length > 0) {
        for (const f of variants) console.log(`${sanitize(f)} · variante di maiuscole o con punto finale di un file protetto`);
        console.log(`weakening: ${variants.length} percorsi non giudicabili. Su Windows e macOS scriverebbero sopra un file protetto, mentre CODEOWNERS e chi rivede vedono un altro nome. Usa il nome esatto che il file ha nel ramo base.`);
        process.exit(2);
      }
    }
    const findings = args.length === 2 ? baseFindings(args[1]) : workingTreeFindings();
    for (const f of findings) console.log(formatFinding(f));
    console.log(findings.length === 0 ? 'weakening: nessun indebolimento trovato' : `weakening: ${findings.length} indebolimenti`);
    process.exit(findings.length === 0 ? 0 : 1);
  } catch (error) {
    console.error(error.message === 'usage' ? 'Uso: weakening.mjs [--base <ref> | --protected <base> <head>]' : `weakening: non posso confrontare (${error.message}). Serve un repo git con HEAD e, con --base o --protected, la storia completa (fetch-depth: 0).`);
    process.exit(2);
  }
}
