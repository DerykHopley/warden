#!/usr/bin/env bash
# Guard Local's release archive (guard-local/scripts/archive.sh): a target's built binary becomes
# guard-local-<target>.tar.gz holding one file, guard-local, and anything else in it fails the step. Runs against a
# fake build tree, so it runs on any machine. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-archive.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
archive_sh="$root/guard-local/scripts/archive.sh"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

# assert_equal <what> <expected> <actual>
assert_equal() {
  [[ "$2" == "$3" ]] || fail "$1"$'\n'"--- expected"$'\n'"$2"$'\n'"--- got"$'\n'"$3"
  pass "$1"
}

# assert_line <what> <fixed string> <text>: some line of the text contains it.
assert_line() {
  grep -qF -- "$2" <<<"$3" || fail "$1: no line contains: $2"$'\n'"--- in"$'\n'"$3"
  pass "$1"
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# run_archive <crate dir> [target]: runs the script from the crate's directory, as the workflow does. Output in $out,
# exit code in $code.
run_archive() {
  set +e
  out=$(cd "$1" && env -i PATH=/usr/bin:/bin bash "$archive_sh" "${@:2}" 2>&1)
  code=$?
  set -e
}

# A built binary: the archive holds it, and only it, under the name guard-local.
crate=$scratch/built
mkdir -p "$crate/target/x86_64-unknown-linux-musl/release"
printf 'a binary\n' >"$crate/target/x86_64-unknown-linux-musl/release/guard-local"
run_archive "$crate" x86_64-unknown-linux-musl
assert_equal "a built binary: exit 0" 0 "$code"
[[ -f "$crate/guard-local-x86_64-unknown-linux-musl.tar.gz" ]] ||
  fail "a built binary: no guard-local-x86_64-unknown-linux-musl.tar.gz in the crate's directory"$'\n'"$out"
pass "a built binary: writes guard-local-<target>.tar.gz in the crate's directory"
assert_equal "a built binary: the archive holds one file, guard-local" guard-local \
  "$(tar -tzf "$crate/guard-local-x86_64-unknown-linux-musl.tar.gz")"
assert_equal "a built binary: the archived file is the binary" "a binary" \
  "$(tar -xzOf "$crate/guard-local-x86_64-unknown-linux-musl.tar.gz" guard-local)"

# The archive would hold more than the one file (here a directory named guard-local, as macOS's tar adding
# ._guard-local would): the step fails, naming the archive and listing what it holds.
crate=$scratch/more
mkdir -p "$crate/target/aarch64-apple-darwin/release/guard-local"
printf 'extra\n' >"$crate/target/aarch64-apple-darwin/release/guard-local/extra"
run_archive "$crate" aarch64-apple-darwin
assert_equal "an archive holding more than guard-local: exit 1" 1 "$code"
assert_line "an archive holding more than guard-local: names it" \
  "::error::guard-local-aarch64-apple-darwin.tar.gz holds more or other than guard-local" "$out"
assert_line "an archive holding more than guard-local: lists what it holds" "guard-local/extra" "$out"

# Nothing built for the target: fails naming the missing binary, with no archive left behind.
crate=$scratch/unbuilt
mkdir -p "$crate"
run_archive "$crate" x86_64-apple-darwin
assert_equal "no binary for the target: exit 1" 1 "$code"
assert_line "no binary for the target: names it" "::error::no target/x86_64-apple-darwin/release/guard-local" "$out"
[[ ! -e "$crate/guard-local-x86_64-apple-darwin.tar.gz" ]] || fail "no binary for the target: an archive was written"
pass "no binary for the target: no archive written"

# No target: the usage line.
run_archive "$scratch/built"
assert_equal "no target: exit 1" 1 "$code"
assert_line "no target: prints the usage" "usage: archive.sh <target>" "$out"

echo "guard-local-archive: all passed"
