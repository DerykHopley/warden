#!/usr/bin/env bash
# The release workflow's first job (scripts/release-check.sh, #785): with the five repository variables a release needs
# set, a publishable key that holds no Clerk Frontend API host fails the run before the full lane and the image build,
# by the deploy's own rule (publishable_key_ok); with any of the five unset, the release deploys nothing, so the check
# passes and the run stays green. Then the wiring: the full lane waits on this check. Stops at the first failed
# assertion, exiting 1.
# Run from anywhere: scripts/test/release-check.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
check="$root/scripts/release-check.sh"
workflow="$root/.github/workflows/release.yml"
# A valid publishable key, unpadded as Clerk issues it: base64 of ci-placeholder.clerk.accounts.dev$.
publishable=pk_test_Y2ktcGxhY2Vob2xkZXIuY2xlcmsuYWNjb3VudHMuZGV2JA
clerk_rule="pk_test_ or pk_live_, then base64 of <host>\$ (the key as Clerk's dashboard gives it)"
readonly VARIABLES=(GCP_PROJECT_ID GCP_DEPLOY_SA GCP_WIF_PROVIDER CLOUD_SQL_CONNECTION VITE_CLERK_PUBLISHABLE_KEY)

# shellcheck source-path=SCRIPTDIR source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"
# shellcheck source-path=SCRIPTDIR source=lib/locale.sh
source "$root/scripts/test/lib/locale.sh"

[[ -x $check ]] || fail "scripts/release-check.sh exists and is executable"
pass "scripts/release-check.sh exists and is executable"

# run_check [VAR=value...]: the check with all five variables set, less any given empty. Output in $out, exit code
# in $code.
run_check() {
  set +e
  out=$(env -i PATH=/usr/bin:/bin GCP_PROJECT_ID=test-project \
    GCP_DEPLOY_SA=warden-deploy@test-project.iam.gserviceaccount.com \
    GCP_WIF_PROVIDER=projects/1/locations/global/workloadIdentityPools/github/providers/warden \
    CLOUD_SQL_CONNECTION=test-project:europe-west1:test-db VITE_CLERK_PUBLISHABLE_KEY="$publishable" \
    "$@" bash "$check" 2>&1)
  code=$?
  set -e
}

run_check
assert_equal "a valid key with every variable set: exit 0" 0 "$code"
assert_no_line "a valid key with every variable set: no error" "::error::" "$out"
run_check VITE_CLERK_PUBLISHABLE_KEY="pk_live_$(printf '%s' 'ci-placeholder.clerk.accounts.dev$' | base64 -w0)"
assert_equal "a padded pk_live_ key: exit 0" 0 "$code"

# b64 <text>: the text in unpadded base64, as Clerk issues a key.
b64() { printf '%s' "$1" | base64 -w0 | tr -d '='; }
# bad_key <what> <key> [VAR=value...]: with every variable set, that key fails the run with an error naming the
# variable and the rule, never the key.
bad_key() {
  local what=$1 key=$2
  shift 2
  run_check VITE_CLERK_PUBLISHABLE_KEY="$key" "$@"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: an error naming the variable" "::error::The release can't deploy: VITE_CLERK_PUBLISHABLE_KEY" \
    "$out"
  assert_line "$what: the error names the rule" "$clerk_rule" "$(grep '::error::' <<<"$out")"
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
# In the C locale whatever the caller's: under en_US.UTF-8, bash's [a-z] matches é.
assert_locale_widens_ranges
bad_key "under $locale, a key whose base64 part holds é" "pk_test_é${publishable#pk_test_}" LANG=$locale
bad_key "under $locale, a key of the host clérk.example.com" "pk_test_$(b64 'clérk.example.com$')" LANG=$locale

# Not configured: with any of the five unset, the release deploys nothing (the workflow's not-configured job names the
# missing ones), so no form is checked and the run stays green.
for var in "${VARIABLES[@]}"; do
  [[ $var == VITE_CLERK_PUBLISHABLE_KEY ]] && continue
  run_check "$var=" VITE_CLERK_PUBLISHABLE_KEY=pk_test_x
  assert_equal "without $var, a malformed key: exit 0" 0 "$code"
  assert_no_line "without $var, a malformed key: no error" "::error::" "$out"
done
run_check VITE_CLERK_PUBLISHABLE_KEY=
assert_equal "without the publishable key: exit 0" 0 "$code"
assert_no_line "without the publishable key: no error" "::error::" "$out"

# --- The wiring in release.yml: the check runs first, and the full lane (and so the build) waits on it ---
# job <id>: the job's lines in release.yml, from its id to the next job's.
job() { awk -v id="  $1:" '$0 == id { on = 1; print; next } on && /^  [^ #]/ { exit } on' "$workflow"; }
check_job=$(job check)
[[ -n $check_job ]] || fail "release.yml has a check job"
pass "release.yml has a check job"
assert_line "the check job runs scripts/release-check.sh" "run: scripts/release-check.sh" "$check_job"
for var in "${VARIABLES[@]}"; do
  assert_line "the check job passes $var" "$var: \${{ vars.$var }}" "$check_job"
done
assert_no_line "the check job has no job-level if (a skipped check would skip the full lane)" "    if:" "$check_job"
assert_line "the full lane needs the check" "    needs: check" "$(job full-lane)"
assert_line "the deploy needs the full lane" "    needs: full-lane" "$(job deploy)"

echo "release-check: all passed"
