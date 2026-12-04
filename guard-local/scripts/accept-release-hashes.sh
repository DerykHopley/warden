#!/usr/bin/env bash
# Accepts a published Guard Local release: its BINARY_SHA256SUMS (the SHA-256 of the guard-local binary for each of
# the four targets) joins the "guard-local" list of ACCEPTED_RELEASE_HASHES, so a laptop running that release stops
# opening a hash mismatch once the change lands. The hashes already there stay, as a laptop that hasn't upgraded still
# runs an older release. A second run on the same tag changes nothing; a run whose hash for a tag and target differs
# from the one the list holds is refused, as rebuilt binaries take a new patch version, and a list already holding two
# hashes under one tag and target is refused before anything is downloaded, to be fixed by hand. Everything else in
# the file stays as it is.
# Run from the repo root, after the release is published, then land the change through a PR:
#   guard-local/scripts/accept-release-hashes.sh guard-local-v<x.y.z>
# It reads the release with `gh release download`, from gh's default repo, or GH_REPO=<owner>/<name>, and prints
# which repo that was. It refuses, changing nothing, a tag or a file it can't trust.
# Tested by scripts/test/guard-local-accept-release-hashes.test.sh.
set -euo pipefail
# The checks on hashes and tags hold ASCII only, whatever the caller's locale (#744).
export LC_ALL=C
# The four targets guard-local-release.yml builds (release_targets), and the check that a set is exactly them.
# shellcheck source-path=SCRIPTDIR source=release-targets.sh
source "${BASH_SOURCE[0]%/*}/release-targets.sh"

hashes_ts=server/src/modules/guard/release-hashes.ts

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

# Two hashes under one <tag> <target> label, for any tag, is a problem in the file itself (a hand edit, or a run from
# before #832), never a rebuild: refused before gh is asked for anything, naming each such label and its hashes (#835).
duplicates=0
declare -A named=()
for record in "${existing[@]}"; do
  label=${record% *}
  [[ -z ${named[$label]-} ]] || continue
  named[$label]=1
  entries=0
  hashes=() # the label's distinct hashes, in the list's order
  for old in "${existing[@]}"; do
    [[ ${old% *} == "$label" ]] || continue
    entries=$((entries + 1))
    [[ " ${hashes[*]} " == *" ${old##* } "* ]] || hashes+=("${old##* }")
  done
  ((entries > 1)) || continue
  duplicates=$((duplicates + 1))
  if ((${#hashes[@]} == 1)); then
    times="$entries times"
    ((entries > 2)) || times=twice
    printf 'accept-release-hashes.sh: %s lists %s %s with the same hash, %s; delete one entry\n' \
      "$hashes_ts" "$label" "$times" "${hashes[0]}" >&2
    continue
  fi
  times="${#hashes[@]} times"
  ((${#hashes[@]} > 2)) || times=twice
  joined=$(printf ' and as %s' "${hashes[@]}")
  printf 'accept-release-hashes.sh: %s holds %s %s, as %s\n' "$hashes_ts" "$label" "$times" "${joined# and as }" >&2
done
((duplicates == 0)) ||
  refuse "refused, changing nothing and downloading nothing: a label names one build, so it holds one hash. Fix the list in $hashes_ts by hand, keeping the hash the release's BINARY_SHA256SUMS gives, then run this again."

# The release's hashes, every line checked before anything is written.
err=$(mktemp)
trap 'rm -f "$err"' EXIT
# The repo is resolved once, and named in the download, so the repo printed is the one read.
repo=${GH_REPO:-}
if [[ -z $repo ]]; then
  repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>"$err") ||
    refuse "couldn't tell which repo to read the release from: set GH_REPO=<owner>/<name> (gh: $(<"$err"))"
fi
sums=$(gh release download "$tag" --repo "$repo" --pattern BINARY_SHA256SUMS --output - 2>"$err") ||
  refuse "couldn't read BINARY_SHA256SUMS from the release $tag in $repo (gh: $(<"$err"))"
echo "read $tag's BINARY_SHA256SUMS from $repo"
[[ -n $sums ]] || refuse "the BINARY_SHA256SUMS of $tag is empty, so it isn't exactly the four targets"
new=()
found=()
while IFS= read -r line; do
  [[ $line =~ ^([0-9a-f]{64})\ \ guard-local-([a-z0-9_-]+)$ ]] ||
    refuse "a line of $tag's BINARY_SHA256SUMS isn't <64 lower-case hex digits>  guard-local-<target>: $line"
  found+=("${BASH_REMATCH[2]}")
  new+=("$tag ${BASH_REMATCH[2]} ${BASH_REMATCH[1]}")
done <<<"$sums"
problem=$(targets_problem "${release_targets[@]}" -- "${found[@]}") ||
  refuse "$tag's BINARY_SHA256SUMS isn't exactly the four targets: $problem"

# A tag and target the list already holds under another hash means the release's binaries were rebuilt under the same
# tag: refused, as the list would hold two hashes under one label and a laptop's hash would no longer name one build
# (#832). Each such target is named, with both hashes, before anything is written.
rebuilt=0
for record in "${new[@]}"; do
  for old in "${existing[@]}"; do
    if [[ ${old% *} == "${record% *}" && ${old##* } != "${record##* }" ]]; then
      rebuilt=$((rebuilt + 1))
      printf 'accept-release-hashes.sh: %s is in the list as %s, but the release gives %s\n' \
        "${record% *}" "${old##* }" "${record##* }" >&2
    fi
  done
done
((rebuilt == 0)) ||
  refuse "refused, changing nothing: a rebuilt binary takes a new patch version, not the same tag (README, \"Releasing Guard Local\")"

# What's added: a hash the list doesn't hold yet. A hash it holds under another tag or target isn't added again (the
# list holds each hash once), and the output says where it's held.
added=()
elsewhere=0
for record in "${new[@]}"; do
  hash=${record##* }
  held_as=()
  for old in "${existing[@]}"; do
    [[ ${old##* } != "$hash" ]] || held_as+=("${old% *}")
  done
  if ((${#held_as[@]} == 0)); then
    added+=("$record")
  elif ((${#held_as[@]} > 1)) || [[ ${held_as[0]} != "${record% *}" ]]; then
    elsewhere=$((elsewhere + 1))
    joined=$(printf ' and %s' "${held_as[@]}")
    echo "skipped ${record% *}: its hash is already in the list, as ${joined# and }"
  fi
done
if ((${#added[@]} == 0)); then
  if ((elsewhere == 0)); then
    echo "nothing to add: the \"guard-local\" list already holds $tag's four hashes"
  else
    echo "nothing to add: each of $tag's hashes is already in the \"guard-local\" list," \
      "$elsewhere of them under another tag or target (above)"
  fi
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
