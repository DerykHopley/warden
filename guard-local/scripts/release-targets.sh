# shellcheck shell=bash
# The targets a Guard Local release builds, named once for the scripts that check a release's files: the workflow's
# checksums step passes them to checksums.sh, and accept-release-hashes.sh checks a release's BINARY_SHA256SUMS against
# them. Sourced, never run. guard-local-release.yml's build jobs name the same four (see its checksums job).

# shellcheck disable=SC2034 # read by the scripts that source this
release_targets=(aarch64-apple-darwin aarch64-unknown-linux-musl x86_64-apple-darwin x86_64-unknown-linux-musl)

# targets_problem <expected>... -- <found>...: the found targets must be exactly the expected ones, each once. Prints
# the first way they aren't ("<target> isn't one of the targets: <expected>", "<target> twice", "missing <target>")
# and returns 1, or prints nothing and returns 0. Targets compare as whole strings, never as patterns.
targets_problem() {
  local expected=() found=() target
  while (($# > 0)) && [[ $1 != -- ]]; do
    expected+=("$1")
    shift
  done
  shift
  found=("$@")
  for target in "${found[@]}"; do
    if (($(count_of "$target" "${expected[@]}") == 0)); then
      printf "%s isn't one of the targets: %s\n" "$target" "${expected[*]}"
      return 1
    fi
    if (($(count_of "$target" "${found[@]}") > 1)); then
      printf '%s twice\n' "$target"
      return 1
    fi
  done
  for target in "${expected[@]}"; do
    if (($(count_of "$target" "${found[@]}") == 0)); then
      printf 'missing %s\n' "$target"
      return 1
    fi
  done
}

# count_of <value> <item>...: how many of the items are exactly the value.
count_of() {
  local value=$1 item n=0
  shift
  for item in "$@"; do
    if [[ $item == "$value" ]]; then n=$((n + 1)); fi
  done
  echo "$n"
}
