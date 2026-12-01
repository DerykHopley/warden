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
#                       A PR into any other base counts only the lines it brings beyond origin/main; it fetches
#                       main, the base branch and the PR's head (`refs/pull/<n>/head`) into this checkout's FETCH_HEAD.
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
# count only the lines it brings beyond main. GitHub counts the head against the PR's base (the merge-base of the base
# branch and the head). The gate merges into that base as much of main as the head holds (the merge-base of the head
# and origin/main), and counts the head's diff from the result: a line counts unless main made the same change, so a
# ticket that edits, rewrites or deletes lines only the spec branch has counts them all. A head holding no more of main
# than its base gets the base itself, so it counts as GitHub does. A path main has changed since that merge-base
# counts as GitHub counts it, as the head's copy of main's lines may be gone from origin/main (#750). Never more than
# GitHub's count. A PR into main counts as above. When that merge conflicts and the head is itself that merge (its
# parents the PR's base and a main commit), only its resolution counts: the head against git's own remerge of its
# parents, as `git show --remerge-diff` shows it (#803). When any step fails, or the merge conflicts in any other shape,
# every line counts.
base_ref=$(gh pr view "$pr" --json baseRefName --jq .baseRefName)
compare_failed=
remerge_note=
# fetch_commit <ref>: fetches the ref from origin into FETCH_HEAD and sets fetched to its commit; on failure, sets
# compare_failed to git's error.
fetch_commit() {
  local err
  if ! err=$(git fetch --quiet origin "$1" 2>&1); then
    compare_failed="git fetch origin $1 failed: $err"
    return 1
  fi
  fetched=$(git rev-parse FETCH_HEAD)
}
if [[ -n $base_ref && $base_ref != main ]]; then
  if fetch_commit main && main_sha=$fetched && fetch_commit "refs/heads/$base_ref" && base_sha=$fetched \
    && fetch_commit "refs/pull/$pr/head"; then
    if ! git cat-file -e "$head^{commit}" 2>/dev/null; then
      compare_failed="the PR's head ${head:0:7} isn't in this checkout after fetching refs/pull/$pr/head"
    elif ! pr_base=$(git merge-base "$base_sha" "$head") || ! main_in_head=$(git merge-base "$main_sha" "$head"); then
      compare_failed="the PR's head ${head:0:7} shares no commit with $base_ref or origin/main"
    else
      # merge-tree prints the merged tree, then on a conflict (exit 1) the conflicted paths.
      merge_status=0
      merged=$(git merge-tree --write-tree --name-only --no-messages "$pr_base" "$main_in_head" 2>&1) \
        || merge_status=$?
      # The head's own commit and its parents, to tell a head that is itself that merge.
      head_parents=$(git rev-list --parents -n 1 "$head")
      # The head against that merge: its diff from the merged tree, or, when the head resolved the merge's conflict,
      # its diff from git's own remerge of its parents.
      new_diff=(git diff --numstat -z --no-renames "$merged" "$head")
      if ((merge_status == 1)); then
        conflicted="merging origin/main into the PR's base conflicts in: $(tail -n +2 <<<"$merged" | paste -sd ' ')"
        if [[ $head_parents == "$head $pr_base $main_in_head" || $head_parents == "$head $main_in_head $pr_base" ]]; then
          new_diff=(git show --remerge-diff --numstat -z --no-renames --format= "$head")
          remerge_note="$conflicted; the PR's head is that merge, so only its resolution counts (git show --remerge-diff)"
        else
          compare_failed=$conflicted
        fi
      elif ((merge_status != 0)); then
        compare_failed="git merge-tree of the PR's base and origin/main failed: $merged"
      fi
      if [[ -z $compare_failed ]]; then
        if ! new_numstat=$("${new_diff[@]}" | tr '\0' '\n'); then
          compare_failed="${new_diff[*]:0:2} of the PR's head against its base with origin/main merged in failed"
        elif ! main_moved=$(git diff --name-only -z --no-renames "$main_in_head" "$main_sha" | tr '\0' '\n'); then
          compare_failed="git diff of the PR's head's main against origin/main failed"
        fi
      fi
    fi
  fi
  if [[ -n $compare_failed ]]; then
    echo "PR #$pr: could not compare its head with origin/main; counting every line" >&2
    sed 's/^/  /' <<<"$compare_failed" >&2
  else
    if [[ -n $remerge_note ]]; then echo "PR #$pr: $remerge_note" >&2; fi
    # A path main has changed since the head's main (#750: a revert, say) may hold lines main no longer has, so it
    # counts as GitHub counts it. Prints the new lines, a tab, then the paths that counting raised.
    counted=$(LOCKFILES="$lockfiles" MAIN_MOVED="$main_moved" PR_FILES="$pr_files" awk -F'\t' '
      BEGIN {
        n = split(ENVIRON["MAIN_MOVED"], moved_list, "\n")
        for (i = 1; i <= n; i++) if (moved_list[i] != "") moved[moved_list[i]] = 1
        files = split(ENVIRON["PR_FILES"], pr_list, "\n")
        for (i = 1; i <= files; i++) {
          pr_path[i] = pr_list[i]; sub(/^[^\t]*\t/, "", pr_path[i])
          pr_lines[pr_path[i]] = pr_list[i] + 0
        }
      }
      { path = $0; sub(/^[^\t]*\t[^\t]*\t/, "", path) }
      path ~ ENVIRON["LOCKFILES"] { next }
      { path_new[path] = $1 + $2 }
      !(path in moved) { new_lines += $1 + $2 }
      END {
        for (i = 1; i <= files; i++) {
          p = pr_path[i]
          if (p == "" || !(p in moved)) continue
          new_lines += pr_lines[p]
          if (pr_lines[p] > path_new[p] + 0) raised = raised (raised == "" ? "" : " ") p
        }
        printf "%d\t%s\n", new_lines, raised
      }' <<<"$new_numstat")
    new=${counted%%$'\t'*}
    raised=${counted#*$'\t'}
    if [[ -n $raised ]]; then
      echo "PR #$pr: main has changed $raised since the PR's head last merged it, so its lines count as new;" \
        "merge origin/main in again to leave out main's own lines" >&2
    fi
    if ((new > size)); then new=$size; fi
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
