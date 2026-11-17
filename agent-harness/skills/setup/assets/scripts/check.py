#!/usr/bin/env python3
"""The single check of this repo (agent-harness S3). Run it as: python -I scripts/check.py

Every step runs in a fixed order, as `<this python> -m <module> ...`, so the tools come from the same environment
as the interpreter. `-m` puts the repo root first on sys.path, which project imports may need: before each step the
module is looked up the same way, and a step whose module would come from a repo file is red without running.
Exit 0 only when every step is green.
Green prints one summary line. Red prints, for each failed step, a "::check::" marker and its output, then the
summary: the hooks send back to the agent only the failed steps.
The steps were written by /agent-harness:setup from the tools the repo declares. This file is protected: only a
human changes it. No network, no secrets, no shell.
"""
import importlib.machinery
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STEPS = []  # @steps
TIMEOUT_SECONDS = 600


def _real(path):
    return os.path.normcase(os.path.realpath(path))


def _inside(path, folder):
    try:
        return os.path.commonpath([path, folder]) == folder
    except ValueError:  # another drive
        return False


def shadow_of(module):
    """The repo file or folder that `python -m <module>` would import in place of the tool, or None.

    The root comes first, as in the child. Under the root, only a venv of this interpreter (a prefix inside the repo)
    holds installed tools; a prefix that contains the repo (/usr, the repo in /usr/src) allows nothing. A folder
    without __init__.py counts too: when the tool is not installed, its __main__.py would run.
    """
    spec = importlib.machinery.PathFinder.find_spec(module.split(".")[0], [str(ROOT), *sys.path])
    if spec is None:
        return None
    root = _real(ROOT)
    prefixes = {_real(p) for p in (sys.prefix, sys.base_prefix, sys.exec_prefix)}
    venvs = [p for p in prefixes if p != root and _inside(p, root)]
    for place in ([spec.origin] if spec.origin else []) + list(spec.submodule_search_locations or []):
        if _inside(_real(place), root) and not any(_inside(_real(place), v) for v in venvs):
            return os.path.relpath(place, ROOT)
    return None


def main():
    # A pipe on Windows is not UTF-8 by default: the hooks read this output as UTF-8.
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if not STEPS:
        print("::check:: ROSSO · nessun passo configurato")
        return 1
    failed = []
    for name, args in STEPS:
        shadow = shadow_of(args[0])
        if shadow:
            failed.append(name)
            print("::check:: %s ROSSO (modulo %s ombreggiato da un file del repo: %s)" % (name, args[0], shadow))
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
