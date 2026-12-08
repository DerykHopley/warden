#!/usr/bin/env bash
# The Guard Local release's archive of each build: target/<target>/release/guard-local becomes
# guard-local-<target>.tar.gz in the crate's directory, holding one file, guard-local. Anything else in it fails,
# listing what it holds. Run from guard-local/, after `cargo build --release --target <target>`.
#   guard-local/scripts/archive.sh <target>
# On macOS, set COPYFILE_DISABLE=1, or its tar adds ._guard-local beside it for any extended attributes.
# Tested by scripts/test/guard-local-archive.test.sh.
set -euo pipefail

target=${1:?usage: archive.sh <target>}
bin=target/$target/release/guard-local
archive=guard-local-$target.tar.gz

error() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

[[ -e $bin ]] || error "no $bin: build $target first"
tar -czf "$archive" -C "target/$target/release" guard-local
held=$(tar -tzf "$archive")
[[ $held == guard-local ]] || error "$archive holds more or other than guard-local:"$'\n'"$held"
ls -l "$archive"
