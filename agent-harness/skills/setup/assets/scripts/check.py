#!/usr/bin/env python3
"""The single check of this repo (agent-harness S3). Run it as: python -I scripts/check.py

Every step runs in a fixed order, as `<this python> -m <module> ...`, so the tools come from the same environment
as the interpreter. `-m` puts the repo root first on sys.path, which project imports may need: before the steps the
harness probe (.claude/hooks/py-shadow.py) looks for repo files that would run in place of a module, and while one
exists every step is red without running.
Exit 0 only when every step is green.
Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
summary: the hooks send back to the agent only the failed steps.
The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected: only a
human changes it. No network, no secrets, no shell.
"""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STEPS = []  # @steps
TIMEOUT_SECONDS = 600
PROBE = ROOT / ".claude" / "hooks" / "py-shadow.py"


def shadowed():
    """Why every step must stay red because a repo file would run in place of a module, or None.

    The harness probe answers in an isolated interpreter (-I), so the question itself cannot be shadowed.
    """
    if not PROBE.is_file():
        return "manca .claude/hooks/py-shadow.py: /agent-harness:setup 3"
    try:
        r = subprocess.run([sys.executable, "-I", str(PROBE), str(ROOT), *[args[0] for _, args in STEPS]], cwd=ROOT,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, shell=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return "controllo dei moduli ombreggiati non parte: %s" % type(error).__name__
    if r.returncode == 0:
        return None
    if r.returncode == 3:
        return "; ".join(line.strip() for line in r.stdout.splitlines() if line.strip())
    return "controllo dei moduli ombreggiati non riuscito (exit %d)" % r.returncode


def main():
    # A pipe on Windows is not UTF-8 by default: the hooks read this output as UTF-8.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if not STEPS:
        print("::check:: ROSSO · nessun passo configurato")
        return 1
    failed = []
    shadow = shadowed()
    for name, args in STEPS:
        if shadow:
            failed.append(name)
            print("::check:: %s ROSSO (%s)" % (name, shadow))
            continue
        try:
            r = subprocess.run([sys.executable, "-m", *args], cwd=ROOT, capture_output=True, text=True,
                               encoding="utf-8", errors="replace", timeout=TIMEOUT_SECONDS, shell=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            failed.append(name)
            print("::check:: %s ROSSO (non parte: %s)" % (name, type(error).__name__))
            continue
        if r.returncode != 0:
            failed.append(name)
            print("::check:: %s ROSSO (exit %d)" % (name, r.returncode))
            output = (r.stdout + r.stderr).rstrip()
            if output:
                print(output)
    print("::check:: VERDE · %d passi" % len(STEPS) if not failed else "::check:: ROSSO · " + ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
