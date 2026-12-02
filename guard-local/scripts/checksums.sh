#!/usr/bin/env bash
# The Guard Local release's checksums, run in the folder the build jobs' archives download to. It writes two files in
# sha256sum's format, <64 hex><two spaces><name>, one line per target, sorted by name:
#   SHA256SUMS         over the archives, guard-local-<target>.tar.gz (what the install script checks a download by);
#   BINARY_SHA256SUMS  over the guard-local binary inside each archive, named guard-local-<target> (the hashes Warden
#                      accepts from a Device's report, copied in by accept-release-hashes.sh).
# It fails, naming it, on a file that isn't a build's archive, an archive without guard-local, or a set of targets
# that isn't exactly the ones named.
#   guard-local/scripts/checksums.sh <target>...
# Tested by scripts/test/guard-local-checksums.test.sh.
set -euo pipefail
export LC_ALL=C

(($# > 0)) || {
  echo "usage: checksums.sh <target>..." >&2
  exit 1
}
expected=("$@")

error() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

mapfile -t found < <(find . -mindepth 1 -maxdepth 1 -printf '%P\n' | sort)
((${#found[@]} > 0)) || error "no build's archive downloaded"
for name in "${found[@]}"; do
  [[ $name == guard-local-*.tar.gz ]] ||
    error "the release would hold $name, which isn't a build's archive:"$'\n'"$(printf '%s\n' "${found[@]}")"
done

# Every archive's binary hashed, and its targets checked, before either file is written.
binary_sums=""
built=()
for archive in "${found[@]}"; do
  target=${archive#guard-local-}
  target=${target%.tar.gz}
  built+=("$target")
  [[ $(tar -tzf "$archive") == guard-local ]] || error "$archive holds no guard-local, or more than it"
  hash=$(tar -xzOf "$archive" guard-local | sha256sum)
  binary_sums+="${hash%% *}  guard-local-$target"$'\n'
done
for target in "${expected[@]}"; do
  [[ " ${built[*]} " == *" $target "* ]] || error "BINARY_SHA256SUMS would be missing $target: no $target archive"
done
for target in "${built[@]}"; do
  [[ " ${expected[*]} " == *" $target "* ]] ||
    error "BINARY_SHA256SUMS would hold $target, which isn't one of the targets: ${expected[*]}"
done

sha256sum "${found[@]}" >SHA256SUMS
cat SHA256SUMS
sha256sum -c SHA256SUMS

printf '%s' "$binary_sums" | sort -k2 >BINARY_SHA256SUMS
cat BINARY_SHA256SUMS
