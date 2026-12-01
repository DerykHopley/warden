#!/usr/bin/env bash
# The Guard Local release's check of each build: the binary is the target's architecture (as `file` names it), static
# on Linux, and, where this machine can run it, prints `guard-local <version>`. Fails naming what's wrong.
#   guard-local/scripts/check-binary.sh <binary> <target> <file's word for the arch> <runs: true|false> <version>
# Tested by scripts/test/guard-local-check-binary.test.sh.
set -euo pipefail

usage='usage: check-binary.sh <binary> <target> <arch word> <runs: true|false> <version>'
bin=${1:?$usage}
target=${2:?$usage}
arch=${3:?$usage}
runs=${4:?$usage}
version=${5:?$usage}

error() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

# -b: the description only. The path (target/<triple>/...) names the arch too, so it mustn't count.
described=$(file -b "$bin")
echo "$bin: $described"
[[ $described == *"$arch"* ]] || error "$bin isn't a $target binary: file says $described"

# Rust's musl targets link static PIE: no interpreter, no shared library (docs/research/guard-local.md, row 1).
if [[ $target == *-linux-musl && $described != *"static-pie linked"* && $described != *"statically linked"* ]]; then
  error "$bin isn't statically linked: file says $described"
fi

if [[ $runs == true ]]; then
  printed=$("$bin" --version)
  echo "$printed"
  [[ $printed == "guard-local $version" ]] || error "$bin --version prints \"$printed\", not \"guard-local $version\""
fi
