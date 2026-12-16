#!/usr/bin/env bash
# The preview workflow's first step (scripts/preview-check.sh): the branch's name, then the six repository
# variables, then the publishable key's form, Guard Local's release pair and the Team creators' form, before anything
# is built. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/preview-check.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
check="$root/scripts/preview-check.sh"
name_rule="1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen"
# A valid publishable key, unpadded as Clerk issues it: base64 of ci-placeholder.clerk.accounts.dev$.
publishable=pk_test_Y2ktcGxhY2Vob2xkZXIuY2xlcmsuYWNjb3VudHMuZGV2JA
clerk_rule="pk_test_ or pk_live_, then base64 of <host>\$ (the key as Clerk's dashboard gives it)"
repo_rule="<owner>/<name> only: owner 1-100 of A-Za-z0-9_-, name 1-100 of A-Za-z0-9._- (not . or ..)"
id_rule="a positive whole number with no leading zero, at most 9007199254740991"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
pass() { printf 'ok: %s\n' "$1"; }
# shellcheck source-path=SCRIPTDIR source=lib/locale.sh
source "$root/scripts/test/lib/locale.sh"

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
    CLOUD_SQL_CONNECTION=test-project:europe-west1:test-db VITE_CLERK_PUBLISHABLE_KEY="$publishable" \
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
# The rule holds ASCII only, as Cloud Run's tags do, whatever the caller's locale (#744): under en_US.UTF-8, bash's
# [a-z] matches é, so the case stops first where it doesn't, rather than pass by accident.
assert_locale_widens_ranges
run_check preview/démo LANG=$locale
assert_equal "under $locale, preview/démo: exit 1" 1 "$code"
assert_line "under $locale, preview/démo: names the rule" "$name_rule" "$out"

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

# --- The publishable key's form, checked here before the build, as the deploy checks it after (#774) ---
# b64 <text>: the text in unpadded base64, as Clerk issues a key.
b64() { printf '%s' "$1" | base64 -w0 | tr -d '='; }
# bad_key <what> <key> [VAR=value...]: a configured run with that key fails, naming the variable and the rule, never
# the key, and deploys nothing.
bad_key() {
  local what=$1 key=$2
  shift 2
  run_check preview/demo VITE_CLERK_PUBLISHABLE_KEY="$key" "$@"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: an error naming the variable" "VITE_CLERK_PUBLISHABLE_KEY" "$(grep '::error::' <<<"$out")"
  assert_line "$what: the error names the rule" "$clerk_rule" "$(grep '::error::' <<<"$out")"
  assert_equal "$what: nothing written to GITHUB_OUTPUT" "" "$outputs"
  # A bare prefix is no key to leak, and the rule names both prefixes.
  if [[ $key != pk_test_ ]]; then
    [[ $out != *"$key"* ]] || fail "$what: the output holds the key"
    pass "$what: the output doesn't hold the key"
  fi
}
bad_key "a key of a host in another form (config.test.ts's)" pk_test_bm90LWEtaG9zdA
bad_key "a key with a secret key's prefix" "sk_test_${publishable#pk_test_}"
bad_key "a key with nothing after its prefix" pk_test_
bad_key "a key that isn't base64" 'pk_test_!!!'
bad_key "a key with no trailing \$" "pk_test_$(b64 clerk.example.com)"
bad_key "a key of a host with no dot" "pk_test_$(b64 'localhost$')"
# A valid key of either kind passes: the fixture's, unpadded, and the same host as a live key, padded.
run_check preview/demo VITE_CLERK_PUBLISHABLE_KEY="pk_live_$(printf '%s' 'ci-placeholder.clerk.accounts.dev$' | base64 -w0)"
assert_equal "a padded pk_live_ key: exit 0" 0 "$code"
assert_equal "a padded pk_live_ key: deploys demo" "name=demo
configured=true" "$outputs"
# In the C locale whatever the caller's: under en_US.UTF-8, bash's [a-z] matches é.
bad_key "under $locale, a key whose base64 part holds é" "pk_test_é${publishable#pk_test_}" LANG=$locale
bad_key "under $locale, a key of the host clérk.example.com" "pk_test_$(b64 'clérk.example.com$')" LANG=$locale
# Not configured, a fork stays green: no form check runs.
run_check preview/demo GCP_PROJECT_ID= VITE_CLERK_PUBLISHABLE_KEY=pk_test_x
assert_equal "not configured, with a malformed key: exit 0" 0 "$code"
assert_line "not configured, with a malformed key: a notice" "::notice::" "$out"
assert_equal "not configured, with a malformed key: nothing deploys" "name=demo
configured=false" "$outputs"

# --- Guard Local's release pair (#733): both or neither, each in the form the server reads (#774) ---
# bad_release <what> <expected in the error> [VAR=value...]: a configured run fails with that error and deploys nothing.
bad_release() {
  local what=$1 message=$2
  shift 2
  run_check preview/demo "$@"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: the error says why" "$message" "$(grep '::error::' <<<"$out")"
  assert_equal "$what: nothing written to GITHUB_OUTPUT" "" "$outputs"
}
bad_release "the release repo alone" "set WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID too" \
  WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden
bad_release "the installation alone" "set WARDEN_GUARD_LOCAL_RELEASE_REPO too" \
  WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=123
for value in https://github.com/a/b a/.. a/b/c; do
  bad_release "the release repo '$value'" "WARDEN_GUARD_LOCAL_RELEASE_REPO must be $repo_rule" \
    WARDEN_GUARD_LOCAL_RELEASE_REPO="$value" WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=123
done
for value in 0 012 1.5 9007199254740992; do
  bad_release "the installation '$value'" "WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID must be $id_rule" \
    WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID="$value"
done
run_check preview/demo WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=123
assert_equal "both Guard Local values valid: exit 0" 0 "$code"
assert_equal "both Guard Local values valid: deploys demo" "name=demo
configured=true" "$outputs"
run_check preview/demo WARDEN_GUARD_LOCAL_RELEASE_REPO= WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=
assert_equal "both Guard Local values empty: exit 0" 0 "$code"
assert_equal "both Guard Local values empty: deploys demo" "name=demo
configured=true" "$outputs"

# --- Who may create a new Team (#732): optional, in the form the server reads, never printed ---
creators_rule="WARDEN_TEAM_CREATORS must be Clerk user ids"
for value in user_a, user_a,,user_b owner@example.com org_2abc "   "; do
  bad_release "the Team creators '$value'" "$creators_rule" WARDEN_TEAM_CREATORS="$value"
  if [[ -n ${value//[[:blank:]]/} ]]; then
    [[ $out != *"$value"* ]] || fail "the Team creators '$value': the output holds the list"
    pass "the Team creators '$value': the output doesn't hold the list"
  fi
done
# A web-UI paste may leave a newline after an id (#865): the error says which blanks may surround one, without the list.
bad_release "the Team creators 'user_a' and a newline" "$creators_rule" WARDEN_TEAM_CREATORS=$'user_a\n'
assert_line "the Team creators 'user_a' and a newline: the error says which blanks" \
  "only ASCII spaces or tabs around an id (no newlines, CRs or other blanks)" "$(grep '::error::' <<<"$out")"
[[ $out != *user_a* ]] || fail "the Team creators 'user_a' and a newline: the output holds the id"
pass "the Team creators 'user_a' and a newline: the output holds no id"
for value in "" "user_2abc, user_e2e_ada" $'user_2abc\t,user_e2e_ada'; do
  run_check preview/demo WARDEN_TEAM_CREATORS="$value"
  assert_equal "the Team creators '$value': exit 0" 0 "$code"
  assert_equal "the Team creators '$value': deploys demo" "name=demo
configured=true" "$outputs"
done

# --- Who reads Feedback (#1712): optional, in the Team creators' form, never printed ---
operators_rule="WARDEN_OPERATORS must be Clerk user ids"
for value in user_a, owner@example.com org_2abc $'user_a\n'; do
  bad_release "the Operators ${value@Q}" "$operators_rule" WARDEN_OPERATORS="$value"
  [[ $out != *user_a* && $out != *owner@example.com* && $out != *org_2abc* ]] ||
    fail "the Operators ${value@Q}: the output holds the list"
  pass "the Operators ${value@Q}: the output doesn't hold the list"
done
for value in "" "user_2abc, user_e2e_edith"; do
  run_check preview/demo WARDEN_OPERATORS="$value"
  assert_equal "the Operators '$value': exit 0" 0 "$code"
  assert_equal "the Operators '$value': deploys demo" "name=demo
configured=true" "$outputs"
done

# --- The Total spending limit (#1710): optional, a dollar amount, as the deploy checks it ---
# The preview workflow passes its own variable, WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD, under this name.
spending_rule="WARDEN_TOTAL_SPENDING_LIMIT_USD must be a dollar amount"
for value in '$0.50' -1 0,50 half " 0.5"; do
  bad_release "the Total spending limit ${value@Q}" "$spending_rule" WARDEN_TOTAL_SPENDING_LIMIT_USD="$value"
done
for value in "" 0 0.01 2 12.50; do
  run_check preview/demo WARDEN_TOTAL_SPENDING_LIMIT_USD="$value"
  assert_equal "the Total spending limit '$value': exit 0" 0 "$code"
  assert_equal "the Total spending limit '$value': deploys demo" "name=demo
configured=true" "$outputs"
done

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
env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 bash --norc -c '[[ $1 =~ ^[0-9]$ ]]' _ "$arabic_one" ||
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
run_check preview/demo VITE_CLERK_PUBLISHABLE_KEY=pk_test_x WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden
assert_equal "a bad key and a lone release repo: exit 1" 1 "$code"
assert_equal "a bad key and a lone release repo: two errors" 2 "$(grep -c '::error::' <<<"$out")"
assert_line "a bad key and a lone release repo: one names the key" "VITE_CLERK_PUBLISHABLE_KEY" \
  "$(grep '::error::' <<<"$out")"
assert_line "a bad key and a lone release repo: one names the installation" \
  "set WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID too" "$(grep '::error::' <<<"$out")"
run_check preview/demo WARDEN_TEAM_CREATION_LIMIT=closed WARDEN_DISCORD_SERVER_ID=abc
assert_equal "a bad limit and a bad Discord server: exit 1" 1 "$code"
assert_line "a bad limit and a bad Discord server: the limit's error" \
  "::error::The preview can't deploy: $limit_rule" "$out"
assert_line "a bad limit and a bad Discord server: the Discord server's error" \
  "::error::The preview can't deploy: $server_rule" "$out"
assert_equal "a bad limit and a bad Discord server: no outputs" "" "$outputs"

# The Team creation settings are one set of checks (spec #562's merge of #732 and #900): the lib's
# team_creation_settings_problems holds the Team creators list too, first, so the deploy and this check each run it
# once, and no value is checked twice.
settings=$(WARDEN_TEAM_CREATORS=owner@example.com WARDEN_TEAM_CREATION_LIMIT=closed WARDEN_DISCORD_SERVER_ID=abc \
  bash --norc -c 'source "$1/scripts/lib/cloud-run.sh" && team_creation_settings_problems' _ "$root")
assert_equal "the Team creation settings' checks: three problems, one a line" 3 "$(wc -l <<<"$settings")"
assert_equal "the Team creation settings' checks: the Team creators list's first" "$creators_rule" \
  "$(head -n 1 <<<"$settings" | cut -c "1-${#creators_rule}")"
run_check preview/demo WARDEN_TEAM_CREATORS=owner@example.com WARDEN_TEAM_CREATION_LIMIT=closed \
  WARDEN_DISCORD_SERVER_ID=abc
assert_equal "a bad Team creators list, limit and Discord server: exit 1" 1 "$code"
assert_equal "a bad Team creators list, limit and Discord server: three errors, none twice" 3 \
  "$(grep -c '::error::' <<<"$out")"
assert_line "a bad Team creators list, limit and Discord server: the list's error" \
  "::error::The preview can't deploy: $creators_rule" "$out"

# Not configured: the form is checked only once the six are set, so the run stays green and deploys nothing.
run_check preview/demo GCP_PROJECT_ID= WARDEN_TEAM_CREATION_LIMIT=closed
assert_equal "without GCP_PROJECT_ID, a bad limit: exit 0" 0 "$code"
assert_line "without GCP_PROJECT_ID, a bad limit: the notice" "::notice::No preview deployed" "$out"
assert_equal "without GCP_PROJECT_ID, a bad limit: nothing deploys" "name=demo
configured=false" "$outputs"

echo "preview-check: all passed"
