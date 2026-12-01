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

# A stub gh: records each call, one per line. `pr view` answers with the PR's head and two changed files (12 lines in
# all, the lockfile's 500 left out); `pr checks --json` answers with FAKE_CHECKS; both apply --jq as gh does (raw
# strings). `pr checks --watch`, `pr merge` and anything else exit 0 with no output.
cat >"$scratch/gh" <<'FAKE'
#!/usr/bin/env bash
printf 'gh %s\n' "$*" >>"$(dirname "$0")/calls"
case "$1 $2" in
  "pr view")
    json="{\"headRefOid\":\"$FAKE_HEAD\",\"mergeable\":\"MERGEABLE\",\"files\":[
      {\"path\":\"scripts/merge-on-green.sh\",\"additions\":10,\"deletions\":2},
      {\"path\":\"pnpm-lock.yaml\",\"additions\":400,\"deletions\":100}]}"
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

# run_gate <checks JSON>: runs the gate on PR 7 against the stub; sets status, out (stdout and stderr) and calls.
run_gate() {
  : >"$scratch/calls"
  status=0
  out=$(env -i HOME="$scratch" PATH="$scratch:/usr/bin:/bin" FAKE_HEAD="$head" FAKE_CHECKS="$1" \
    MERGE_TIMEOUT=30s bash "$gate" 7 2>&1) || status=$?
  calls=$(cat "$scratch/calls")
}

# A check cancelled (the fast lane's timeout-minutes, as on #655), with the watch exiting 0: refused.
run_gate "[$(check fast-lane CANCELLED cancel),$(check docker SUCCESS pass)]"
[[ $status -ne 0 ]] || fail "a cancelled check refuses the merge: the gate exited 0"$'\n'"$out"
pass "a cancelled check refuses the merge, exiting $status"
assert_no_match "a cancelled check: no merge called" '^gh pr merge' "$calls"
assert_line "a cancelled check: the refusal names the check and its state" "fast-lane: CANCELLED" "$out"
assert_line "a cancelled check: the refusal gives its link" "$link/fast-lane" "$out"
assert_no_match "a cancelled check: the refusal leaves out the check that passed" 'docker' "$out"

# A check failed: refused.
run_gate "[$(check docker SUCCESS pass),$(check fast-lane FAILURE fail)]"
[[ $status -ne 0 ]] || fail "a failed check refuses the merge: the gate exited 0"$'\n'"$out"
pass "a failed check refuses the merge, exiting $status"
assert_no_match "a failed check: no merge called" '^gh pr merge' "$calls"
assert_line "a failed check: the refusal names the check and its state" "fast-lane: FAILURE" "$out"
assert_line "a failed check: the refusal gives its link" "$link/fast-lane" "$out"

# A check still pending when the wait ends: refused.
run_gate "[$(check fast-lane IN_PROGRESS pending)]"
[[ $status -ne 0 ]] || fail "a pending check refuses the merge: the gate exited 0"$'\n'"$out"
pass "a pending check refuses the merge, exiting $status"
assert_no_match "a pending check: no merge called" '^gh pr merge' "$calls"
assert_line "a pending check: the refusal names the check" "fast-lane: IN_PROGRESS" "$out"

# Every check passed (one skipped, as the gate allowed before): merged with a merge commit, pinned to the head.
run_gate "[$(check fast-lane SUCCESS pass),$(check docker SUCCESS pass),$(check optional SKIPPED skipping)]"
assert_equal "all checks passed: the gate exits 0" 0 "$status"
assert_equal "all checks passed: one merge, with a merge commit, pinned to the head" \
  "gh pr merge 7 --merge --match-head-commit $head" "$(grep '^gh pr merge' <<<"$calls")"
assert_line "all checks passed: the size note leaves the lockfile out" "PR #7: 12 changed lines without lockfiles" "$out"

# No checks at all: covered by the gate's 5-minute wait for checks to appear, which this test doesn't sit through.
