"""agent-harness (S3): the repo files that `python -m <tool>` would import in place of the real modules.

    python -I -S .claude/hooks/py-shadow.py <repo root> <module> [<module> ...]

`python -m` puts the repo root first on sys.path, and project imports may need it there. So a root module or
regular package named like
  - a module of the standard library (argparse.py),
  - a module installed outside the repo or in its venv (pluggy.py, which pytest imports),
  - or the module of a step itself, installed or not (pytest.py, unittest/),
runs in place of the real one, and one sys.exit(0) turns the step green. The project's own package installed from
this repo, editable or not, is not a shadow. One line per shadowing file and exit 3; exit 0 when there is none.
Any other exit (a crash exits 1) means the probe could not answer: the caller keeps the step red.
Run isolated (-I): neither the repo nor this folder is on sys.path, so the probe itself cannot be shadowed. Without
site (-S): no sitecustomize and no .pth file runs code in the probe; the folders site would add are read here.
Protected file: only a human changes it. Time O(root entries), plus O(installed distributions) on a hit.
"""
import importlib.machinery
import json
import os
import site
import sys
import sysconfig
import urllib.parse
import urllib.request
from importlib import metadata

FINDER = importlib.machinery.PathFinder


def real(path):
    return os.path.normcase(os.path.realpath(path))


def inside(path, folder):
    try:
        return os.path.commonpath([path, folder]) == folder
    except ValueError:  # another drive
        return False


def stdlib_names():
    names = getattr(sys, "stdlib_module_names", None)  # Python 3.10+
    if names is not None:
        return set(names)
    # Older Pythons: what the standard library folders hold, plus the modules built into the interpreter.
    found = set(sys.builtin_module_names)
    stdlib = sysconfig.get_paths()["stdlib"]
    for folder in (stdlib, os.path.join(stdlib, "lib-dynload")):
        for name in os.listdir(folder) if os.path.isdir(folder) else []:
            if name != "site-packages":
                found.add(name.split(".")[0])
    return found


def root_modules(root):
    """{module name: file or folder name} for the modules and regular packages at the root of the repo."""
    suffixes = sorted(importlib.machinery.all_suffixes(), key=len, reverse=True)
    found = {}
    for entry in os.scandir(root):
        if entry.name.startswith("."):
            continue
        if entry.is_dir():
            # A folder without __init__ is a namespace portion: it never wins over a module found later on the path.
            regular = any(os.path.isfile(os.path.join(entry.path, "__init__" + s)) for s in suffixes)
            name = entry.name if regular else None
        else:
            suffix = next((s for s in suffixes if entry.name.endswith(s)), None)
            name = entry.name[: -len(suffix)] if suffix else None
        # __main__ and __init__ at the root are never imported by name.
        if name and name.isidentifier() and not (name.startswith("__") and name.endswith("__")):
            found.setdefault(name, entry.name)
    return found


def own_files(root, paths):
    """The files installed by the distributions this repo was installed as (direct_url.json, as pip and uv record
    it). A file, not a name: a record that only names a module (top_level.txt) must not exempt one that another
    distribution installed."""
    own = set()
    for dist in metadata.distributions(path=paths):
        try:
            url = urllib.parse.urlparse(json.loads(dist.read_text("direct_url.json") or "{}").get("url", ""))
        except (ValueError, AttributeError):
            continue
        local = url.scheme == "file" and url.netloc in ("", "localhost")
        if not local or real(urllib.request.url2pathname(url.path)) != root:
            continue
        own.update(real(dist.locate_file(f)) for f in dist.files or [])
    return own


def venv_prefix():
    """The venv this interpreter belongs to, or None. Without site (-S) sys.prefix stays the base installation: the
    venv is found as site finds it, by the pyvenv.cfg next to the interpreter or one folder up."""
    here = os.path.dirname(os.path.abspath(sys.executable))
    for folder in (here, os.path.dirname(here)):
        if os.path.isfile(os.path.join(folder, "pyvenv.cfg")):
            return folder
    return None


def site_paths():
    """The folders site would add for the child: site-packages (of the venv, and of the base installation when the
    venv includes it), the user site, and the folders their .pth files list. Read, never run: a .pth line that starts
    with "import" is code, and is skipped like everything else site would execute."""
    venv = venv_prefix()
    shared = venv is None
    if venv:
        try:
            config = open(os.path.join(venv, "pyvenv.cfg"), encoding="utf-8", errors="replace").read()
        except OSError:
            config = ""
        shared = any(line.split("=", 1)[0].strip().lower() == "include-system-site-packages"
                     and line.split("=", 1)[-1].strip().lower() == "true" for line in config.splitlines())
    prefixes = ([venv] if venv else []) + ([sys.prefix] if shared else [])
    found = []
    for folder in [*site.getsitepackages(prefixes), *([site.getusersitepackages()] if shared else [])]:
        if not os.path.isdir(folder):
            continue
        found.append(folder)
        for name in sorted(os.listdir(folder)):
            if not name.endswith(".pth"):
                continue
            try:
                lines = open(os.path.join(folder, name), encoding="utf-8", errors="replace").read().splitlines()
            except OSError:
                continue
            for line in lines:
                line = line.strip()
                if line and not line.startswith(("#", "import ", "import\t")):
                    listed = os.path.join(folder, line)
                    if os.path.isdir(listed):
                        found.append(listed)
    return found


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # read as UTF-8 by the check, Windows pipes too
    root = real(sys.argv[1])
    steps = {m.split(".")[0] for m in sys.argv[2:]}
    # A venv inside the repo holds installed modules: a module there is not the project's own.
    prefixes = {real(p) for p in (sys.prefix, sys.base_prefix, sys.exec_prefix, venv_prefix() or sys.prefix)}
    venvs = [p for p in prefixes if p != root and inside(p, root)]
    # What the child finds after the root: this sys.path, and what -I left out (PYTHONPATH, the user site).
    extra = os.environ.get("PYTHONPATH", "").split(os.pathsep) + site_paths()
    paths = [p for p in sys.path + extra if p and real(p) != root]

    def from_repo(spec):
        places = ([spec.origin] if spec.origin else []) + list(spec.submodule_search_locations or [])
        return any(inside(real(p), root) and not any(inside(real(p), v) for v in venvs) for p in places)

    stdlib = stdlib_names()
    found = {}
    installed = {}
    for name, entry in root_modules(root).items():
        if name in stdlib:
            found[name] = (entry, "libreria standard")
            continue
        spec = FINDER.find_spec(name, paths)
        if spec is not None and not from_repo(spec):
            installed[name] = (entry, spec)
    if installed:
        own = own_files(root, paths)
        found.update({name: (entry, "pacchetto installato") for name, (entry, spec) in installed.items()
                      if not (spec.origin and real(spec.origin) in own)})
    # The step's own module, installed or not: with the root first, a repo file must not be what it resolves to.
    for name in steps - set(found):
        spec = FINDER.find_spec(name, [root, *paths])
        if spec is not None and from_repo(spec):
            places = ([spec.origin] if spec.origin else []) + list(spec.submodule_search_locations or [])
            found[name] = (os.path.relpath(places[0], root), "modulo del passo")
    for name in sorted(found):
        print("modulo %s ombreggiato da un file del repo: %s (%s)" % (name, *found[name]))
    return 3 if found else 0


if __name__ == "__main__":
    sys.exit(main())
