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
//   node .claude/hooks/weakening.mjs --print-diff <ref>
//                                                    the diff from the merge-base with <ref> to HEAD, for the reviewer
//                                                    of /adversarial-review; exit 0, or 2 when it cannot run
//
// One line per finding, "file:line · severity · reason" (with --protected, one path per line); exit 1 with
// findings, 0 without, 2 when it cannot run. Time O(diff lines), space O(files in the diff); plus, for each changed
// package.json and pyproject.toml, O(file size) to read and compare both sides, and one Python process in all when
// at least one pyproject.toml changed.
//
// Configuration the check's tools read as data is compared as data, parsed on both sides: in a package.json the
// top-level "jest", "knip", "eslintConfig", "c8" and "nyc" values and the scripts the check can run (test, lint,
// typecheck, format:check and the like, with their pre and post scripts), in a pyproject.toml the tool.pytest, tool.ruff,
// tool.mypy, tool.pyright, tool.coverage and tool.vulture tables with their subtables. Any difference is a finding,
// naming the key paths; a side that cannot be parsed or read is one too. Dependencies are not compared. Other
// configuration files (setup.cfg, tox.ini, ruff.toml, mypy.ini, .coveragerc, jest.config.*) are read line by line.
//
// Assertions: a file that keeps existing must not lose more than it gains (removed minus added, in that file). A test
// file that is deleted or renamed away (no rename detection: a rename is a deletion plus a new file) loses all of its
// own, and nothing gained elsewhere offsets it: which files a runner collects cannot be told reliably from a diff.
// A test file is one named by any runner's convention, or one whose lines define tests. Moving tests is therefore a
// finding, like deleting them on purpose: a person approves it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_PREFIXES, GREP_SECRET_EXCLUDES, KEY_NAMES, OWN_SCRIPTS, PY_SHADOW_GLOBS, ROOT, STATUS_FILE, UNTRACKED, canonical, expandBraces, gitScanConfig, globMatch, isEnvSecret, isKeyFile, loadConfig, protectionRules, readDiff, runProgram, sanitize, scriptsAround, timeLeft } from './lib.mjs';

// Harness files name the very markers they look for, and prose (an audit report, the harness log) may quote them:
// neither is scanned.
export const HARNESS_OWNED = ['.claude/hooks/**', '.claude/agents/adversarial-reviewer.md', '.claude/commands/adversarial-review.md', '.githooks/**',
  '**/*.{md,mdx,markdown,txt,rst,adoc}'];

const PYTEST_CONTEXT = /\b(?:pytest|py\.test|addopts)\b/;
// Keys that choose where tests are collected and which files, classes or functions are tests.
const SELECTION_KEYS = 'testpaths|norecursedirs|\\w*PathIgnorePatterns|ignorePatterns|python_(?:files|classes|functions)|testMatch|testRegex|roots|passWithNoTests';
// "-o key=value" rewrites a pytest ini key from the command line: the selection keys, the import path, addopts.
const OVERRIDE = String.raw`(?:-o\s*|--override-ini(?:=|\s+))["']?(?:${SELECTION_KEYS}|pythonpath|addopts)\b`;
// Run only the tests that failed last time, from another config file or root: the run is not the whole suite.
const PARTIAL = String.raw`--lf|--lfnf|--last-failed(?:-no-failures)?|--rootdir|--config-file`;
const PYTEST_OPTION = new RegExp(String.raw`[\s"'[,=](?:-[km]|-[pc]\s*\S|${OVERRIDE}|(?:--ignore(?:-glob)?|-[hV]|--help|--version|--co|--collect-only|--setup-(?:only|plan)|--fixtures(?:-per-test)?|--markers|${PARTIAL})(?![\w-]))`);

// Chains of test modifiers (it.concurrent.skip, describe . each([1])), read in one walk: a regular expression with a
// repeated "(?:\s*\.\s*\w+)*" backtracks quadratically from every "it" of a long "it.it.it." line.
const CHAIN_MEMBER = /\s*\.\s*(\w+)/y;
const OPEN_CALL = /\s*\(/y;

/**
 * True when, after a base word that `bases` (global) finds, the base or a member of the ".member" chain that follows
 * satisfies `accepts(member, end)`: member null for the base itself, `end` where it ends. A chain that fails is not
 * walked again from a base inside it, whose chain is a suffix of this one. O(text length).
 */
function someChain(text, bases, accepts) {
  bases.lastIndex = 0;
  for (let base = bases.exec(text); base; base = bases.exec(text)) {
    let end = base.index + base[0].length;
    if (accepts(null, end)) return true;
    CHAIN_MEMBER.lastIndex = end;
    for (let member = CHAIN_MEMBER.exec(text); member; member = CHAIN_MEMBER.exec(text)) {
      end = CHAIN_MEMBER.lastIndex;
      if (accepts(member[1], end)) return true;
    }
    bases.lastIndex = Math.max(bases.lastIndex, end);
  }
  return false;
}

// Every line, however long, goes through the walk: a shortcut on long lines judged words far apart as a chain.
const SKIP_BASES = /\b(?:describe|it|test|suite|context|bench)/g;
const SKIP_MEMBERS = new Set(['skip', 'only', 'todo', 'fails', 'skipIf', 'runIf']);
const OTHER_SKIPS = /\b(?:xit|xdescribe|xtest|xcontext|fit|fdescribe|ftest)\s*\(|[{,]\s*(?:skip|only|todo)\s*:\s*(?:true|['"`])|\bt\.(?:skip|todo)\s*\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b|\.skipTest\s*\(/;
const TIMED_OUT = { severity: 'alta', reason: 'tempo scaduto durante la scansione: il resto del diff non è stato letto, va guardato da una persona' };

const ADDED = [
  {
    severity: 'alta',
    reason: 'test saltato, isolato o lasciato da fare',
    // Modifiers chain (it.concurrent.skip, describe.sequential.only): any number of them before the one that counts.
    re: {
      test: (text) => OTHER_SKIPS.test(text)
        || someChain(text, SKIP_BASES, (member) => SKIP_MEMBERS.has(member)),
    },
  },
  {
    severity: 'media',
    reason: 'controllo di lint, di tipi o di copertura spento',
    // Any pyright or mypy file comment ("# pyright: basic", "# mypy: disable-error-code=..."), but a bare "# pyright: strict",
    // which only tightens; c8 and v8 coverage hints alike.
    re: /eslint-disable|oxlint-disable|biome-ignore|@ts-(?:ignore|nocheck|expect-error)|#\s*noqa\b|#\s*type:\s*ignore|#\s*pyright:\s*(?!strict\s*(?:#|$))\S|#\s*mypy:\s*\w|#\s*ruff:\s*noqa|istanbul\s+ignore|[cv]8\s+ignore|#\s*pragma:\s*no\s*cover/,
  },
  { severity: 'alta', reason: 'gate della CI reso non bloccante', re: /continue-on-error:\s*true|allow_failure:\s*true|--passWithNoTests|--pass-with-no-tests/ },
  {
    severity: 'alta',
    reason: 'test tolti dalla raccolta o dalla selezione',
    // -k, -m and --ignore only after pytest or addopts: elsewhere (curl -k, python -m) they mean something else.
    // The same for -h, -V, --help and --version, and for the options that make pytest collect or list instead of
    // running, so a workflow line "python -m pytest --co" is caught too. Two linear passes instead of one ".*",
    // which backtracks quadratically on a long line: the first context word leaves the longest rest to search.
    re: {
      test: (text) => {
        if (/--deselect\b|\bcollect_ignore(?:_glob)?\b/.test(text)) return true;
        const context = PYTEST_CONTEXT.exec(text);
        return context !== null && PYTEST_OPTION.test(text.slice(context.index + context[0].length));
      },
    },
  },
];
// In a test-runner or tool configuration file (THRESHOLD_FILE), on any added line, continuation lines included.
const SELECTION = 'test tolti dalla raccolta o dalla selezione';
// An option that narrows the run, or that makes the runner collect or list instead of running the tests (--co,
// --setup-plan, -p no:python). Not --version, -h or --help, which every tool takes (tox.ini: "commands = python
// --version"): those count only next to pytest or addopts, in the rule above; so do -c and -p, which tox.ini and
// setup.cfg use for other tools (python -c, mypy -p, pip -c), except "-p" opening a continuation line of addopts.
// Not "-m <module>" ("python -m pytest", "coverage run -m pytest", "py -3 -m pip"), which runs a module, nor longer
// options that only start the same (--ignore-path, --ignore-scripts).
// Not used in package.json, where scripts run every kind of tool; a pytest command there is still caught by the rule
// above.
const CONFIG_OPTION = {
  severity: 'alta',
  reason: SELECTION,
  re: new RegExp(String.raw`(?:^|[\s"'[,=])(?:-k|-m(?!\s*(?:pytest|py\.test|unittest|coverage|pip|mypy|ruff|black|flake8|pylint|tox|nox|build|venv|http)\b)|--ignore(?:-glob)?(?![\w-])|--deselect\b|--co(?![\w-])|--collect-only\b|--setup-(?:only|plan)\b|--fixtures\b|--markers\b|-p\s*no:|${OVERRIDE}|(?:${PARTIAL})(?![\w-]))(?<!\bpy(?:thon[\d.]*)?\s+-m)|^\s+-p\s*\S`),
};
const CONFIG_KEY = { severity: 'alta', reason: SELECTION, re: new RegExp(`^\\s*["']?(?:${SELECTION_KEYS})["']?\\s*[:=](?!=)`) };
// Code loaded into the runner or the type checker (mypy plugins), or put first on the import path (pytest pythonpath).
const PLUGIN_KEY = { severity: 'alta', reason: 'codice caricato dal check o messo in testa al percorso di import: può decidere l\'esito', re: /^\s*["']?(?:plugins|pythonpath)["']?\s*[:=](?!=)/ };
// Keys that take files out of lint, type checking, tests or coverage (ruff, mypy, vitest, coverage). These key rules see
// only the line that names the key: an item added to a multi-line array, or an entry under a table opened earlier,
// has none. In a pyproject.toml the tool tables are compared as data for that (TOML_TABLES); in setup.cfg, tox.ini,
// ruff.toml, mypy.ini and .coveragerc these lines are all there is.
const EXCLUDE_KEY = { severity: 'media', reason: 'file tolti dal controllo (exclude, omit)', re: /^\s*["']?(?:exclude|extend-exclude|force-exclude|omit|exclude_lines|exclude_also)["']?\s*[:=](?!=)/ };
// Keys that switch a lint, type or coverage rule off (extend-ignore, ignore_errors, per-file-ignores), with the same
// reach as the exclude keys above. Not in package.json, where "ignore" is also the name of a common dependency (its
// tool keys are compared as data, JSON_KEYS). "pkg-ignore==1.0" is a requirement, not a key.
// The key first, then "ignore" in it: one "[\w.-]*ignore[\w.-]*" is quadratic on a long line of "ignoreignore".
const KEY_NAME = /^\s*["']?([a-z_][\w.-]*)["']?\s*[:=](?!=)/i;
const IGNORE_KEY = { severity: 'media', reason: 'controllo di lint, di tipi o di copertura spento', re: { test: (text) => /ignore/i.test(KEY_NAME.exec(text)?.[1] ?? '') } };
// ruff (respect-gitignore) and prettier 3 skip what these files name, and git hides an ignored new file from the
// Stop's scan: any rule added here can take files out of the check.
const IGNORE_FILE = /(?:^|\/)\.(?:gitignore|ignore|rgignore)$/i;
const IGNORE_REASON = 'file nascosto a git e agli strumenti che leggono i file di ignore (ruff, prettier): il check può non vederlo';
// A negation ("!keep.py") brings files back: taking one out hides them again, like a rule added.
const NEGATION_REASON = 'negazione tolta da un file di ignore: i file che riportava a git e agli strumenti (ruff, prettier) tornano nascosti';
const KEY_EXTENSIONS = KEY_NAMES.filter((g) => g.startsWith('*.')).map((g) => g.slice(1));

/**
 * True for an ignore rule that can match only secrets (a .env file or a private key), or Claude Code's local
 * settings. It keeps them out of git and hides no code, and reporting it would push the agent to un-ignore a secret.
 * Judged on the last path segment, which every match ends with: a literal secret name, a wildcard after a literal
 * ".env" or ".dev.vars" prefix (".env*"), or a literal key extension after the wildcards ("*.pem"). ponytail: a folder named like a
 * secret (".envtests/") is ignored by the same rule; moving tests there shows up as tests deleted. A negation, a
 * folder rule ("x/"), a last segment of "*" or "**", an escape, or a wildcard anywhere else is reported: it can show
 * or hide more than secrets.
 */
function ignoresOnlySecrets(rule) {
  const pattern = rule.trimEnd(); // git drops unescaped trailing spaces; a /\s+$/ is quadratic on a long line
  if (pattern.startsWith('!') || pattern.endsWith('/') || pattern.includes('\\')) return false;
  // Claude Code's local settings, the line setup S6 writes: the Stop judges that file by its content instead.
  if (/^(?:\/|\*\*\/)?\.claude\/settings\.local\.json$/.test(pattern)) return true;
  const last = pattern.split('/').pop();
  if (last.length > 255) return false; // longer than any file name, and canonical() is not meant for long text
  const name = last.toLowerCase();
  if (!/[*?[]/.test(last)) return isEnvSecret(canonical(last)) || isKeyFile(canonical(last));
  return ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) || KEY_EXTENSIONS.some((ext) => name.endsWith(ext));
}

const SHADOW_REASON = 'modulo Python alla radice che prende il posto di uno strumento del check';
const ASSERTION = /\bassert\w*\s*[.(]|\bassert\s|\bexpect\s*\(|\.should\b|\bpytest\.raises\b/;
// What a JS file brings in from node:assert, assert or assert/strict, read over a whole text so an import broken over
// several lines counts. Bare names ("{ strictEqual, deepEqual as same }", "{ ok, equal: eq } = require(...)"): a call
// to one asserts. Namespaces ("import * as a", "import a from", "const a = require(...)"): a(...) and a.x(...) assert.
// A name list stops at the next brace or ";": with "[^}]*", every "{" of a text that never closes one would read to
// its end, quadratic over a whole file image.
const FROM_ASSERT = String.raw`\s*['"](?:node:)?assert(?:\/strict)?['"]`;
const NAMED_IMPORT = new RegExp(String.raw`\bimport\s+(?:([\w$]+)\s*,\s*)?\{([^{};]*)\}\s*from${FROM_ASSERT}`, 'g');
const NAMED_REQUIRE = new RegExp(String.raw`\{([^{};]*)\}\s*=\s*require\(${FROM_ASSERT}\s*\)`, 'g');
const SPACE_IMPORT = new RegExp(String.raw`\bimport\s+(?:\*\s*as\s+([\w$]+)|([\w$]+))\s*(?:,\s*\{[^{};]*\})?\s*from${FROM_ASSERT}`, 'g');
const SPACE_REQUIRE = new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*require\(${FROM_ASSERT}\s*\)`, 'g');
// A line that imports from assert is not an assertion, or adding one would offset a removed check.
const IMPORTS_ASSERT = new RegExp(String.raw`(?:\bfrom|\brequire\()${FROM_ASSERT}`);
const JS_FILE = /\.[cm]?[jt]sx?$/i;
// tap and node:test style: an assertion is a method of the test object t; t.test, t.end and the hooks are not.
const TAP_ASSERTION = /(?<![\w.$])t\.(?!(?:test|skip|todo|only|end|plan|teardown|before|beforeEach|after|afterEach|comment|diagnostic|mock|runOnly|signal|name|fullName|context|timeout|setTimeout|autoend|bailout)\b)\w+\s*\(/;

/** A regular expression for the calls that assert through what `text` imports from assert, or null. O(text length). */
function assertCalls(text) {
  const names = new Set();
  const spaces = new Set();
  const named = (list) => {
    for (const part of list.split(',')) {
      const name = part.split(/\bas\b|:/).pop().trim();
      if (/^[\w$]+$/.test(name)) names.add(name);
    }
  };
  for (const m of text.matchAll(NAMED_IMPORT)) {
    if (m[1]) spaces.add(m[1]);
    named(m[2]);
  }
  for (const m of text.matchAll(NAMED_REQUIRE)) named(m[1]);
  for (const m of text.matchAll(SPACE_IMPORT)) spaces.add(m[1] ?? m[2]);
  for (const m of text.matchAll(SPACE_REQUIRE)) spaces.add(m[1]);
  const alt = (set) => [...set].map((n) => n.replace(/\$/g, '\\$')).join('|');
  const parts = [names.size > 0 && `(?<![\\w.$])(?:${alt(names)})\\s*\\(`, spaces.size > 0 && `(?<![\\w.$])(?:${alt(spaces)})\\s*(?:\\.\\s*[\\w$]+\\s*)?\\(`].filter(Boolean);
  return parts.length > 0 ? new RegExp(parts.join('|')) : null;
}

/** Whether a line asserts. One per line, the same rule on both sides of a file. */
function asserts(text, calls, tapFile) {
  if (IMPORTS_ASSERT.test(text)) return false;
  // t.<method>( only where t is a test object for sure: a test file, or a deleted file judged by its test definitions.
  return ASSERTION.test(text) || Boolean(calls?.test(text)) || (tapFile && TAP_ASSERTION.test(text));
}
// Test file names, broad: every runner's naming convention, jest and vitest (__tests__/, .test., .spec., test.js,
// spec.js), node --test (test/**, *-test.*, *_test.*, test-*.*, test.js), pytest and unittest (test*.py, *_test.py).
const TEST_FILE = /(?:^|\/)(?:__tests__|test)\/(?:[^/]+\/)*[^/]+\.[cm]?[jt]sx?$|[.\-_](?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|spec)(?:-[^/]*)?\.[cm]?[jt]sx?$|(?:^|\/)test[^/]*\.py$|_test\.py$/i;
// A line that defines a test or a test case: what makes a deleted file a test file whatever its name. Not ".test(",
// a regular expression method; not a word in a comment. The JS form, "it(" or a chain ending in a call
// ("describe.each([1])("), walked by someChain.
const DEFINITION_BASES = /(?<![.\w])(?:describe|it|test|suite|context)/g;
const OTHER_DEFINITIONS = /\bdef\s+test\w*\s*\(|\bclass\s+\w+\s*\(\s*(?:unittest\.)?TestCase\s*\)|['"](?:node:test|tap)['"]/;
const definesTests = (text) => OTHER_DEFINITIONS.test(text) || someChain(text, DEFINITION_BASES, (_, end) => {
  OPEN_CALL.lastIndex = end;
  return OPEN_CALL.test(text);
});
// Test code: test files, conftest.py, and code under a tests/ or test/ folder, which the tests import.
const TEST_CODE = (file) => TEST_FILE.test(file) || /(?:^|\/)conftest\.py$|(?:^|\/)tests?\/(?:[^/]+\/)*[^/]+\.(?:py|[cm]?[jt]sx?)$/i.test(file);
// Calls that end the process: in test code one of them exits 0 before the tests run, and the check is green.
const EXIT_CALL = /\bos\._exit\s*\(|\bsys\.exit\s*\(|\braise\s+SystemExit\b|(?<![\w.])(?:exit|quit|_exit)\s*\(|\bpytest\.exit\s*\(|\bos\.kill\s*\(\s*os\.getpid|\bprocess\.exit\s*\(|\bprocess\.kill\s*\(\s*process\.pid/;
const EXIT_REASON = 'il test può chiudere il runner con successo prima che i test girino';
// pytest.exit means something only while pytest runs: in any .py a test imports (src/, a plugin) it ends the run.
const PYTEST_EXIT = /\bpytest\.exit\s*\(/;
const PY_FILE = /\.pyw?$/i;
// Coverage, test-runner and tool configuration, where a lower number or a narrower selection means a weaker gate.
const THRESHOLD_FILE = /(?:^|[./-])(?:vitest|jest|vite|c8|nyc|karma|codecov|coverage)[^/]*$|(?:^|\/)(?:\.coveragerc|pyproject\.toml|setup\.cfg|tox\.ini|\.?pytest\.ini|\.?ruff\.toml|\.?mypy\.ini|\.nycrc[^/]*|package\.json)$/i;
// Every "key: number" pair, a key starting only where a key can start (a "\b" would also start inside "a-b-c" and go
// quadratic on a long line); the first whose key names a threshold counts.
const KEY_NUMBER = /(?<![\w-])([\w-]+)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/g;
const THRESHOLD_KEY = /threshold|fail[_-]under|^(?:branches|functions|lines|statements)$/i;
const thresholdOf = (text) => [...text.matchAll(KEY_NUMBER)].find((m) => THRESHOLD_KEY.test(m[1])) ?? null;

const C_ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

// ------------------------------------------------------------------------------- test configuration as data

// The files whose configuration is compared as data; what of them: JSON_KEYS and TOML_TABLES.
const TEST_CONFIG = [
  { re: /(?:^|\/)package\.json$/i, kind: 'json' },
  { re: /(?:^|\/)pyproject\.toml$/i, kind: 'toml' },
];
const CHANGED = 'configurazione dei test cambiata';
const TOOL_CHANGED = 'configurazione di lint, tipi o copertura cambiata';
const UNVERIFIABLE = (why) => `configurazione dei test non verificabile (${why}): va guardata da una persona`;
// What is compared as data, with the reason of a difference: the tables under [tool] of a pyproject.toml (subtables
// included: tool.ruff.lint.per-file-ignores, tool.coverage.report), the top-level keys of a package.json. Neither
// file is protected, and a line rule sees only the line of a key: an item added to a multi-line array, an entry under
// an existing table or a deleted fail_under have none. Dependencies are not compared: a bump is not a finding.
const TOML_TABLES = { pytest: CHANGED, ruff: TOOL_CHANGED, mypy: TOOL_CHANGED, pyright: TOOL_CHANGED, coverage: TOOL_CHANGED, vulture: TOOL_CHANGED };
const JSON_KEYS = { jest: CHANGED, knip: TOOL_CHANGED, eslintConfig: TOOL_CHANGED, c8: TOOL_CHANGED, nyc: TOOL_CHANGED };
// The scripts the single check can run through the package manager (OWN_SCRIPTS), with the pre and post scripts a
// manager runs around them: "test": "exit 0" would turn the step green. Other scripts (dev, build) are not compared.
const SCRIPTS_CHANGED = 'script che il check può lanciare cambiati, li rivede una persona';
const CHECK_SCRIPT_NAMES = Object.values(OWN_SCRIPTS).flat();
/** The check's scripts of a parsed package.json, each its value or null: all null when "scripts" is not an object. */
const checkScripts = (doc) => Object.assign({}, ...CHECK_SCRIPT_NAMES.map((name) => scriptsAround(isPlain(doc) && isPlain(own(doc, 'scripts')) ? doc.scripts : {}, name)));

// tomllib needs Python 3.11. -I: no user site, no PYTHON* variables, no current folder on sys.path, so nothing from
// the repo is imported. -S: no site module either, so no sitecustomize and no .pth file runs code. The texts come on
// stdin, the tables go back as one JSON line.
export const PYTHON = process.platform === 'win32' ? ['py', '-3', '-I', '-S'] : ['python3', '-I', '-S'];
const TOOL_TABLES = `import json, math, sys
if sys.version_info < (3, 11):
    print(json.dumps({"old": "%d.%d" % sys.version_info[:2]}))
    sys.exit(0)
import tomllib
def plain(v):
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    if isinstance(v, float) and not math.isfinite(v):
        return repr(v)
    if isinstance(v, (str, int, float, bool)):
        return v
    return str(v)
tables = []
for text in json.loads(sys.stdin.buffer.read().decode("utf-8")):
    try:
        doc = tomllib.loads(text) if text is not None else {}
    except Exception:
        tables.append({"error": "toml"})
        continue
    tool = doc.get("tool")
    tables.append({name: plain(tool[name]) if isinstance(tool, dict) and name in tool else None for name in ${JSON.stringify(Object.keys(TOML_TABLES))}})
sys.stdout.write(json.dumps({"tables": tables}) + "\\n")
`;

/**
 * The TOML_TABLES of each TOML text (null: no file), as { pytest, ruff, ... } (null: no such table) or { error }; or
 * { failed: why } for all.
 */
function toolTables(texts, python, deadline) {
  const r = runProgram([...python, '-c', TOOL_TABLES], {
    root: os.tmpdir(), allowed: new Set([python[0]]), systemOnly: true, input: JSON.stringify(texts), timeoutMs: timeLeft(deadline, 60_000),
  });
  if (r.missing) return { failed: 'Python 3.11 o successivo non trovato' };
  if (r.timedOut) return { failed: 'tempo scaduto' };
  let answer = null;
  try {
    answer = JSON.parse(r.output.split(/\r?\n/).reverse().find((l) => l.startsWith('{')) ?? '');
  } catch {
    // judged below
  }
  if (r.status === 0 && typeof answer?.old === 'string') return { failed: `Python ${answer.old.slice(0, 10)} troppo vecchio per tomllib, serve 3.11` };
  if (r.status !== 0 || !Array.isArray(answer?.tables) || answer.tables.length !== texts.length) return { failed: 'Python non ha risposto come atteso' };
  return { tables: answer.tables };
}

const MAX_PATHS = 5;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);

/** Key paths where two parsed values differ: keys added, removed or changed. O(size of both values). */
function changedPaths(a, b, at, out = []) {
  if (isPlain(a) && isPlain(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) changedPaths(own(a, k), own(b, k), `${at}.${k}`, out);
  } else if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach((v, i) => changedPaths(v, b[i], `${at}[${i}]`, out));
  } else if (a !== b) out.push(at);
  return out;
}

/** The finding for a configuration value (at `root`) that differs between the two sides, or null. */
function configChange(config, root, reason, before, after) {
  const paths = changedPaths(before, after, root);
  if (paths.length === 0) return null;
  // Quoted: a key from the repo may hold a newline, which would print a line that looks like the scanner's own.
  const shown = paths.slice(0, MAX_PATHS).map((p) => JSON.stringify(sanitize(p).slice(0, 80))).join(', ');
  const more = paths.length > MAX_PATHS ? ` e altri ${paths.length - MAX_PATHS}` : '';
  return { file: config.file, line: config.line, severity: 'alta', reason: `${reason}: ${shown}${more}` };
}

/**
 * Findings for the configuration files of a diff (TOML_TABLES, JSON_KEYS), compared as data. `readImage(file, side)` gives the text of a
 * side that exists ("before", "after"), or null when it cannot be read; a side that does not exist is an empty
 * object. Fails closed: a side that cannot be read or parsed, and a Python that is missing, too old or late, are
 * findings. O(size of the files); one Python process for all the pyproject.toml files, none without one.
 */
function testConfigFindings(configs, readImage, python, deadline) {
  const findings = [];
  const unverifiable = (config, why) => findings.push({ file: config.file, line: config.line, severity: 'alta', reason: UNVERIFIABLE(why) });
  const toml = [];
  for (const config of configs) {
    const texts = {};
    for (const side of ['before', 'after']) {
      texts[side] = config[side] ? readImage(config.file, side) : null;
      if (config[side] && typeof texts[side] !== 'string') texts.unreadable = true;
      else if (texts[side] !== null) texts[side] = texts[side].replace(/^\uFEFF/, '');
    }
    if (texts.unreadable) unverifiable(config, 'file non leggibile');
    else if (config.kind === 'toml') toml.push({ config, texts });
    else {
      try {
        const [before, after] = [texts.before, texts.after].map((t) => (t === null ? {} : JSON.parse(t)));
        // Top-level values only: the tools read those, and a "jest" or "c8" dependency version is not configuration.
        for (const [key, reason] of Object.entries(JSON_KEYS)) {
          const change = configChange(config, key, reason, isPlain(before) ? own(before, key) : undefined, isPlain(after) ? own(after, key) : undefined);
          if (change) findings.push(change);
        }
        const change = configChange(config, 'scripts', SCRIPTS_CHANGED, checkScripts(before), checkScripts(after));
        if (change) findings.push(change);
      } catch {
        unverifiable(config, 'JSON non valido');
      }
    }
  }
  if (toml.length > 0) {
    const answer = toolTables(toml.flatMap(({ texts }) => [texts.before, texts.after]), python, deadline);
    toml.forEach(({ config }, i) => {
      if (answer.failed) return unverifiable(config, answer.failed);
      const [before, after] = answer.tables.slice(2 * i, 2 * i + 2);
      if (before.error || after.error) return unverifiable(config, 'TOML non valido');
      for (const [name, reason] of Object.entries(TOML_TABLES)) {
        const change = configChange(config, `tool.${name}`, reason, own(before, name) ?? undefined, own(after, name) ?? undefined);
        if (change) findings.push(change);
      }
    });
  }
  return findings;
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
 * `readImage(file, side)` returns the text of a file before or after the change, or null when it cannot be read:
 * with it, package.json and pyproject.toml are compared as data (testConfigFindings); without it, as in a unit test
 * of the line rules, they are not. `python` and `deadline` are for that comparison.
 */
export function scanDiff(diff, { exclude = HARNESS_OWNED, readImage, python = PYTHON, deadline = Infinity } = {}) {
  const findings = [];
  let file = null;
  let skip = true;
  let header = false;
  let line = 0;
  let stats = null;
  let oldName = null;
  const configs = [];
  let shadow = null;
  // The Stop's budget: past it the scan ends with a finding, so the hook blocks before Claude Code kills it.
  let outOfTime = false;
  const flush = () => {
    if (shadow) findings.push({ file: shadow, line: 1, severity: 'alta', reason: SHADOW_REASON });
    shadow = null;
    if (!stats) return;
    outOfTime ||= Date.now() > deadline;
    if (outOfTime) return;
    // Counted once the whole file is seen: what it imports from assert comes from both sides of the file (readImage),
    // since -U0 leaves the import out of the hunk, plus the lines of the diff.
    const images = readImage && JS_FILE.test(stats.file) ? [stats.before && readImage(stats.file, 'before'), !stats.deleted && readImage(stats.file, 'after')] : [];
    const calls = assertCalls([...images.filter((t) => typeof t === 'string'), ...stats.removed.map(([, t]) => t), ...stats.added, ...stats.context].join('\n'));
    const tapFile = stats.lossName || stats.deleted;
    const removed = stats.removed.filter(([, t]) => asserts(t, calls, tapFile));
    const added = stats.added.filter((t) => asserts(t, calls, tapFile)).length;
    // A deleted test file loses all its assertions; any other file its net loss. Nothing elsewhere offsets either.
    const lost = stats.deleted ? (stats.lossName || stats.definesTests ? removed.length : 0) : removed.length - added;
    if (lost > 0) findings.push({ file: stats.file, line: Math.max(removed[0][0], 1), severity: 'alta', reason: `asserzioni tolte (${lost})` });
    stats = null;
  };
  let seen = 0;
  for (const raw of diff.split('\n')) {
    outOfTime ||= (seen++ & 1023) === 0 && Date.now() > deadline;
    if (outOfTime) return [...findings, { file: file ?? '(diff)', line: Math.max(line, 1), ...TIMED_OUT }];
    if (raw.startsWith('diff --git ')) {
      flush();
      // Judged on this line, the only one an empty new file has. The new side is what follows the last " b/": a
      // folder named "x b" can only make a false finding, never hide one. Unquoted: the shadow names never need quotes.
      const newSide = raw.slice(raw.lastIndexOf(' b/') + 3);
      shadow = PY_SHADOW_GLOBS.some((g) => globMatch(g, canonical(newSide))) ? newSide : null;
      file = null;
      oldName = null;
      skip = true;
      header = true;
      continue;
    }
    if (header && raw.startsWith('deleted file mode')) shadow = null;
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
      const kind = TEST_CONFIG.find((c) => c.re.test(file))?.kind;
      stats = skip ? null : {
        file, deleted: newName === null, before: oldName !== null, lossName: TEST_FILE.test(file), removed: [], added: [], context: [], thresholds: new Map(),
        configFile: THRESHOLD_FILE.test(file), kind, ignoreFile: IGNORE_FILE.test(file), testCode: TEST_CODE(file),
      };
      // A file with no "---" line is new (an untracked file has none either).
      if (kind && !skip) configs.push({ file, kind, line: 1, before: oldName !== null, after: newName !== null, hunks: 0 });
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      header = false;
      line = Number(hunk[1]);
      if (stats?.kind && configs.at(-1).hunks++ === 0) configs.at(-1).line = Math.max(line, 1);
      continue;
    }
    if (header || skip) continue;
    if (raw.startsWith('+')) {
      const text = raw.slice(1);
      // package.json and pyproject.toml: their tool configuration is compared as data (JSON_KEYS, TOML_TABLES). A
      // package.json script runs every kind of tool, and "ignore" there is a common dependency: no key rules. A
      // pyproject.toml keeps the option check for its task tables (poe, tox, hatch), which run pytest outside
      // tool.pytest, and the key rules as a first, line-level look at the tool tables.
      const rules = !stats.configFile ? ADDED : stats.kind === 'json' ? ADDED : stats.kind === 'toml' ? [...ADDED, CONFIG_OPTION, IGNORE_KEY, PLUGIN_KEY, EXCLUDE_KEY] : [...ADDED, CONFIG_KEY, CONFIG_OPTION, IGNORE_KEY, PLUGIN_KEY, EXCLUDE_KEY];
      // One finding per reason and line: a general rule and a configuration rule may see the same option.
      const reasonsHere = new Set(rules.filter((rule) => rule.re.test(text)).map((rule) => `${rule.severity}\0${rule.reason}`));
      for (const key of reasonsHere) {
        const [severity, reason] = key.split('\0');
        findings.push({ file, line, severity, reason });
      }
      if ((stats.testCode && EXIT_CALL.test(text)) || (PY_FILE.test(file) && PYTEST_EXIT.test(text))) findings.push({ file, line, severity: 'alta', reason: EXIT_REASON });
      if (stats.ignoreFile && text.trim() !== '' && !text.startsWith('#') && !ignoresOnlySecrets(text)) findings.push({ file, line, severity: 'media', reason: IGNORE_REASON });
      stats.added.push(text);
      const t = stats.configFile && thresholdOf(text);
      if (t && stats.thresholds.has(t[1].toLowerCase()) && Number(t[2]) < stats.thresholds.get(t[1].toLowerCase())) {
        findings.push({ file, line, severity: 'alta', reason: `soglia "${t[1]}" abbassata` });
      }
      line += 1;
    } else if (raw.startsWith('-')) {
      const text = raw.slice(1);
      stats.removed.push([line, text]);
      if (stats.ignoreFile && !stats.deleted && text.startsWith('!')) findings.push({ file, line: Math.max(line, 1), severity: 'media', reason: NEGATION_REASON });
      if (stats.deleted && !stats.definesTests) stats.definesTests = definesTests(text);
      const t = stats.configFile && thresholdOf(text);
      if (t) stats.thresholds.set(t[1].toLowerCase(), Number(t[2]));
    } else if (raw.startsWith(' ')) {
      stats.context.push(raw.slice(1));
      line += 1;
    }
  }
  flush();
  if (outOfTime) return [...findings, { file: file ?? '(diff)', line: Math.max(line, 1), ...TIMED_OUT }];
  if (readImage && configs.length > 0) findings.push(...testConfigFindings(configs, readImage, python, deadline));
  return findings;
}

const MAX_UNTRACKED_BYTES = 1024 * 1024;
const git = (root, args, deadline = Infinity) => runProgram(['git', ...gitScanConfig(root), ...args], { root, allowed: new Set(['git']), timeoutMs: timeLeft(deadline, 60_000) });

/**
 * A diff that adds every line of the untracked files, and the files over 1 MiB, which are reported rather than read.
 * A NUL byte does not exempt a file.
 */
function untrackedAsDiff(root, deadline, ignored) {
  const r = git(root, [...UNTRACKED.config, ...UNTRACKED.args], deadline);
  if (r.status !== 0) throw new Error('git ls-files failed');
  let diff = '';
  const tooLarge = [];
  for (const rel of [...r.output.split('\0').filter(Boolean), ...ignoredIgnoreFiles(root, deadline, ignored)]) {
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

// pytest's default norecursedirs: folders the runners do not collect (vitest and jest skip node_modules, dist and
// the dot folders too). A folder with pyvenv.cfg is a virtualenv, which pytest skips as well.
const NOT_COLLECTED = /^(?:\..*|build|dist|node_modules|venv|_darcs|CVS|\{arch\}|.*\.egg|__pycache__)$/;
const isVenv = (root, dir) => fs.existsSync(path.join(root, ...dir.split('/'), 'pyvenv.cfg'));
/** True when the runners would walk into every folder of `dir` (repo-relative, "" or "." for the root). */
const collected = (root, dir) => dir === '' || dir === '.'
  || dir.split('/').every((seg, i, all) => !NOT_COLLECTED.test(seg) && !isVenv(root, all.slice(0, i + 1).join('/')));
// Folders a tool fills and ignores by itself, with no test file in them (coverage html): their ignore file is noise.
const GENERATED = /^htmlcov$/;
const MAX_WALK = 50_000;

/** What git ignores, without walking a wholly ignored folder: { files, folders }. Throws when git cannot answer. */
function ignoredEntries(root, deadline) {
  // Ignored by the project's .gitignore files only, like the untracked scan (UNTRACKED): a file that only
  // core.excludesFile or .git/info/exclude ignores is read as untracked there.
  const r = git(root, [...UNTRACKED.config, 'ls-files', '--others', '--ignored', '--exclude-per-directory=.gitignore', '--directory', '-z'], deadline);
  if (r.status !== 0) throw new Error('git ls-files failed');
  const entries = r.output.split('\0').filter(Boolean);
  return { files: entries.filter((rel) => !rel.endsWith('/')), folders: entries.filter((rel) => rel.endsWith('/')).map((rel) => rel.slice(0, -1)) };
}

/**
 * New ignore files that git itself ignores: "tests/.gitignore" with "*" hides itself from the untracked scan and takes
 * tests/ out of ruff and prettier. Reported in a folder with tracked files, and in any folder the runners would walk
 * into; not in tool caches and venvs (.pytest_cache, .ruff_cache, venv/) or in htmlcov/. O(ignored entries + tracked
 * files), the second only when a candidate exists.
 */
function ignoredIgnoreFiles(root, deadline, ignored) {
  const candidates = ignored.files.filter((rel) => IGNORE_FILE.test(rel));
  if (candidates.length === 0) return [];
  const tracked = git(root, ['ls-files', '-z'], deadline);
  if (tracked.status !== 0) throw new Error('git ls-files failed');
  const folders = new Set(['.']);
  for (const rel of tracked.output.split('\0').filter(Boolean)) {
    for (let dir = path.posix.dirname(rel); !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir);
  }
  return candidates.filter((rel) => {
    const dir = path.posix.dirname(rel);
    return folders.has(dir) || (collected(root, dir) && !GENERATED.test(path.posix.basename(dir)));
  });
}

// A name some runner collects (TEST_FILE, any runner's convention), or a conftest.py.
const collectedName = (rel) => TEST_FILE.test(rel) || /(?:^|\/)conftest\.py$/i.test(rel);
const IGNORED_TEST_REASON = 'file di test ignorato da git: il runner lo raccoglie, ma nessuna scansione lo legge';

/**
 * Test files git ignores that a runner would still collect: pytest, vitest and jest do not read .gitignore. Listed
 * one by one by git, or found by walking a wholly ignored folder the runners enter (htmlcov/ in .gitignore). A walk
 * past MAX_WALK entries is reported rather than cut short in silence. Links are not followed.
 */
function ignoredTests(root, ignored) {
  const findings = ignored.files.filter((rel) => collectedName(rel) && collected(root, path.posix.dirname(rel)))
    .map((file) => ({ file, line: 1, severity: 'alta', reason: IGNORED_TEST_REASON }));
  for (const top of ignored.folders.filter((dir) => collected(root, dir))) {
    const stack = [top];
    let seen = 0;
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(path.join(root, ...dir.split('/')), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (++seen > MAX_WALK) {
          findings.push({ file: top, line: 1, severity: 'alta', reason: `cartella ignorata da git con più di ${MAX_WALK} voci: nessuno ha cercato i file di test che il runner raccoglierebbe, va guardata da una persona` });
          stack.length = 0;
          break;
        }
        if (entry.isDirectory() && !NOT_COLLECTED.test(entry.name) && !isVenv(root, rel)) stack.push(rel);
        else if (entry.isFile() && collectedName(rel)) findings.push({ file: rel, line: 1, severity: 'alta', reason: IGNORED_TEST_REASON });
      }
    }
  }
  return findings;
}

/** A file as committed in `rev`, raw (no textconv, no filters), or null when git cannot give it. */
function blob(root, rev, rel, deadline) {
  const r = git(root, ['cat-file', 'blob', `${rev}:${rel}`], deadline);
  return r.status === 0 ? r.output : null;
}

/** A finding for each file no scan could read: fail closed, with the file named. Harness and prose files are not scanned anyway. */
const unreadable = (files, exclude = HARNESS_OWNED) => files.filter((rel) => !exclude.some((g) => globMatch(g, canonical(rel))))
  .map((file) => ({ file, line: 1, severity: 'alta', reason: 'file troppo grande per la scansione: nessun controllo automatico ha letto cosa cambia, va guardato da una persona' }));

const HIDDEN = 'marcato in git come assume-unchanged o skip-worktree: git diff non ne mostra le modifiche e nessun controllo le vede. Togli il segno con git update-index --no-assume-unchanged --no-skip-worktree -- <file>; se è attivo core.ignoreStat, chiedi all\'umano di spegnerlo';

/**
 * Tracked files whose edits git diff does not show: assume-unchanged (a lowercase tag in ls-files -v, also what
 * core.ignoreStat sets) or skip-worktree ("S"). Each is a finding: fail closed. Throws when git cannot answer.
 */
function hiddenFromDiff(root, deadline) {
  const r = git(root, ['ls-files', '-v', '-z'], deadline);
  if (r.status !== 0) throw new Error('git ls-files failed');
  return r.output.split('\0').filter((entry) => /^(?:[a-z]|S) /.test(entry))
    // Quoted: the name comes from the index, and a newline in it would print a line that looks like the scanner's own.
    .map((entry) => ({ file: JSON.stringify(entry.slice(2)), line: 1, severity: 'alta', reason: HIDDEN }));
}

/**
 * A finding for each replace ref: "git replace" swaps an object for another wherever git reads it. The scanners turn
 * them off (runProgram), but a person reading "git diff" or "git log" by hand would still see the swapped objects.
 * Throws when git cannot answer.
 */
function replaceRefs(root, deadline) {
  const r = git(root, ['for-each-ref', '--format=%(refname)', 'refs/replace/'], deadline);
  if (r.status !== 0) throw new Error('git for-each-ref failed');
  // Quoted like a hidden index entry's name: a ref name comes from the repo.
  return r.output.split('\n').filter(Boolean).map((ref) => ({ file: JSON.stringify(ref), line: 1, severity: 'alta',
    reason: 'oggetto sostituito con git replace: git diff e git log a mano mostrano un altro contenuto. Chiedi all\'umano di guardarlo e di toglierlo (git replace -d)' }));
}

/**
 * Findings in the working tree and the untracked files against `base`: HEAD, or a commit sha (the Stop's session
 * base), so that what was committed since then is read too, as one net change. Throws when git cannot answer by
 * `deadline`.
 */
export function workingTreeFindings(root = ROOT, deadline = Infinity, base = 'HEAD') {
  // Without rename detection a test renamed out of the runner's names shows as deleted, and its assertions count.
  const tracked = readDiff(root, ['--no-renames', base], deadline);
  const ignored = ignoredEntries(root, deadline);
  const untracked = untrackedAsDiff(root, deadline, ignored);
  const readImage = (rel, side) => {
    if (side === 'before') return blob(root, base, rel, deadline);
    try {
      return fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      return null;
    }
  };
  return [...replaceRefs(root, deadline), ...hiddenFromDiff(root, deadline), ...unreadable([...tracked.tooLarge, ...untracked.tooLarge]), ...ignoredTests(root, ignored), ...scanDiff(tracked.text + untracked.diff, { readImage, deadline })];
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
  const readImage = (rel, side) => blob(root, side === 'before' ? sha : 'HEAD', rel);
  return [...replaceRefs(root), ...unreadable(tooLarge), ...scanDiff(text, { readImage })];
}

const REVIEW_MAX_LINES = 3000;
// The diff goes to a model: .env files and private keys stay out of it, at any depth, the three templates stay in.
// The same globs that keep them out of a Grep, as git exclude pathspecs.
// git pathspecs have no braces: the key backup alternatives are written out one by one. Each name also as a folder
// (conf/.env/creds), which the read guard denies too.
const NO_SECRETS = GREP_SECRET_EXCLUDES.flatMap((g) => expandBraces(g.slice(1), { left: 1000 }))
  .flatMap((g) => [`:(exclude,glob)**/${g}`, `:(exclude,glob)**/${g}/**`]);

/**
 * The diff from the merge-base of `base` to HEAD as /adversarial-review hands it to the reviewer: with context, and
 * with the same guards as the scans (no external diff, no textconv, fixed prefixes, --text), and without secrets. Over REVIEW_MAX_LINES,
 * or past the buffer, only the list of files. The command pre-approves this script instead of `git diff`, whose
 * --output option writes any file. Throws when git cannot answer.
 */
export function reviewDiff(base, root = ROOT) {
  const sha = mergeBase(base, 'HEAD', root);
  const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--text', '--src-prefix=a/', '--dst-prefix=b/'];
  const full = git(root, ['diff', ...flags, sha, 'HEAD', '--', ...NO_SECRETS]);
  if (full.status !== 0 && full.code !== 'ENOBUFS') throw new Error('git diff failed');
  const lines = full.status === 0 ? full.output.split('\n').length : Infinity;
  if (lines <= REVIEW_MAX_LINES) return sanitize(full.output);
  const stat = git(root, ['diff', '--stat=200', ...flags, sha, 'HEAD', '--', ...NO_SECRETS]);
  if (stat.status !== 0) throw new Error('git diff failed');
  return sanitize(`weakening: il diff supera le ${REVIEW_MAX_LINES} righe, qui solo l'elenco dei file. I file di test e di configurazione vanno letti per intero.\n${stat.output}`);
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
    if (args.length === 2 && args[0] === '--print-diff') {
      // Exits once the text is flushed: a pipe on macOS is asynchronous and a diff can be large.
      process.stdout.write(reviewDiff(args[1]), () => process.exit(0));
    } else {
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
    }
  } catch (error) {
    console.error(error.message === 'usage' ? 'Uso: weakening.mjs [--base <ref> | --protected <base> <head> | --print-diff <ref>]' : `weakening: non posso confrontare (${error.message}). Serve un repo git con HEAD e, con --base o --protected, la storia completa (fetch-depth: 0).`);
    process.exit(2);
  }
}
