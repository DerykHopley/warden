#!/usr/bin/env bash
# Guard Local's release checksums (guard-local/scripts/checksums.sh): in the folder of downloaded archives, it writes
# SHA256SUMS over the archives and BINARY_SHA256SUMS over the guard-local binary inside each, and fails naming a target
# that's missing or extra, or a file that isn't a build's archive. Runs against fixture archives, so it runs on any
# machine. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-checksums.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
checksums_sh="$root/guard-local/scripts/checksums.sh"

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

# The four targets the release workflow builds, in the order its checksums step names them.
targets=(x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin x86_64-apple-darwin)

# release_dir <name> <target>...: a folder holding guard-local-<target>.tar.gz for each, as archive.sh packs one
# (a single file, guard-local, whose content names the target). Its path in $dir.
release_dir() {
  dir=$scratch/$1
  mkdir -p "$dir"
  local target
  for target in "${@:2}"; do
    mkdir -p "$scratch/bin/$target"
    printf 'the guard-local binary for %s\n' "$target" >"$scratch/bin/$target/guard-local"
    tar -czf "$dir/guard-local-$target.tar.gz" -C "$scratch/bin/$target" guard-local
  done
}

# run_checksums <dir> [target]...: runs the script in the folder, as the workflow does. Output in $out, exit code
# in $code.
run_checksums() {
  set +e
  out=$(cd "$1" && env -i PATH=/usr/bin:/bin bash "$checksums_sh" "${@:2}" 2>&1)
  code=$?
  set -e
}

# The four archives: both files written, each line in sha256sum's format, BINARY_SHA256SUMS hashing the binary
# inside each archive (re-hashed here from a fresh extraction), sorted by name.
release_dir all "${targets[@]}"
run_checksums "$dir" "${targets[@]}"
assert_equal "the four archives: exit 0" 0 "$code"
expected=$(
  for target in "${targets[@]}"; do
    printf '%s  guard-local-%s\n' "$(tar -xzOf "$dir/guard-local-$target.tar.gz" guard-local | sha256sum | cut -d' ' -f1)" "$target"
  done | LC_ALL=C sort -k2
)
assert_equal "the four archives: BINARY_SHA256SUMS is each extracted binary's SHA-256, sorted by name" \
  "$expected" "$(cat "$dir/BINARY_SHA256SUMS")"
assert_equal "the four archives: SHA256SUMS checks the archives" \
  "$(cd "$dir" && printf '%s\n' guard-local-*.tar.gz | LC_ALL=C sort | xargs sha256sum)" "$(cat "$dir/SHA256SUMS")"
files=(BINARY_SHA256SUMS SHA256SUMS)
for target in "${targets[@]}"; do files+=("guard-local-$target.tar.gz"); done
assert_equal "the four archives: the folder holds the archives, SHA256SUMS and BINARY_SHA256SUMS, nothing else" \
  "$(printf '%s\n' "${files[@]}" | LC_ALL=C sort)" "$(cd "$dir" && find . -mindepth 1 -printf '%P\n' | LC_ALL=C sort)"
assert_line "the four archives: prints BINARY_SHA256SUMS" "guard-local-x86_64-apple-darwin" "$out"

# A target's archive is missing: fails naming the target, and writes no BINARY_SHA256SUMS.
release_dir missing x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin
run_checksums "$dir" "${targets[@]}"
assert_equal "a missing target: exit 1" 1 "$code"
assert_line "a missing target: names it" "::error::BINARY_SHA256SUMS would be missing x86_64-apple-darwin" "$out"
[[ ! -e "$dir/BINARY_SHA256SUMS" ]] || fail "a missing target: BINARY_SHA256SUMS was written"
pass "a missing target: no BINARY_SHA256SUMS written"

# An archive for a target the workflow doesn't build: fails naming the extra target.
release_dir extra "${targets[@]}" riscv64gc-unknown-linux-musl
run_checksums "$dir" "${targets[@]}"
assert_equal "an extra target: exit 1" 1 "$code"
assert_line "an extra target: names it" "::error::BINARY_SHA256SUMS would hold riscv64gc-unknown-linux-musl" "$out"
[[ ! -e "$dir/BINARY_SHA256SUMS" ]] || fail "an extra target: BINARY_SHA256SUMS was written"
pass "an extra target: no BINARY_SHA256SUMS written"

# A file that isn't a build's archive: the file check still refuses it, listing what's there.
release_dir stray "${targets[@]}"
printf 'stray\n' >"$dir/notes.txt"
run_checksums "$dir" "${targets[@]}"
assert_equal "a file that isn't an archive: exit 1" 1 "$code"
assert_line "a file that isn't an archive: names it" \
  "::error::the release would hold notes.txt, which isn't a build's archive" "$out"
[[ ! -e "$dir/SHA256SUMS" ]] || fail "a file that isn't an archive: SHA256SUMS was written"
pass "a file that isn't an archive: nothing written"

# An archive that doesn't hold guard-local: fails, as there's no binary to hash.
release_dir hollow "${targets[@]}"
printf 'other\n' >"$scratch/other"
tar -czf "$dir/guard-local-x86_64-apple-darwin.tar.gz" -C "$scratch" other
run_checksums "$dir" "${targets[@]}"
assert_equal "an archive without guard-local: exit 1" 1 "$code"
assert_line "an archive without guard-local: names it" \
  "::error::guard-local-x86_64-apple-darwin.tar.gz holds no guard-local" "$out"
[[ ! -e "$dir/BINARY_SHA256SUMS" ]] || fail "an archive without guard-local: BINARY_SHA256SUMS was written"
pass "an archive without guard-local: no BINARY_SHA256SUMS written"

# Nothing downloaded.
mkdir -p "$scratch/empty"
run_checksums "$scratch/empty" "${targets[@]}"
assert_equal "nothing downloaded: exit 1" 1 "$code"
assert_line "nothing downloaded: says so" "::error::no build's archive downloaded" "$out"

# No targets named: the usage line.
run_checksums "$scratch/all"
assert_equal "no targets: exit 1" 1 "$code"
assert_line "no targets: prints the usage" "usage: checksums.sh <target>..." "$out"

echo "guard-local-checksums: all passed"
