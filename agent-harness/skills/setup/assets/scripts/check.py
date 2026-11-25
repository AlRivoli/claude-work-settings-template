#!/usr/bin/env python3
"""The single check of this repo (agent-harness S3). Run it as: python -I scripts/check.py

Every step runs in a fixed order, as `<this python> -m <module> ...`, so the tools come from the same environment
as the interpreter. `-m` puts the repo root first on sys.path, which project imports may need: before the steps the
harness probe (.claude/hooks/py-shadow.py) looks for repo files that would run in place of a module, and while one
exists every step is red without running.
A test step is green only with proof that tests ran: pytest's JUnit report, unittest's "Ran N tests" and "OK",
with at least check.minTests tests (harness.json, default 1). Exit 0 only when every step is green.
Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
summary: the hooks send back to the agent only the failed steps.
The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected: only a
human changes it. It holds no secret and opens no connection itself, but every step runs the repo's code (tests,
conftest.py, configs) with the rights and the environment of whoever starts it: what that code reaches, the
network included, is not limited here. No shell: every step starts with shell=False.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STEPS = []  # @steps
TIMEOUT_SECONDS = 600
PROBE = ROOT / ".claude" / "hooks" / "py-shadow.py"
MAX_REPORT_BYTES = 64 * 1024 * 1024


def shadowed():
    """Why every step must stay red because a repo file would run in place of a module, or None.

    The harness probe answers in an isolated interpreter (-I -S), so neither the repo nor a .pth file can steer it.
    """
    if not PROBE.is_file():
        return "manca .claude/hooks/py-shadow.py: /agent-harness:setup 3"
    try:
        modules = [args[0] for _, args in STEPS]
        r = subprocess.run([sys.executable, "-I", "-S", str(PROBE), str(ROOT), *modules], cwd=ROOT,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, shell=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return "controllo dei moduli ombreggiati non parte: %s" % type(error).__name__
    if r.returncode == 0:
        return None
    if r.returncode == 3:
        return "; ".join(line.strip() for line in r.stdout.splitlines() if line.strip())
    return "controllo dei moduli ombreggiati non riuscito (exit %d)" % r.returncode


def min_tests():
    """The minimum of tests a test step must run: check.minTests in .claude/harness.json, set by a person; else 1."""
    try:
        value = json.loads((ROOT / ".claude" / "harness.json").read_text(encoding="utf-8-sig"))["check"]["minTests"]
    except (OSError, ValueError, KeyError, TypeError):
        return 1
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 1 else 1


def missing_evidence(module, output, junit, minimum):
    """Why a green test step proves nothing, or None. Exit 0 alone is not proof: test code can end the run with
    success before a test runs. pytest leaves a JUnit report; unittest prints "Ran N tests" and "OK" at the end."""
    if module == "pytest":
        try:
            if os.path.getsize(junit) > MAX_REPORT_BYTES:
                return "report JUnit di pytest troppo grande"
            report = open(junit, encoding="utf-8", errors="replace").read()
        except OSError:
            return "report JUnit di pytest mancante"
        suites = [dict(re.findall(r'(\w+)="(\d+)"', tag)) for tag in re.findall(r"<testsuite\b[^>]*>", report)]
        total = {key: sum(int(s.get(key, 0)) for s in suites) for key in ("tests", "skipped", "failures", "errors")}
        ran, failed = total["tests"] - total["skipped"], total["failures"] + total["errors"]
    elif module == "unittest":
        totals = re.findall(r"^Ran (\d+) tests? in ", output, re.M)
        status = re.findall(r"^(OK|FAILED)\b(?: \(([^)]*)\))?\s*$", output, re.M)
        if not totals or not status or status[-1][0] != "OK":
            return "manca «Ran N tests» con «OK» di unittest"
        skipped = re.search(r"\bskipped=(\d+)", status[-1][1])
        ran, failed = int(totals[-1]) - (int(skipped.group(1)) if skipped else 0), 0
    else:
        return None
    if failed:
        return "%d test falliti o in errore nel report" % failed
    if ran < minimum:
        return "%d test eseguiti (minimo %d)" % (ran, minimum)
    return None


def main():
    # A pipe on Windows is not UTF-8 by default: the hooks read this output as UTF-8.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if not STEPS:
        print("::check:: ROSSO · nessun passo configurato")
        return 1
    failed = []
    minimum = min_tests()
    for name, args in STEPS:
        # Before every step: an earlier step may have written a file that shadows the module of this one.
        shadow = shadowed()
        if shadow:
            failed.append(name)
            print("::check:: %s ROSSO (%s)" % (name, shadow))
            continue
        with tempfile.TemporaryDirectory(prefix="agent-harness-check-") as scratch:
            junit = os.path.join(scratch, "junit.xml")
            extra = ["--junitxml=" + junit] if args[0] == "pytest" else []
            try:
                r = subprocess.run([sys.executable, "-m", *args, *extra], cwd=ROOT, capture_output=True, text=True,
                                   encoding="utf-8", errors="replace", timeout=TIMEOUT_SECONDS, shell=False)
            except (OSError, subprocess.TimeoutExpired) as error:
                failed.append(name)
                print("::check:: %s ROSSO (non parte: %s)" % (name, type(error).__name__))
                continue
            output = (r.stdout + r.stderr).rstrip()
            why = "exit %d" % r.returncode if r.returncode != 0 else None
            if why is None:
                proof = missing_evidence(args[0], output, junit, minimum)
                why = proof and "nessuna prova che i test siano girati: " + proof
        if why:
            failed.append(name)
            print("::check:: %s ROSSO (%s)" % (name, why))
            if output:
                print(output)
    print("::check:: VERDE · %d passi" % len(STEPS) if not failed else "::check:: ROSSO · " + ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
