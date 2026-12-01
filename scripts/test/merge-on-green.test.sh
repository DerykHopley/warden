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
# its body (FAKE_BODY) and two changed files: the gate's own, FAKE_ADDITIONS lines added and 2 deleted, and the
# lockfile's 500 the size leaves out; `pr checks --json` answers with FAKE_CHECKS; both apply --jq as gh does (raw
# strings). `pr checks --watch`, `pr merge` and anything else exit 0 with no output.
cat >"$scratch/gh" <<'FAKE'
#!/usr/bin/env bash
printf 'gh %s\n' "$*" >>"$(dirname "$0")/calls"
case "$1 $2" in
  "pr view")
    json=$(jq -n --arg head "$FAKE_HEAD" --arg ref "$FAKE_HEAD_REF" --arg body "$FAKE_BODY" \
      --argjson additions "$FAKE_ADDITIONS" \
      '{headRefOid: $head, headRefName: $ref, body: $body, mergeable: "MERGEABLE", files: [
        {path: "scripts/merge-on-green.sh", additions: $additions, deletions: 2},
        {path: "pnpm-lock.yaml", additions: 400, deletions: 100}]}')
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

# run_gate <checks JSON> [lines added to the gate's file] [head branch] [PR body]: runs the gate on PR 7 against the
# stub (by default 10 lines added, so 12 changed in all, from a fix/ branch with an empty body); sets status, out
# (stdout and stderr) and calls.
run_gate() {
  : >"$scratch/calls"
  status=0
  out=$(env -i HOME="$scratch" PATH="$scratch:/usr/bin:/bin" FAKE_HEAD="$head" FAKE_CHECKS="$1" \
    FAKE_ADDITIONS="${2:-10}" FAKE_HEAD_REF="${3:-fix/7-gate}" FAKE_BODY="${4:-}" \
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
