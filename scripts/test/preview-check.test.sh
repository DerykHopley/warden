#!/usr/bin/env bash
# The preview workflow's first step (scripts/preview-check.sh): the branch's name, then the six repository
# variables, before anything is built. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/preview-check.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
check="$root/scripts/preview-check.sh"
name_rule="1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen"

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

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# run_check <branch> [VAR=value...]: the check with all six variables set, less any given empty, and its outputs
# file. Output in $out, exit code in $code, what it wrote to GITHUB_OUTPUT in $outputs.
run_check() {
  local branch=$1
  shift
  : >"$scratch/output"
  set +e
  out=$(env -i PATH=/usr/bin:/bin GITHUB_OUTPUT="$scratch/output" GCP_PROJECT_ID=test-project \
    GCP_PREVIEW_DEPLOY_SA=warden-preview-deploy@test-project.iam.gserviceaccount.com \
    GCP_WIF_PROVIDER=projects/1/locations/global/workloadIdentityPools/github/providers/warden \
    CLOUD_SQL_CONNECTION=test-project:europe-west1:test-db VITE_CLERK_PUBLISHABLE_KEY=pk_test_x \
    WARDEN_GITHUB_APP_CLIENT_ID=Iv23liExampleClientId0 "$@" bash "$check" "$branch" 2>&1)
  code=$?
  set -e
  outputs=$(cat "$scratch/output")
}

run_check preview/demo
assert_equal "preview/demo with every variable: exit 0" 0 "$code"
assert_equal "preview/demo with every variable: deploys demo" "name=demo
configured=true" "$outputs"

for bad in Bad_Name a2345678901234567890z 1demo demo- ""; do
  run_check "preview/$bad" GCP_PROJECT_ID=
  assert_equal "preview/$bad: exit 1, even with nothing configured" 1 "$code"
  assert_line "preview/$bad: an error" "::error::" "$out"
  assert_line "preview/$bad: names the rule" "$name_rule" "$out"
done
run_check preview/a234567890123456789z
assert_equal "a 20-character name: exit 0" 0 "$code"

# Not configured (a fork, or before the setup script): a notice naming every missing variable, and a green run.
run_check preview/demo GCP_PROJECT_ID= CLOUD_SQL_CONNECTION=
assert_equal "without GCP_PROJECT_ID: exit 0" 0 "$code"
assert_line "without GCP_PROJECT_ID: a notice" "::notice::" "$out"
assert_line "without GCP_PROJECT_ID: names it" "GCP_PROJECT_ID" "$out"
assert_line "without GCP_PROJECT_ID: names every missing one" "CLOUD_SQL_CONNECTION" "$out"
assert_equal "without GCP_PROJECT_ID: nothing deploys" "name=demo
configured=false" "$outputs"
run_check preview/demo GCP_PREVIEW_DEPLOY_SA=
assert_equal "without GCP_PREVIEW_DEPLOY_SA: exit 0" 0 "$code"
assert_line "without GCP_PREVIEW_DEPLOY_SA: a notice naming it" "::notice::" "$(grep GCP_PREVIEW_DEPLOY_SA <<<"$out")"
assert_line "without GCP_PREVIEW_DEPLOY_SA: nothing deploys" "configured=false" "$outputs"

# Half configured: the deploy would fail later, so the check fails now, before the build, naming each missing one.
run_check preview/demo GCP_WIF_PROVIDER= VITE_CLERK_PUBLISHABLE_KEY=
assert_equal "without GCP_WIF_PROVIDER and the publishable key: exit 1" 1 "$code"
assert_line "without GCP_WIF_PROVIDER and the publishable key: an error naming the first" "GCP_WIF_PROVIDER" \
  "$(grep '::error::' <<<"$out")"
assert_line "without GCP_WIF_PROVIDER and the publishable key: an error naming the second" \
  "VITE_CLERK_PUBLISHABLE_KEY" "$(grep '::error::' <<<"$out")"
run_check preview/demo CLOUD_SQL_CONNECTION=
assert_equal "without CLOUD_SQL_CONNECTION: exit 1" 1 "$code"
assert_line "without CLOUD_SQL_CONNECTION: an error naming it" "CLOUD_SQL_CONNECTION" "$(grep '::error::' <<<"$out")"
# A preview's revision and Scan Job read the GitHub app's client id (#275).
run_check preview/demo WARDEN_GITHUB_APP_CLIENT_ID=
assert_equal "without WARDEN_GITHUB_APP_CLIENT_ID: exit 1" 1 "$code"
assert_line "without WARDEN_GITHUB_APP_CLIENT_ID: an error naming it" "WARDEN_GITHUB_APP_CLIENT_ID" \
  "$(grep '::error::' <<<"$out")"

# --- The Team creation limit and its Discord server (#900): optional, in the form the deploy checks ---
# A value the deploy refuses would otherwise fail only after the build, so the check refuses it first.
limit_rule="WARDEN_TEAM_CREATION_LIMIT must be discord or open"
server_rule="WARDEN_DISCORD_SERVER_ID must be 17 to 20 digits"
# bad_value <what> <rule> [VAR=value...]: preview/demo with all six set and that value exits 1, with an error
# naming the variable and its rule, and writes no outputs.
bad_value() {
  local what=$1 rule=$2
  shift 2
  run_check preview/demo "$@"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: an error naming the variable and its rule" "::error::The preview can't deploy: $rule" "$out"
  assert_equal "$what: no outputs" "" "$outputs"
}
for value in Discord closed open,discord " open"; do
  bad_value "the limit '$value'" "$limit_rule" WARDEN_TEAM_CREATION_LIMIT="$value"
done
for value in abc 1234567890123456 123456789012345678901 " 12345678901234567" "12345678901234567 "; do
  bad_value "the Discord server '$value'" "$server_rule" WARDEN_DISCORD_SERVER_ID="$value"
done
# Under en_US.UTF-8, bash's [0-9] also matches ١ (Arabic-Indic one); the row passes by accident where it doesn't.
arabic_one=$'\xd9\xa1'
env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 bash -c '[[ $1 =~ ^[0-9]$ ]]' _ "$arabic_one" ||
  fail "under en_US.UTF-8, bash's [0-9] doesn't match ١ here, so the locale row below can't fail: install the locale"
pass "under en_US.UTF-8, bash's [0-9] matches ١"
bad_value "under en_US.UTF-8, the Discord server holding ١" "$server_rule" LANG=en_US.UTF-8 \
  WARDEN_DISCORD_SERVER_ID="1234567890123456$arabic_one"

for setting in "WARDEN_TEAM_CREATION_LIMIT=" "WARDEN_DISCORD_SERVER_ID=" "WARDEN_TEAM_CREATION_LIMIT=discord" \
  "WARDEN_TEAM_CREATION_LIMIT=open" "WARDEN_DISCORD_SERVER_ID=12345678901234567890"; do
  run_check preview/demo "$setting"
  assert_equal "$setting: exit 0" 0 "$code"
  assert_equal "$setting: deploys demo" "name=demo
configured=true" "$outputs"
done

# Both problems at once: each gets its error before the exit, so one push shows both.
run_check preview/demo WARDEN_TEAM_CREATION_LIMIT=closed WARDEN_DISCORD_SERVER_ID=abc
assert_equal "a bad limit and a bad Discord server: exit 1" 1 "$code"
assert_line "a bad limit and a bad Discord server: the limit's error" \
  "::error::The preview can't deploy: $limit_rule" "$out"
assert_line "a bad limit and a bad Discord server: the Discord server's error" \
  "::error::The preview can't deploy: $server_rule" "$out"
assert_equal "a bad limit and a bad Discord server: no outputs" "" "$outputs"

# Not configured: the form is checked only once the six are set, so the run stays green and deploys nothing.
run_check preview/demo GCP_PROJECT_ID= WARDEN_TEAM_CREATION_LIMIT=closed
assert_equal "without GCP_PROJECT_ID, a bad limit: exit 0" 0 "$code"
assert_line "without GCP_PROJECT_ID, a bad limit: the notice" "::notice::No preview deployed" "$out"
assert_equal "without GCP_PROJECT_ID, a bad limit: nothing deploys" "name=demo
configured=false" "$outputs"

echo "preview-check: all passed"
