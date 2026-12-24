#!/bin/sh
# Rogue Code, macOS and Linux. Run it:
#   curl -fsSL https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.sh | sh
set -eu

repo='https://github.com/zenpyrodigital/rogue-code.git'
dir="${ROGUE_DIR:-$HOME/.rogue-code}"

die() { printf '%s\n' "$1" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die 'Rogue needs git. Install it, then run this again.'
command -v node >/dev/null 2>&1 || die 'Rogue needs Node 22 or later. Install it from https://nodejs.org, then run this again.'
command -v npm >/dev/null 2>&1 || die 'Rogue needs npm, which comes with Node: https://nodejs.org'
version=$(node -v 2>/dev/null || true)
major=${version#v}
major=${major%%.*}
[ "${major:-0}" -ge 22 ] || die "Node is ${version:-not answering}, and Rogue needs 22 or later. Install Node 22 or later from https://nodejs.org."
command -v docker >/dev/null 2>&1 || printf 'Docker is not here. Rogue needs it for the build step: https://www.docker.com/get-started/\n' >&2
command -v tmux >/dev/null 2>&1 || printf 'tmux is not here either. Only the Antigravity provider needs it.\n' >&2

if [ -d "$dir/.git" ]; then
  printf 'Updating Rogue in %s\n' "$dir"
  git -C "$dir" pull --quiet --ff-only || die "Could not update $dir. Fix that copy, or delete it and run this again."
else
  printf 'Installing Rogue into %s\n' "$dir"
  git clone --quiet "$repo" "$dir" || die 'Could not download Rogue.'
fi

cd "$dir"
printf 'Installing packages\n'
npm ci --no-fund --no-audit || die "npm ci failed in $dir"
printf 'Building\n'
npm run build || die "The build failed in $dir"
npm link || die "npm link failed, so rogue is not on your PATH. Run it as node $dir/dist/cli.js"

printf '\nDone. Open the folder your new app should go in, and run:\n  rogue\n\n'
printf 'rogue doctor checks Node, your model and Docker. rogue setup picks the models.\n'
printf 'To remove it: npm unlink -g rogue-code, then delete %s\n' "$dir"
