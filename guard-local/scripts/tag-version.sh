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
heading=$(awk -v v="$version" 'index($0, "## " v " ") == 1 || $0 == "## " v { print; exit }' "$changelog")
[[ -n "$heading" ]] ||
  error "CHANGELOG.md ($changelog) has no heading for $version: add \"## $version (unreleased)\" with what changed, and date it when releasing."
date=${heading#"## $version"}
if [[ "$date" == " (unreleased)" ]]; then
  [[ -z "$tag" ]] ||
    error "CHANGELOG.md's heading for $version still says (unreleased) ($changelog): date it when releasing, as \"## $version (YYYY-MM-DD)\", then tag again."
elif ! [[ "$date" =~ ^\ \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$ ]]; then
  error "CHANGELOG.md's heading for $version ($changelog) is \"$heading\": write \"## $version (YYYY-MM-DD)\", or \"## $version (unreleased)\" until it's released."
fi

if [[ -n "$tag" ]]; then
  echo "the tag $tag matches Cargo.toml's version $version, and CHANGELOG.md has its dated heading"
else
  echo "no tag to check; Cargo.toml's version is $version, and CHANGELOG.md has its heading"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "version=$version" >>"$GITHUB_OUTPUT"
fi
