#!/bin/sh
# Installs the work-settings template for the current user:
#   1. registers the marketplace (this folder by default, or the GitHub source you pass),
#   2. installs the "globale" plugin at user scope,
#   3. copies Globale/templates/CLAUDE.md to ~/.claude/CLAUDE.md ONLY if that file does not exist.
# Stack plugins and third-party entries are installed by hand, per project: see README.md.
#
# Usage:
#   ./install.sh
#   ./install.sh AlRivoli/claude-work-settings-template#v0.2.2
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
source=${1:-$here}

# Every command is printed before it runs, so you see exactly what touches your profile.
run() {
  printf '> %s\n' "$*"
  "$@"
}

run claude plugin marketplace add "$source" --scope user
run claude plugin install globale@work-settings --scope user

config_dir=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
template=$here/Globale/templates/CLAUDE.md
target=$config_dir/CLAUDE.md

if [ -e "$target" ]; then
  echo "$target already exists: left untouched. Compare it with $template."
else
  run mkdir -p "$config_dir"
  printf '> copy %s -> %s (no overwrite)\n' "$template" "$target"
  # noclobber: the redirect fails instead of replacing a file created in the meantime.
  (set -C; cat "$template" > "$target")
  echo "Done. Open $target and replace <YOUR LANGUAGE> with the language you want replies in."
fi
