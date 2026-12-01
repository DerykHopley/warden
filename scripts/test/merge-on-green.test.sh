#!/usr/bin/env bash
# The merge gate, scripts/merge-on-green.sh: real runs against a stub gh, first on PATH, which records every call and
# answers from canned JSON, so nothing reaches GitHub. Like the real gh, the stub's `pr checks --watch` exits 0 however
# the checks ended (#664), so the gate must decide from each check's state.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/merge-on-green.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
gate="$root/scripts/merge-on-green.sh"
head=0123456789abcdef0123456789abcdef01234567
link=https://github.com/o/r/actions/runs/1/job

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

# assert_no_match <what> <extended regex> <text>: no line of the text matches it.
assert_no_match() {
  if grep -qE -- "$2" <<<"$3"; then fail "$1: a line matches: $2"$'\n'"$(grep -E -- "$2" <<<"$3")"; fi
  pass "$1"
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# A stub gh: records each call, one per line. `pr view` answers with the PR's head, its head branch (FAKE_HEAD_REF),
# its base branch (FAKE_BASE_REF), its body (FAKE_BODY) and its changed files: FAKE_FILES when set, otherwise two, the
# gate's own, FAKE_ADDITIONS lines added and 2 deleted, and the lockfile's 500 the size leaves out; `pr checks --json`
# answers with FAKE_CHECKS; both apply --jq as gh does (raw strings). `pr checks --watch`, `pr merge` and anything else
# exit 0 with no output.
cat >"$scratch/gh" <<'FAKE'
#!/usr/bin/env bash
printf 'gh %s\n' "$*" >>"$(dirname "$0")/calls"
case "$1 $2" in
  "pr view")
    files=${FAKE_FILES:-$(jq -n --argjson additions "$FAKE_ADDITIONS" '[
      {path: "scripts/merge-on-green.sh", additions: $additions, deletions: 2},
      {path: "pnpm-lock.yaml", additions: 400, deletions: 100}]')}
    json=$(jq -n --arg head "$FAKE_HEAD" --arg ref "$FAKE_HEAD_REF" --arg base "$FAKE_BASE_REF" \
      --arg body "$FAKE_BODY" --argjson files "$files" \
      '{headRefOid: $head, headRefName: $ref, baseRefName: $base, body: $body, mergeable: "MERGEABLE", files: $files}')
    ;;
  "pr checks")
    [[ " $* " == *" --watch "* ]] && exit 0
    [[ " $* " == *" --json "* ]] || exit 0
    json=$FAKE_CHECKS
    ;;
  *) exit 0 ;;
esac
jq_expr=
while [[ $# -gt 0 ]]; do
  case $1 in
    --jq | -q) jq_expr=$2; shift ;;
  esac
  shift
done
if [[ -n $jq_expr ]]; then jq -r "$jq_expr" <<<"$json"; else printf '%s\n' "$json"; fi
FAKE
chmod +x "$scratch/gh"

# check <name> <state> <bucket>: one check as `gh pr checks --json name,state,bucket,link` lists it.
check() { printf '{"name":"%s","state":"%s","bucket":"%s","link":"%s/%s"}' "$1" "$2" "$3" "$link" "$1"; }

# run_gate <checks JSON> [lines added to the gate's file] [head branch] [PR body] [base branch] [files JSON] [folder]:
# runs the gate on PR 7 against the stub; sets status, out (stdout and stderr) and calls. By default 10 lines are added,
# so 12 changed in all, from a fix/ branch with an empty body, into main, with the stub's two files, run in the scratch
# folder (no git repo).
run_gate() {
  : >"$scratch/calls"
  status=0
  out=$(cd "${7:-$scratch}" && env -i HOME="$scratch" PATH="$scratch:/usr/bin:/bin" FAKE_HEAD="$head" \
    FAKE_CHECKS="$1" FAKE_ADDITIONS="${2:-10}" FAKE_HEAD_REF="${3:-fix/7-gate}" FAKE_BODY="${4:-}" \
    FAKE_BASE_REF="${5:-main}" FAKE_FILES="${6:-}" \
    MERGE_TIMEOUT=30s bash "$gate" 7 2>&1) || status=$?
  calls=$(cat "$scratch/calls")
}

# assert_refused <what>: the last run exited non-zero and called no merge.
assert_refused() {
  [[ $status -ne 0 ]] || fail "$1 refuses the merge: the gate exited 0"$'\n'"$out"
  pass "$1 refuses the merge, exiting $status"
  assert_no_match "$1: no merge called" '^gh pr merge' "$calls"
}

# A check cancelled (the fast lane's timeout-minutes, as on #655), with the watch exiting 0: refused.
run_gate "[$(check fast-lane CANCELLED cancel),$(check docker SUCCESS pass)]"
assert_refused "a cancelled check"
assert_line "a cancelled check: the refusal names the check and its state" "fast-lane: CANCELLED" "$out"
assert_line "a cancelled check: the refusal gives its link" "$link/fast-lane" "$out"
assert_no_match "a cancelled check: the refusal leaves out the check that passed" 'docker' "$out"

# A check failed: refused.
run_gate "[$(check docker SUCCESS pass),$(check fast-lane FAILURE fail)]"
assert_refused "a failed check"
assert_line "a failed check: the refusal names the check and its state" "fast-lane: FAILURE" "$out"

# A check still pending when the wait ends: refused.
run_gate "[$(check fast-lane IN_PROGRESS pending)]"
assert_refused "a pending check"
assert_line "a pending check: the refusal names the check" "fast-lane: IN_PROGRESS" "$out"

# Every check passed (one skipped, as the gate allowed before): merged with a merge commit, pinned to the head.
run_gate "[$(check fast-lane SUCCESS pass),$(check docker SUCCESS pass),$(check optional SKIPPED skipping)]"
assert_equal "all checks passed: the gate exits 0" 0 "$status"
assert_equal "all checks passed: one merge, with a merge commit, pinned to the head" \
  "gh pr merge 7 --merge --match-head-commit $head" "$(grep '^gh pr merge' <<<"$calls")"
assert_line "all checks passed: the size note leaves the lockfile out" "PR #7: 12 changed lines without lockfiles" "$out"

# No checks at all: covered by the gate's 5-minute wait for checks to appear, which this test doesn't sit through.

# Size: a PR over the 400 target merges only when its body names both reviews (rig #138). Every check passes in these
# runs, so the size alone decides. 450 lines added to the gate's file make 452 changed, the lockfile left out.
green="[$(check fast-lane SUCCESS pass)]"

# assert_merged <what>: the last run exited 0 and merged once, with a merge commit, pinned to the head.
assert_merged() {
  assert_equal "$1: the gate exits 0" 0 "$status"
  assert_equal "$1: one merge, with a merge commit, pinned to the head" \
    "gh pr merge 7 --merge --match-head-commit $head" "$(grep '^gh pr merge' <<<"$calls")"
}

# Over the target with no Reviews: line: refused with exit 3, before any check is read.
run_gate "$green" 450
assert_equal "over the target, no reviews named: the gate exits 3" 3 "$status"
assert_no_match "over the target, no reviews named: no merge called" '^gh pr merge' "$calls"
assert_no_match "over the target, no reviews named: refused before any check is read" '^gh pr checks' "$calls"
assert_line "over the target, no reviews named: the refusal gives the size" \
  "PR #7: 452 changed lines without lockfiles, over the 400 target, and its body names no reviews" "$out"
assert_line "over the target, no reviews named: the refusal gives the line to add" \
  "Reviews: standards <sha>, code-review high <sha>" "$out"

# Over the target with both reviews named: merged.
run_gate "$green" 450 fix/7-gate $'Closes #7\n\nReviews: standards 1a2b3c4, code-review high 5d6e7f8\n'
assert_merged "over the target, both reviews named"
assert_line "over the target, both reviews named: the size note says so" \
  "PR #7: 452 changed lines without lockfiles, over the 400 target, reviews named" "$out"

# Over the target with one review named: refused with exit 3.
run_gate "$green" 450 fix/7-gate $'Reviews: standards 1a2b3c4\n'
assert_equal "over the target, one review named: the gate exits 3" 3 "$status"
assert_no_match "over the target, one review named: no merge called" '^gh pr merge' "$calls"

# Over the target with the reviews waived by the owner: merged.
run_gate "$green" 450 fix/7-gate $'Reviews: waived by owner\n'
assert_merged "over the target, reviews waived by owner"

# A spec's PR into main (head spec/...) over the target with no Reviews: line: merged, as each ticket was reviewed.
run_gate "$green" 2000 spec/561-people
assert_merged "a spec PR over the target"
assert_line "a spec PR over the target: the size note says it's a spec PR" \
  "PR #7: 2002 changed lines without lockfiles, over the 400 target; a spec PR, merging" "$out"

# Lines already on main (#739): a PR into a spec branch counts only the lines that aren't on origin/main, so merging
# main into a spec branch doesn't count main's own Fixes again. A fixture repo with a local bare origin: main gets a
# 500-line Fix after spec/9-people branched off, and each PR's head is pushed to origin's refs/pull/7/head, as GitHub
# keeps it. The gate fetches from that origin.
fixture="$scratch/repo"
fixture_git() {
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c user.name=test -c user.email=test@example.com \
    -C "$fixture" "$@"
}
# commit_lines <file> <lines>: writes that many lines to the file and commits it.
commit_lines() {
  seq 1 "$2" >"$fixture/$1"
  fixture_git add "$1"
  fixture_git commit -q -m "$1"
}
# publish_head: pushes the fixture's HEAD to origin's refs/pull/7/head, as GitHub keeps a PR's head, and makes it the
# head the stub reports.
publish_head() {
  fixture_git push -q -f origin HEAD:refs/pull/7/head
  head=$(fixture_git rev-parse HEAD)
}
# run_spec_gate <head branch> <files JSON>: run_gate on a PR into spec/9-people with those files, every check passed,
# run in the fixture repo.
run_spec_gate() { run_gate "$green" 10 "$1" "" spec/9-people "$2" "$fixture"; }
git init -q --bare "$scratch/origin.git"
git init -q -b main "$fixture"
fixture_git remote add origin "$scratch/origin.git"
commit_lines README 1
fixture_git checkout -q -b spec/9-people
commit_lines spec.txt 20
fixture_git checkout -q main
commit_lines fixes.txt 500
fixture_git push -q origin main spec/9-people
fixes_only='[{"path":"fixes.txt","additions":500,"deletions":0}]'

# A PR merging main into the spec branch, every line already on main: 0 new lines, merged with no Reviews: line.
fixture_git checkout -q -b merge-main-9 spec/9-people
fixture_git merge -q --no-edit main
publish_head
run_spec_gate merge-main-9 "$fixes_only"
assert_merged "a main-merge PR into a spec branch, no reviews named"
assert_line "a main-merge PR: the size note gives the lines left out as already on main" \
  "PR #7: 0 new changed lines without lockfiles, 500 left out as already on main (target 400)" "$out"

# A ticket PR into the spec branch with 450 new lines and no Reviews: line: refused with exit 3, as before.
fixture_git checkout -q -b 9-ticket spec/9-people
commit_lines ticket.txt 450
publish_head
run_spec_gate 9-ticket '[{"path":"ticket.txt","additions":450,"deletions":0}]'
assert_equal "a ticket PR into a spec branch over the target, no reviews named: the gate exits 3" 3 "$status"
assert_no_match "a ticket PR into a spec branch over the target: no merge called" '^gh pr merge' "$calls"
assert_line "a ticket PR into a spec branch over the target: the refusal gives the size" \
  "PR #7: 450 new changed lines without lockfiles, 0 left out as already on main, over the 400 target, and its body names no reviews" \
  "$out"
assert_no_match "a ticket PR into a spec branch over the target: no compare caveat, as the compare worked" \
  'only if these lines are new' "$out"

# The same ticket with main merged in: main's 500 lines are left out, the ticket's 450 still count, exit 3.
fixture_git merge -q --no-edit main
publish_head
run_spec_gate 9-ticket \
  '[{"path":"fixes.txt","additions":500,"deletions":0},{"path":"ticket.txt","additions":450,"deletions":0}]'
assert_equal "a ticket PR with main merged in: the gate exits 3" 3 "$status"
assert_line "a ticket PR with main merged in: only the ticket's lines count" \
  "PR #7: 450 new changed lines without lockfiles, 500 left out as already on main, over the 400 target" "$out"

# The PR's head can't be read from origin (here, not the commit at refs/pull/7/head): every line counts, with a note
# saying why, and the refusal says the reviews are the fix only when the lines are new.
head=1111111111111111111111111111111111111111
run_spec_gate merge-main-9 "$fixes_only"
assert_equal "a spec-branch PR whose head can't be read: the gate exits 3" 3 "$status"
assert_line "a spec-branch PR whose head can't be read: the note says every line counts" \
  "could not compare its head with origin/main; counting every line" "$out"
assert_line "a spec-branch PR whose head can't be read: the note says why" \
  "the PR's head 1111111 isn't in this checkout after fetching refs/pull/7/head" "$out"
assert_line "a spec-branch PR whose head can't be read: the size counts every line" \
  "PR #7: 500 changed lines without lockfiles, over the 400 target, and its body names no reviews" "$out"
assert_line "a spec-branch PR whose head can't be read: the refusal says the reviews fit only new lines" \
  "Run the reviews below only if these lines are new" "$out"

# origin can't be reached: every line counts, and the note keeps git's own error.
fixture_git remote set-url origin "$scratch/missing.git"
run_spec_gate merge-main-9 "$fixes_only"
fixture_git remote set-url origin "$scratch/origin.git"
assert_equal "a spec-branch PR when origin can't be fetched: the gate exits 3" 3 "$status"
assert_line "a spec-branch PR when origin can't be fetched: the note names the fetch" \
  "git fetch origin main failed:" "$out"
assert_line "a spec-branch PR when origin can't be fetched: the note keeps git's error" \
  "does not appear to be a git repository" "$out"
assert_line "a spec-branch PR when origin can't be fetched: the refusal says the reviews fit only new lines" \
  "Run the reviews below only if these lines are new" "$out"

# Lines only on the spec branch are never "already on main", even where a ticket leaves a file equal to main's (the
# verifier's probes on #739). The spec branch gains two files main doesn't have.
fixture_git checkout -q spec/9-people
commit_lines spec-only.txt 300
commit_lines big.txt 450
fixture_git push -q origin spec/9-people

# A ticket rewriting all 300 spec-only lines: GitHub's 600 all count, exit 3.
fixture_git checkout -q -b 9-rewrite spec/9-people
seq 1001 1300 >"$fixture/spec-only.txt"
fixture_git commit -q -a -m rewrite
publish_head
run_spec_gate 9-rewrite '[{"path":"spec-only.txt","additions":300,"deletions":300}]'
assert_equal "a ticket rewriting spec-only lines: the gate exits 3" 3 "$status"
assert_line "a ticket rewriting spec-only lines: every line counts as new" \
  "PR #7: 600 new changed lines without lockfiles, 0 left out as already on main, over the 400 target" "$out"

# A ticket deleting a 450-line spec-only file, which main also lacks: all 450 count, exit 3.
fixture_git checkout -q -b 9-delete spec/9-people
fixture_git rm -q big.txt
fixture_git commit -q -m delete
publish_head
run_spec_gate 9-delete '[{"path":"big.txt","additions":0,"deletions":450}]'
assert_equal "a ticket deleting a spec-only file: the gate exits 3" 3 "$status"
assert_line "a ticket deleting a spec-only file: every line counts as new" \
  "PR #7: 450 new changed lines without lockfiles, 0 left out as already on main, over the 400 target" "$out"

# Lines from a main commit that main later reverted (#750, probe G on #739): the head merged main while it held a
# 450-line bad.txt, then main deleted it. Those lines aren't on origin/main's tip, so they count as new, exit 3, while
# fixes.txt, still on main, stays left out.
fixture_git checkout -q main
commit_lines bad.txt 450
stale_main=$(fixture_git rev-parse HEAD)
fixture_git push -q origin main
fixture_git checkout -q -b 9-stale spec/9-people
fixture_git merge -q --no-edit "$stale_main"
fixture_git checkout -q main
fixture_git rm -q bad.txt
fixture_git commit -q -m "revert bad.txt"
fixture_git push -q origin main
fixture_git checkout -q 9-stale
publish_head
run_spec_gate 9-stale \
  '[{"path":"bad.txt","additions":450,"deletions":0},{"path":"fixes.txt","additions":500,"deletions":0}]'
assert_equal "a spec-branch PR holding lines main later reverted, no reviews named: the gate exits 3" 3 "$status"
assert_no_match "a spec-branch PR holding lines main later reverted: no merge called" '^gh pr merge' "$calls"
assert_line "a spec-branch PR holding lines main later reverted: they count as new, main's other lines left out" \
  "PR #7: 450 new changed lines without lockfiles, 500 left out as already on main, over the 400 target" "$out"
assert_line "a spec-branch PR holding lines main later reverted: the note names the path and the remedy" \
  "main has changed bad.txt since the PR's head last merged it, so its lines count as new; merge origin/main in again to leave out main's own lines" \
  "$out"

# A main-merge PR whose merge resolved a conflict (README changed on both sides, #803): the PR's head is the merge of
# its base and origin/main, so only the resolution counts, against git's own remerge (`git show --remerge-diff`): the
# 3 conflict-marker lines it took out. Main's 500 lines are left out, and it merges with no Reviews: line.
fixture_git checkout -q spec/9-people
echo spec >"$fixture/README"
fixture_git commit -q -a -m "README on spec"
fixture_git checkout -q main
echo main >"$fixture/README"
fixture_git commit -q -a -m "README on main"
fixture_git push -q origin main spec/9-people
fixture_git checkout -q -b merge-main-conflict spec/9-people
fixture_git merge -q --no-edit main >/dev/null 2>&1 || true
printf 'spec\nmain\n' >"$fixture/README"
fixture_git commit -q -a --no-edit
publish_head
conflict_files='[{"path":"README","additions":2,"deletions":1},{"path":"fixes.txt","additions":500,"deletions":0}]'
run_spec_gate merge-main-conflict "$conflict_files"
assert_merged "a main-merge PR with a resolved conflict, no reviews named"
assert_line "a main-merge PR with a resolved conflict: only the resolution's lines count" \
  "PR #7: 3 new changed lines without lockfiles, 500 left out as already on main (target 400)" "$out"
assert_line "a main-merge PR with a resolved conflict: the note says why" \
  "merging origin/main into the PR's base conflicts in: README; the PR's head is that merge, so only its resolution counts" \
  "$out"

# A conflict in any other shape, here a commit after that merge (empty, so GitHub's count stays the same): the gate
# can't tell main's lines from the PR's own, so every line counts, with the reason.
fixture_git commit -q --allow-empty -m "after the merge"
publish_head
run_spec_gate merge-main-conflict "$conflict_files"
assert_equal "a main-merge PR with a conflict: the gate exits 3" 3 "$status"
assert_line "a main-merge PR with a conflict: the note says every line counts" \
  "could not compare its head with origin/main; counting every line" "$out"
assert_line "a main-merge PR with a conflict: the note says why" \
  "merging origin/main into the PR's base conflicts in: README" "$out"
assert_line "a main-merge PR with a conflict: the size counts every line" \
  "PR #7: 503 changed lines without lockfiles, over the 400 target" "$out"
