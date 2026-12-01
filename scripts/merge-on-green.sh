#!/usr/bin/env bash
# Merge a PR with a merge commit once every CI check on it has passed.
# GitHub's free plan has no branch protection on private repos, so `gh pr merge --auto`
# would not wait for CI; this script is the gate instead.
# Copied from the rig (~/development/rig) by project-kickoff; a kickoff upgrade compares it with the rig's.
#
# Usage: scripts/merge-on-green.sh <pr-number>
# Env:   MERGE_TIMEOUT  how long to wait for checks (default 20m, about twice the fast lane)
#        SIZE_TARGET    changed lines a PR aims to stay under, lockfiles left out (default 400).
#                       Over it the PR merges only when its body names both reviews the ticket loop
#                       gives a big PR, `Reviews: standards <sha>, code-review high <sha>`, or
#                       `Reviews: waived by owner`. A spec's PR into main (head `spec/...`) is exempt.
#                       A PR into any other base counts only the lines not already on origin/main, which it
#                       fetches into this checkout's FETCH_HEAD with the PR's head (`refs/pull/<n>/head`).
set -euo pipefail

pr=${1:?usage: scripts/merge-on-green.sh <pr-number>}
limit=${MERGE_TIMEOUT:-20m}

# Pin the commit being checked, so a push during the wait can't be merged unchecked.
head=$(gh pr view "$pr" --json headRefOid --jq .headRefOid)
echo "PR #$pr at ${head:0:7}: waiting for checks (limit $limit)"

# Size: count changed lines from GitHub's own per-file numbers (never a possibly stale
# local main), leaving out lockfiles. 400 is a target, not a wall: the ticket loop gives a
# bigger PR a deeper review before it gets here, and the size line goes in the report.
target=${SIZE_TARGET:-400}
lockfiles='(^|/)(uv\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|bun\.lockb|Gemfile\.lock|composer\.lock|go\.sum)$'
pr_files=$(gh pr view "$pr" --json files --jq '.files[] | "\(.additions + .deletions)\t\(.path)"' \
  | LOCKFILES="$lockfiles" awk -F'\t' '$2 !~ ENVIRON["LOCKFILES"]')
size=$(awk -F'\t' '{ n += $1 } END { print n + 0 }' <<<"$pr_files")
note="$size changed lines without lockfiles"
# A PR into a spec branch that merges main in carries main's own Fixes, each already gated in its own PR (#739), so
# count only the lines that aren't on origin/main: per file, the smaller of the PR's lines and the lines its head still
# differs from main by. A PR into main counts as above. When the head can't be compared, every line counts.
base_ref=$(gh pr view "$pr" --json baseRefName --jq .baseRefName)
compare_failed=
if [[ -n $base_ref && $base_ref != main ]]; then
  if ! err=$(git fetch --quiet origin main 2>&1); then
    compare_failed="git fetch origin main failed: $err"
  else
    main_sha=$(git rev-parse FETCH_HEAD)
    if ! err=$(git fetch --quiet origin "refs/pull/$pr/head" 2>&1); then
      compare_failed="git fetch origin refs/pull/$pr/head failed: $err"
    elif ! git cat-file -e "$head^{commit}" 2>/dev/null; then
      compare_failed="the PR's head ${head:0:7} isn't in this checkout after fetching refs/pull/$pr/head"
    elif ! from_main=$(git diff --numstat -z --no-renames "$main_sha" "$head" | tr '\0' '\n'); then
      compare_failed="git diff of the PR's head against origin/main failed"
    fi
  fi
  if [[ -n $compare_failed ]]; then
    echo "PR #$pr: could not compare its head with origin/main; counting every line" >&2
    sed 's/^/  /' <<<"$compare_failed" >&2
  else
    new=$(awk -F'\t' '
      NR == FNR { path = $0; sub(/^[^\t]*\t[^\t]*\t/, "", path); differs_from_main[path] = $1 + $2; next }
      {
        path = $0; sub(/^[^\t]*\t/, "", path); pr_lines = $1
        from_main_lines = (path in differs_from_main) ? differs_from_main[path] : 0
        new_lines += (pr_lines < from_main_lines ? pr_lines : from_main_lines)
      }
      END { print new_lines + 0 }' <(printf '%s\n' "$from_main") - <<<"$pr_files")
    note="$new new changed lines without lockfiles, $((size - new)) left out as already on main"
    size=$new
  fi
fi
if [ "$size" -gt "$target" ]; then
  # A big PR merges only with its two reviews named (rig #129): the rule in prose was skipped when a
  # coordinator was busy. A spec's PR into main carries every ticket, each reviewed on its own.
  head_ref=$(gh pr view "$pr" --json headRefName --jq .headRefName)
  body=$(gh pr view "$pr" --json body --jq .body)
  if [[ $head_ref == spec/* ]]; then
    echo "PR #$pr: $note, over the $target target; a spec PR, merging"
  elif grep -Eq '^Reviews: (standards [0-9a-f]{7,}, code-review high [0-9a-f]{7,}|waived by owner)' <<<"$body"; then
    echo "PR #$pr: $note, over the $target target, reviews named; merging (name it in the report)"
  else
    echo "PR #$pr: $note, over the $target target, and its body names no reviews; not merging." >&2
    if [[ -n $compare_failed ]]; then
      echo "The compare above failed, so this count may hold lines already on main." >&2
      echo "Run the reviews below only if these lines are new; if they came from main, fix the compare and run this again." >&2
    fi
    echo "Run the Standards review and /code-review high, fix their findings, then add this line to the PR body:" >&2
    echo "  Reviews: standards <sha>, code-review high <sha>" >&2
    echo "(each the commit the review saw), or 'Reviews: waived by owner' when the owner said so." >&2
    exit 3
  fi
else
  echo "PR #$pr: $note (target $target)"
fi

# Checks take a few seconds to appear after a push; a PR with no checks never merges.
for _ in $(seq 1 60); do
  if [ "$(gh pr checks "$pr" --json name --jq length 2>/dev/null || echo 0)" -gt 0 ]; then
    break
  fi
  sleep 5
done
if [ "$(gh pr checks "$pr" --json name --jq length 2>/dev/null || echo 0)" -eq 0 ]; then
  mergeable=$(gh pr view "$pr" --json mergeable --jq .mergeable 2>/dev/null || echo UNKNOWN)
  echo "PR #$pr: no checks reported after 5 minutes (mergeable: $mergeable); not merging." >&2
  if [ "$mergeable" = CONFLICTING ]; then
    echo "GitHub runs no checks on a PR with a conflict: merge its base in and push, then run this again." >&2
  else
    echo "Run this once more; if it refuses again, bring it to the owner." >&2
  fi
  exit 1
fi

# The watch only waits: it exits 0 even when a check was cancelled or failed (#664), so its exit code decides nothing.
timeout "$limit" gh pr checks "$pr" --watch --fail-fast --interval 15 >/dev/null 2>&1 || true

# Decide from each check's own state on the PR's head. gh sorts each state into a bucket: pass, skipping, fail, cancel
# or pending. Only pass and skipping merge; anything else, or checks that can't be read, refuses.
checks=$(gh pr checks "$pr" --json name,state,bucket,link \
  --jq '.[] | [.bucket, .name, .state, .link] | @tsv') || true
if [ -z "$checks" ]; then
  echo "PR #$pr: could not read its checks; not merging." >&2
  exit 1
fi
blocking=$(awk -F'\t' '$1 != "pass" && $1 != "skipping" { printf "  %s: %s %s\n", $2, $3, $4 }' <<<"$checks")
if [ -n "$blocking" ]; then
  echo "PR #$pr: not every check passed; not merging. Checks that didn't pass:" >&2
  printf '%s\n' "$blocking" >&2
  exit 1
fi

gh pr merge "$pr" --merge --match-head-commit "$head"
echo "PR #$pr merged."
