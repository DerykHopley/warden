#!/usr/bin/env bash
# Guard Local's release workflow's first step (guard-local/scripts/tag-version.sh): a guard-local-v* tag's version
# must be the crate's Cargo.toml version, or the run fails before any build, naming both. Stops at the first failed
# assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-tag-version.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
check="$root/guard-local/scripts/tag-version.sh"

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

# cargo_toml <version line or nothing>: a Cargo.toml whose [package] comes after a dependency with a version of its
# own, so only the package's version counts.
cargo_toml() {
  cat >"$scratch/Cargo.toml" <<EOF
[dependencies.clap]
version = "9.9.9"

[package]
name = "guard-local"
$1
edition = "2024"

[dependencies]
serde = { version = "1" }
EOF
}

# run_check <Cargo.toml> [<tag>]: output in $out, exit code in $code, what it wrote to GITHUB_OUTPUT in $outputs.
run_check() {
  : >"$scratch/output"
  set +e
  out=$(env -i PATH=/usr/bin:/bin GITHUB_OUTPUT="$scratch/output" bash "$check" "$@" 2>&1)
  code=$?
  set -e
  outputs=$(cat "$scratch/output")
}

toml=$scratch/Cargo.toml
cargo_toml 'version = "1.2.3"'

run_check "$toml" guard-local-v1.2.3
assert_equal "a matching tag: exit 0" 0 "$code"
assert_equal "a matching tag: outputs the version" "version=1.2.3" "$outputs"

run_check "$toml" guard-local-v1.2.4
assert_equal "a tag for another version: exit 1" 1 "$code"
assert_line "a tag for another version: an error" "::error::" "$out"
assert_line "a tag for another version: names the tag's version" "1.2.4" "$(grep '::error::' <<<"$out")"
assert_line "a tag for another version: names Cargo.toml's version" "1.2.3" "$(grep '::error::' <<<"$out")"
assert_equal "a tag for another version: outputs nothing" "" "$outputs"

run_check "$toml" guard-local-v1.2.3-rc.1
assert_equal "a pre-release tag of a released version: exit 1" 1 "$code"

run_check "$toml" v1.2.3
assert_equal "a tag without the guard-local-v prefix: exit 1" 1 "$code"
assert_line "a tag without the guard-local-v prefix: names the tag" "v1.2.3" "$(grep '::error::' <<<"$out")"

# By hand or on a PR there's no tag: nothing to check, and the builds still learn the version.
run_check "$toml" ""
assert_equal "no tag: exit 0" 0 "$code"
assert_equal "no tag: outputs the version" "version=1.2.3" "$outputs"
run_check "$toml"
assert_equal "no tag argument: exit 0" 0 "$code"
assert_equal "no tag argument: outputs the version" "version=1.2.3" "$outputs"

cargo_toml 'version = "0.1.0-rc.1"'
run_check "$toml" guard-local-v0.1.0-rc.1
assert_equal "a pre-release version and its tag: exit 0" 0 "$code"
assert_equal "a pre-release version and its tag: outputs it" "version=0.1.0-rc.1" "$outputs"

cargo_toml ''
run_check "$toml" guard-local-v1.2.3
assert_equal "a [package] without a version: exit 1" 1 "$code"
assert_line "a [package] without a version: names the file" "$toml" "$(grep '::error::' <<<"$out")"

run_check "$scratch/missing.toml" guard-local-v1.2.3
assert_equal "a Cargo.toml that isn't there: exit 1" 1 "$code"
assert_line "a Cargo.toml that isn't there: names it" "$scratch/missing.toml" "$out"

# The crate's own Cargo.toml, as the workflow calls it: its version reads back.
run_check "$root/guard-local/Cargo.toml"
assert_equal "the crate's Cargo.toml: exit 0" 0 "$code"
version=${outputs#version=}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "the crate's Cargo.toml: no version read, got: $outputs"
pass "the crate's Cargo.toml: reads version $version"

echo "guard-local-tag-version: all passed"
