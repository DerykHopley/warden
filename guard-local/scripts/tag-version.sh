#!/usr/bin/env bash
# The Guard Local release's first step: a guard-local-v<version> tag must carry the crate's Cargo.toml version, or
# the run fails here, before any build, naming both. With no tag (a run by hand, or on a PR) there's nothing to check.
# Either way it writes `version=<Cargo.toml's version>` to GITHUB_OUTPUT, for the build jobs' `--version` check.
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
  echo "the tag $tag matches Cargo.toml's version $version"
else
  echo "no tag to check; Cargo.toml's version is $version"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "version=$version" >>"$GITHUB_OUTPUT"
fi
