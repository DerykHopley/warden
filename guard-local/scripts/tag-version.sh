#!/usr/bin/env bash
# The Guard Local release's first step: a guard-local-v<version> tag must carry the crate's Cargo.toml version, or
# the run fails here, before any build, naming both, and the CHANGELOG.md beside the Cargo.toml must date that
# version's heading. With no tag (a run by hand, or on a PR) the version needs only a heading, "(unreleased)" or dated.
# On a pass it writes `version=<Cargo.toml's version>` to GITHUB_OUTPUT, for the build jobs' `--version` check.
#   guard-local/scripts/tag-version.sh <Cargo.toml> [<tag>]
# Tested by scripts/test/guard-local-tag-version.test.sh.
set -euo pipefail

cargo_toml=${1:?usage: tag-version.sh <Cargo.toml> [<tag>]}
tag=${2:-}
prefix=guard-local-v

error() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

[[ -f "$cargo_toml" ]] || error "there's no Cargo.toml at $cargo_toml."

# The version line of the [package] table only: a dependency's table has a version of its own.
version=$(awk '
  /^[[:space:]]*\[/ { in_package = ($0 ~ /^[[:space:]]*\[package\][[:space:]]*(#.*)?$/); next }
  in_package && /^[[:space:]]*version[[:space:]]*=/ {
    if (match($0, /"[^"]*"/)) { print substr($0, RSTART + 1, RLENGTH - 2); exit }
  }
' "$cargo_toml")
[[ -n "$version" ]] || error "$cargo_toml has no version in its [package] table."

if [[ -n "$tag" ]]; then
  [[ "$tag" == "$prefix"* ]] || error "the tag $tag doesn't start with $prefix, so it carries no Guard Local version."
  tag_version=${tag#"$prefix"}
  [[ "$tag_version" == "$version" ]] ||
    error "the tag $tag is for version $tag_version, but $cargo_toml says $version. Tag guard-local-v$version, or change the version in Cargo.toml first."
fi

# The changelog beside the Cargo.toml (#830): one "## <version> (<YYYY-MM-DD>)" heading per release, and
# "## <version> (unreleased)" for what's landed since the last one. A tag needs its version's heading dated, so a tag
# pushed before the release is ready (the heading still unreleased) publishes nothing; a PR needs a heading at all.
changelog="$(dirname "$cargo_toml")/CHANGELOG.md"
[[ -f "$changelog" ]] ||
  error "there's no CHANGELOG.md beside $cargo_toml (looked for $changelog): each release has a changelog entry."
# Every carriage return becomes a line break, so a changelog with CRLF (#1099), CR-only or CR CR LF line endings
# (#1147) passes and fails as with LF: only blank lines are added. A UTF-8 byte order mark before line 1 is dropped
# (#1147), counted by awk's own length, which is one character in a UTF-8 locale and three bytes in C. awk reads to
# the end rather than exiting at the heading, so tr never meets a closed pipe.
bom=$'\xef\xbb\xbf'
heading=$(tr '\r' '\n' <"$changelog" | awk -v v="$version" -v bom="$bom" '
  NR == 1 && index($0, bom) == 1 { $0 = substr($0, length(bom) + 1) }
  !found && (index($0, "## " v " ") == 1 || $0 == "## " v) { print; found = 1 }
')
[[ -n "$heading" ]] ||
  error "CHANGELOG.md ($changelog) has no heading for $version: add \"## $version (unreleased)\" with what changed, and date it when releasing."
date=${heading#"## $version"}
if [[ "$date" == " (unreleased)" ]]; then
  [[ -z "$tag" ]] ||
    error "CHANGELOG.md's heading for $version still says (unreleased) ($changelog): date it when releasing, as \"## $version (YYYY-MM-DD)\", then tag again."
elif ! [[ "$date" =~ ^\ \(([0-9]{4})-([0-9]{2})-([0-9]{2})\)$ ]]; then
  error "CHANGELOG.md's heading for $version ($changelog) is \"$heading\": write \"## $version (YYYY-MM-DD)\", or \"## $version (unreleased)\" until it's released."
else
  # A real date, checked in bash alone (no GNU date, so it runs the same with macOS's bash 3.2 by hand). 10# reads
  # 08 and 09 as decimal.
  year=$((10#${BASH_REMATCH[1]}))
  month=$((10#${BASH_REMATCH[2]}))
  day=$((10#${BASH_REMATCH[3]}))
  days_in_month=31
  case $month in
    4 | 6 | 9 | 11) days_in_month=30 ;;
    2)
      days_in_month=28
      if ((year % 4 == 0 && (year % 100 != 0 || year % 400 == 0))); then days_in_month=29; fi
      ;;
  esac
  if ((month < 1 || month > 12 || day < 1 || day > days_in_month)); then
    error "CHANGELOG.md's heading for $version ($changelog) dates it ${date:2:10}, which isn't a real date: write the day it's released, as \"## $version (YYYY-MM-DD)\"."
  fi
fi

if [[ -n "$tag" ]]; then
  echo "the tag $tag matches Cargo.toml's version $version, and CHANGELOG.md has its dated heading"
else
  echo "no tag to check; Cargo.toml's version is $version, and CHANGELOG.md has its heading"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "version=$version" >>"$GITHUB_OUTPUT"
fi
