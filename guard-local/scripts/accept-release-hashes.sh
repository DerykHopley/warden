#!/usr/bin/env bash
# Accepts a published Guard Local release: its BINARY_SHA256SUMS (the SHA-256 of the guard-local binary for each of
# the four targets) joins the "guard-local" list of ACCEPTED_RELEASE_HASHES, so a laptop running that release stops
# opening a hash mismatch once the change lands. The hashes already there stay, as a laptop that hasn't upgraded still
# runs an older release. A second run on the same tag changes nothing. Everything else in the file stays as it is.
# Run from the repo root, after the release is published, then land the change through a PR:
#   guard-local/scripts/accept-release-hashes.sh guard-local-v<x.y.z>
# It reads the release with `gh release download`, from gh's default repo, or GH_REPO=<owner>/<name>. It refuses,
# changing nothing, a tag or a file it can't trust.
# Tested by scripts/test/guard-local-accept-release-hashes.test.sh.
set -euo pipefail
# The checks on hashes and tags hold ASCII only, whatever the caller's locale (#744).
export LC_ALL=C

hashes_ts=server/src/modules/guard/release-hashes.ts
# The four targets guard-local-release.yml builds, sorted by name.
targets=(aarch64-apple-darwin aarch64-unknown-linux-musl x86_64-apple-darwin x86_64-unknown-linux-musl)

refuse() {
  printf 'accept-release-hashes.sh: %s\n' "$1" >&2
  exit 1
}

tag=${1:-}
[[ -n $tag ]] || refuse "usage: accept-release-hashes.sh <tag>, from the repo root (for example guard-local-v0.2.0)"
[[ $tag =~ ^guard-local-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "$tag isn't a guard-local-v<x.y.z> tag"
command -v gh >/dev/null || refuse "needs the GitHub CLI, gh: install it, then sign in with gh auth login"
[[ -f $hashes_ts ]] || refuse "no $hashes_ts: run it from the repo root"

# The list as it is: one "<tag> <target> <hash>" record per entry. The script writes the list as
#     // <tag> <target>
#     "<hash>",
# and reads only that shape back.
mapfile -t file <"$hashes_ts"
start=-1
for i in "${!file[@]}"; do
  if [[ ${file[i]} == '  "guard-local": ['* ]]; then
    ((start < 0)) || refuse "can't read the \"guard-local\" list in $hashes_ts: it's there twice"
    start=$i
  fi
done
((start >= 0)) || refuse "can't find the \"guard-local\" list in $hashes_ts"
unreadable="can't read the \"guard-local\" list in $hashes_ts: line $((start + 1)) on isn't the script's own shape"
existing=()
if [[ ${file[start]} == '  "guard-local": [],' ]]; then
  end=$start
elif [[ ${file[start]} == '  "guard-local": [' ]]; then
  i=$((start + 1))
  while [[ ${file[i]-} != '  ],' ]]; do
    [[ ${file[i]-} =~ ^\ {4}//\ (guard-local-v[0-9]+\.[0-9]+\.[0-9]+)\ ([a-z0-9_-]+)$ ]] || refuse "$unreadable"
    record="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"
    [[ ${file[i + 1]-} =~ ^\ {4}\"([0-9a-f]{64})\",$ ]] || refuse "$unreadable"
    existing+=("$record ${BASH_REMATCH[1]}")
    i=$((i + 2))
  done
  end=$i
else
  refuse "$unreadable"
fi

# The release's hashes, every line checked before anything is written.
err=$(mktemp)
trap 'rm -f "$err"' EXIT
sums=$(gh release download "$tag" --pattern BINARY_SHA256SUMS --output - 2>"$err") ||
  refuse "couldn't read BINARY_SHA256SUMS from the release $tag (gh: $(<"$err"))"
[[ -n $sums ]] || refuse "the BINARY_SHA256SUMS of $tag is empty, so it isn't exactly the four targets"
new=()
seen=" "
while IFS= read -r line; do
  [[ $line =~ ^([0-9a-f]{64})\ \ guard-local-([a-z0-9_-]+)$ ]] ||
    refuse "a line of $tag's BINARY_SHA256SUMS isn't <64 lower-case hex digits>  guard-local-<target>: $line"
  hash=${BASH_REMATCH[1]}
  target=${BASH_REMATCH[2]}
  [[ " ${targets[*]} " == *" $target "* ]] ||
    refuse "$tag's BINARY_SHA256SUMS isn't exactly the four targets: $target isn't one (${targets[*]})"
  [[ $seen != *" $target "* ]] || refuse "$tag's BINARY_SHA256SUMS isn't exactly the four targets: $target twice"
  seen+="$target "
  new+=("$tag $target $hash")
done <<<"$sums"
for target in "${targets[@]}"; do
  [[ $seen == *" $target "* ]] || refuse "$tag's BINARY_SHA256SUMS isn't exactly the four targets: missing $target"
done

# What's added: a hash the list doesn't hold yet.
held=" ${existing[*]##* } "
added=()
for record in "${new[@]}"; do
  [[ $held == *" ${record##* } "* ]] || added+=("$record")
done
if ((${#added[@]} == 0)); then
  echo "nothing to add: the \"guard-local\" list already holds $tag's four hashes"
  exit 0
fi

# The list sorted by release (0.10.0 after 0.2.0), then target, one entry per hash. The file is already read, so it's
# rewritten in place, keeping its mode.
mapfile -t merged < <(printf '%s\n' "${existing[@]}" "${added[@]}" | sort -V -k1,1 -k2,2)
{
  for ((i = 0; i < start; i++)); do printf '%s\n' "${file[i]}"; done
  printf '%s\n' '  "guard-local": ['
  for record in "${merged[@]}"; do
    printf '    // %s\n    "%s",\n' "${record% *}" "${record##* }"
  done
  printf '%s\n' '  ],'
  for ((i = end + 1; i < ${#file[@]}; i++)); do printf '%s\n' "${file[i]}"; done
} >"$hashes_ts"

for record in "${added[@]}"; do
  echo "added ${record% *}: ${record##* }"
done
echo "Land the change to $hashes_ts through a PR: until it's on the live app, a laptop running $tag opens a hash mismatch."
