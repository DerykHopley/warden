#!/usr/bin/env bash
# Merge a PR with a merge commit once every CI check on it has passed.
# GitHub's free plan has no branch protection on private repos, so `gh pr merge --auto`
# would not wait for CI; this script is the gate instead.
# Copied from the rig (~/development/rig) by project-kickoff; a kickoff upgrade compares it with the rig's.
#
# Usage: scripts/merge-on-green.sh <pr-number>
# Env:   MERGE_TIMEOUT  how long to wait for checks (default 20m, about twice the fast lane)
#        SIZE_TARGET    changed lines a PR aims to stay under, lockfiles left out (default 400).
#                       Over it the PR still merges; the line it prints says so.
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
size=$(gh pr view "$pr" --json files --jq '.files[] | "\(.additions + .deletions) \(.path)"' \
  | LOCKFILES="$lockfiles" awk '$2 !~ ENVIRON["LOCKFILES"] { n += $1 } END { print n + 0 }')
if [ "$size" -gt "$target" ]; then
  echo "PR #$pr: $size changed lines without lockfiles, over the $target target; merging (name it in the report)"
else
  echo "PR #$pr: $size changed lines without lockfiles (target $target)"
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
  --jq '.[] | [.bucket, .name, .state, .link] | @tsv' 2>/dev/null) || true
if [ -z "$checks" ]; then
  echo "PR #$pr: could not read its checks; not merging." >&2
  exit 1
fi
blocking=$(awk -F'\t' '$1 != "pass" && $1 != "skipping" { printf "  %s: %s %s\n", $2, $3, $4 }' <<<"$checks")
if [ -n "$blocking" ]; then
  echo "PR #$pr: not every check passed within $limit; not merging. Checks that didn't pass:" >&2
  printf '%s\n' "$blocking" >&2
  exit 1
fi

gh pr merge "$pr" --merge --match-head-commit "$head"
echo "PR #$pr merged."
