#!/usr/bin/env python3
"""The single check of this repo (agent-harness S3). Run it as: python -I scripts/check.py

Every step runs in a fixed order, as `<this python> -m <module> ...`, so the tools come from the same environment
as the interpreter and nothing is looked up in the current directory. Exit 0 only when every step is green.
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


def main():
    # A pipe on Windows is not UTF-8 by default: the hooks read this output as UTF-8.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if not STEPS:
        print("::check:: ROSSO · nessun passo configurato")
        return 1
    failed = []
    for name, args in STEPS:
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
