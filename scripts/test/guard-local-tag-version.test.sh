#!/usr/bin/env bash
# Guard Local's release workflow's first step (guard-local/scripts/tag-version.sh): a guard-local-v* tag's version
# must be the crate's Cargo.toml version, or the run fails before any build, naming both; the CHANGELOG.md beside
# the Cargo.toml must have a dated heading for a tag's version, and any heading for Cargo.toml's version with no tag
# (#830). Stops at the first failed assertion, exiting 1.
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
# With $lc_all set, the check runs in that locale; otherwise in none.
lc_all=""
run_check() {
  : >"$scratch/output"
  set +e
  out=$(env -i PATH=/usr/bin:/bin ${lc_all:+LC_ALL="$lc_all"} GITHUB_OUTPUT="$scratch/output" bash "$check" "$@" 2>&1)
  code=$?
  set -e
  outputs=$(cat "$scratch/output")
}

# changelog <heading>...: a CHANGELOG.md beside the Cargo.toml, with those headings and a line under each.
changelog() {
  {
    echo "# Guard Local's changelog"
    local heading
    for heading in "$@"; do printf '\n%s\n\n- something changed\n' "$heading"; done
  } >"$scratch/CHANGELOG.md"
}

toml=$scratch/Cargo.toml
cargo_toml 'version = "1.2.3"'
changelog '## 1.2.3 (2026-01-02)' '## 0.1.0-rc.1 (2026-01-01)'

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

# --- The changelog beside the Cargo.toml (#830): a release has a dated entry; a PR's version has at least a heading ---

cargo_toml 'version = "1.2.3"'

# With a tag, a dated heading for its version passes, as before. A heading for another version, or one whose version
# only starts the same, isn't it.
changelog '## 1.2.30 (2026-01-03)' '## 1.2.3 (2026-01-02)' '## 1.2.2 (2026-01-01)'
run_check "$toml" guard-local-v1.2.3
assert_equal "a tag whose heading is dated: exit 0" 0 "$code"
assert_equal "a tag whose heading is dated: outputs the version" "version=1.2.3" "$outputs"

changelog '## 1.2.30 (2026-01-03)' '## 1.2.2 (2026-01-01)'
run_check "$toml" guard-local-v1.2.3
assert_equal "a tag with no changelog heading: exit 1" 1 "$code"
assert_line "a tag with no changelog heading: names CHANGELOG.md" "CHANGELOG.md" "$(grep '::error::' <<<"$out")"
assert_line "a tag with no changelog heading: names the version" "## 1.2.3 (" "$(grep '::error::' <<<"$out")"
assert_equal "a tag with no changelog heading: outputs nothing" "" "$outputs"

changelog '## 1.2.3 (unreleased)' '## 1.2.2 (2026-01-01)'
run_check "$toml" guard-local-v1.2.3
assert_equal "a tag whose heading says unreleased: exit 1" 1 "$code"
assert_line "a tag whose heading says unreleased: names CHANGELOG.md and the version" \
  "CHANGELOG.md's heading for 1.2.3 still says (unreleased)" "$(grep '::error::' <<<"$out")"
assert_line "a tag whose heading says unreleased: says to date it when releasing" \
  "date it when releasing" "$(grep '::error::' <<<"$out")"
assert_equal "a tag whose heading says unreleased: outputs nothing" "" "$outputs"

changelog '## 1.2.3 (soon)'
run_check "$toml" guard-local-v1.2.3
assert_equal "a tag whose heading is neither dated nor unreleased: exit 1" 1 "$code"
assert_line "a tag whose heading is neither dated nor unreleased: shows the heading" \
  "## 1.2.3 (soon)" "$(grep '::error::' <<<"$out")"

# A date in the heading's shape that no calendar has is refused, naming it, with or without a tag; a 29 February in a
# leap year passes.
for date in 2026-13-45 2026-00-10 2026-04-31 2026-02-29 2100-02-29 2026-01-00; do
  changelog "## 1.2.3 ($date)"
  for tag in guard-local-v1.2.3 ""; do
    run_check "$toml" "$tag"
    assert_equal "a heading dated $date (tag '$tag'): exit 1" 1 "$code"
    assert_line "a heading dated $date (tag '$tag'): says it isn't a real date" \
      "$date, which isn't a real date" "$(grep '::error::' <<<"$out")"
    assert_equal "a heading dated $date (tag '$tag'): outputs nothing" "" "$outputs"
  done
done
for date in 2028-02-29 2000-02-29 2026-12-31; do
  changelog "## 1.2.3 ($date)"
  run_check "$toml" guard-local-v1.2.3
  assert_equal "a heading dated $date: exit 0" 0 "$code"
done

# With no tag (a PR, or a run by hand), Cargo.toml's version needs a heading, and (unreleased) is enough.
changelog '## 1.2.2 (2026-01-01)'
run_check "$toml"
assert_equal "no tag and no heading for Cargo.toml's version: exit 1" 1 "$code"
assert_line "no tag and no heading for Cargo.toml's version: names CHANGELOG.md" \
  "CHANGELOG.md" "$(grep '::error::' <<<"$out")"
assert_line "no tag and no heading for Cargo.toml's version: names the version" \
  "## 1.2.3 (" "$(grep '::error::' <<<"$out")"

changelog '## 1.2.3 (unreleased)' '## 1.2.2 (2026-01-01)'
run_check "$toml"
assert_equal "no tag and an unreleased heading: exit 0" 0 "$code"
assert_equal "no tag and an unreleased heading: outputs the version" "version=1.2.3" "$outputs"

rm "$scratch/CHANGELOG.md"
for tag in guard-local-v1.2.3 ""; do
  run_check "$toml" "$tag"
  assert_equal "no CHANGELOG.md beside the Cargo.toml (tag '$tag'): exit 1" 1 "$code"
  assert_line "no CHANGELOG.md beside the Cargo.toml (tag '$tag'): names the path it looked for" \
    "$scratch/CHANGELOG.md" "$(grep '::error::' <<<"$out")"
done

# --- A CHANGELOG.md with CRLF line endings passes and fails as the same one with LF does (#1099) ---

# changelog_crlf <heading>...: changelog's file, every line ending in CRLF.
changelog_crlf() {
  changelog "$@"
  awk '{ printf "%s\r\n", $0 }' "$scratch/CHANGELOG.md" >"$scratch/CHANGELOG.crlf"
  mv "$scratch/CHANGELOG.crlf" "$scratch/CHANGELOG.md"
  grep -q $'\r$' "$scratch/CHANGELOG.md" || fail "changelog_crlf wrote no carriage returns"
}

cargo_toml 'version = "0.3.0"'

changelog_crlf '## 0.3.0 (2026-12-05)' '## 0.2.0 (2026-11-01)'
run_check "$toml" guard-local-v0.3.0
assert_equal "a CRLF changelog with a dated heading and a tag: exit 0" 0 "$code"
assert_equal "a CRLF changelog with a dated heading and a tag: outputs the version" "version=0.3.0" "$outputs"

changelog_crlf '## 0.3.0 (unreleased)' '## 0.2.0 (2026-11-01)'
run_check "$toml"
assert_equal "a CRLF changelog with an unreleased heading and no tag: exit 0" 0 "$code"
assert_equal "a CRLF changelog with an unreleased heading and no tag: outputs the version" "version=0.3.0" "$outputs"
run_check "$toml" guard-local-v0.3.0
assert_equal "a CRLF changelog with an unreleased heading and a tag: exit 1" 1 "$code"
assert_line "a CRLF changelog with an unreleased heading and a tag: says it still says (unreleased)" \
  "CHANGELOG.md's heading for 0.3.0 still says (unreleased)" "$(grep '::error::' <<<"$out")"
assert_equal "a CRLF changelog with an unreleased heading and a tag: outputs nothing" "" "$outputs"

# A bare heading is refused for its form, as with LF, not as missing.
changelog '## 0.3.0'
run_check "$toml" guard-local-v0.3.0
lf_code=$code lf_out=$out
changelog_crlf '## 0.3.0'
run_check "$toml" guard-local-v0.3.0
assert_equal "a CRLF changelog with a bare heading: exit 1" 1 "$code"
assert_line "a CRLF changelog with a bare heading: refused for its form" \
  'is "## 0.3.0":' "$(grep '::error::' <<<"$out")"
assert_equal "a CRLF changelog with a bare heading: the LF refusal" "$lf_code $lf_out" "$code $out"

changelog_crlf '## 0.3.0 (2026-02-30)'
for tag in guard-local-v0.3.0 ""; do
  run_check "$toml" "$tag"
  assert_equal "a CRLF heading dated 2026-02-30 (tag '$tag'): exit 1" 1 "$code"
  assert_line "a CRLF heading dated 2026-02-30 (tag '$tag'): says it isn't a real date" \
    "2026-02-30, which isn't a real date" "$(grep '::error::' <<<"$out")"
  assert_equal "a CRLF heading dated 2026-02-30 (tag '$tag'): outputs nothing" "" "$outputs"
done

# --- Rarer encodings pass and fail as LF does (#1147): two CRs per line, CR-only lines, a byte order mark ---

# changelog_ending <line ending> <heading>...: changelog's file, every line ending in that ending instead.
changelog_ending() {
  local ending=$1
  shift
  changelog "$@"
  awk -v e="$ending" '{ printf "%s%s", $0, e }' "$scratch/CHANGELOG.md" >"$scratch/CHANGELOG.ending"
  mv "$scratch/CHANGELOG.ending" "$scratch/CHANGELOG.md"
}

for ending in $'\r\r\n' $'\r'; do
  name="a changelog ending lines in $(printf '%q' "$ending")"

  changelog_ending "$ending" '## 0.3.0 (2026-12-05)' '## 0.2.0 (2026-11-01)'
  run_check "$toml" guard-local-v0.3.0
  assert_equal "$name, a dated heading and a tag: exit 0" 0 "$code"
  assert_equal "$name, a dated heading and a tag: outputs the version" "version=0.3.0" "$outputs"

  changelog_ending "$ending" '## 0.3.0 (unreleased)' '## 0.2.0 (2026-11-01)'
  run_check "$toml"
  assert_equal "$name, an unreleased heading and no tag: exit 0" 0 "$code"
  run_check "$toml" guard-local-v0.3.0
  assert_equal "$name, an unreleased heading and a tag: exit 1" 1 "$code"
  assert_line "$name, an unreleased heading and a tag: says it still says (unreleased)" \
    "CHANGELOG.md's heading for 0.3.0 still says (unreleased)" "$(grep '::error::' <<<"$out")"

  changelog '## 0.3.0'
  run_check "$toml" guard-local-v0.3.0
  lf_code=$code lf_out=$out
  changelog_ending "$ending" '## 0.3.0'
  run_check "$toml" guard-local-v0.3.0
  assert_equal "$name, a bare heading: the LF refusal" "$lf_code $lf_out" "$code $out"

  changelog '## 0.2.0 (2026-11-01)'
  run_check "$toml"
  lf_code=$code lf_out=$out
  changelog_ending "$ending" '## 0.2.0 (2026-11-01)'
  run_check "$toml"
  assert_equal "$name, no heading for the version: the LF refusal" "$lf_code $lf_out" "$code $out"
done

# A UTF-8 byte order mark before a heading on line 1, with LF or CRLF endings, in the C locale and a UTF-8 one (where
# awk may count the mark as one character, not three bytes).
bom=$'\xef\xbb\xbf'
for ending in $'\n' $'\r\n'; do
  for lc_all in "" C.UTF-8; do
    name="a byte order mark before line 1's heading, lines ending in $(printf '%q' "$ending"), locale '${lc_all:-unset}'"

    printf '%s## 0.3.0 (2026-12-05)%s%s- something changed%s' "$bom" "$ending" "$ending" "$ending" >"$scratch/CHANGELOG.md"
    run_check "$toml" guard-local-v0.3.0
    assert_equal "$name, dated, and a tag: exit 0" 0 "$code"
    assert_equal "$name, dated, and a tag: outputs the version" "version=0.3.0" "$outputs"

    printf '%s## 0.3.0 (unreleased)%s' "$bom" "$ending" >"$scratch/CHANGELOG.md"
    run_check "$toml" guard-local-v0.3.0
    assert_equal "$name, unreleased, and a tag: exit 1" 1 "$code"
    assert_line "$name, unreleased, and a tag: says it still says (unreleased)" \
      "CHANGELOG.md's heading for 0.3.0 still says (unreleased)" "$(grep '::error::' <<<"$out")"
  done
done
lc_all=""

# The crate's own Cargo.toml, as the workflow calls it: its version reads back.
run_check "$root/guard-local/Cargo.toml"
assert_equal "the crate's Cargo.toml: exit 0" 0 "$code"
version=${outputs#version=}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "the crate's Cargo.toml: no version read, got: $outputs"
pass "the crate's Cargo.toml: reads version $version"

echo "guard-local-tag-version: all passed"
