#!/usr/bin/env bash
# The preview workflow's first step, before anything is built: is the branch's name a Cloud Run tag, are the
# repository variables the deploy reads set, and are the values whose form the deploy checks in that form?
#
# Usage: scripts/preview-check.sh <branch>     (preview/<name>, as GitHub's github.ref_name gives it)
# Env:   GITHUB_OUTPUT (GitHub Actions sets it), the six repository variables below, Guard Local's optional
#        release pair, WARDEN_GUARD_LOCAL_RELEASE_REPO and WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID, the optional
#        WARDEN_TEAM_CREATORS, the optional Team creation limit and Discord server, WARDEN_TEAM_CREATION_LIMIT and
#        WARDEN_DISCORD_SERVER_ID, the optional WARDEN_OPERATORS, and the optional WARDEN_TOTAL_SPENDING_LIMIT_USD (the
#        workflow passes WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD as it, #1710).
#
# - A name that isn't 1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a
#   hyphen: an error naming the rule, exit 1. scripts/cloud-run-deploy.sh holds the name to the same rule.
# - Without GCP_PROJECT_ID or GCP_PREVIEW_DEPLOY_SA there's nowhere to deploy (a fork, or before scripts/gcp-setup.sh
#   has run): a notice naming every missing variable, configured=false, exit 0, so the run is green and deploys
#   nothing. No value's form is checked.
# - With those two but another missing: an error naming every missing one, exit 1, so a half-set-up repository fails
#   here rather than after the build.
# - With all six set, the deploy's own form checks, from scripts/lib/cloud-run.sh, before the build rather than after
#   it (#774, #900): a publishable key holding no Clerk Frontend API host (publishable_key_problem) is an error naming
#   the variable and its rule, never the key; Guard Local's pair set one alone, or either in another form, is an error
#   naming what to fix (guard_local_release_problem); among the Team creation settings
#   (team_creation_settings_problems), a Team creators list set in another form than Clerk user ids, comma-separated,
#   is an error naming the variable and its rule, never the list (#732), and so is a Team creation limit other than
#   discord or open, or a Discord server other than 17 to 20 digits (#900); an Operators list in another form than the
#   Team creators' is an error the same way, never the list (operators_problem, #1712); a Total spending limit that
#   isn't a dollar amount is an error naming the variable and its rule (total_spending_limit_problem, #1710). Each
#   problem gets its error, then exit 1. The deploy still checks each itself.
# Every check on a value runs in the C locale, through ascii_match, so it holds ASCII only, as the server's do.
# Writes name=<name> and configured=true|false to GITHUB_OUTPUT, only when it exits 0.
set -euo pipefail

readonly VARIABLES=(GCP_PROJECT_ID GCP_PREVIEW_DEPLOY_SA GCP_WIF_PROVIDER CLOUD_SQL_CONNECTION VITE_CLERK_PUBLISHABLE_KEY
  WARDEN_GITHUB_APP_CLIENT_ID)
# The preview name's rule, PREVIEW_NAME_PATTERN, and ascii_match, which checks it in the C locale whatever the
# caller's, so it holds ASCII only, as Cloud Run's tags do (#744); and the deploy's key, Guard Local, Team creators and
# Team creation settings checks (#774, #732, #900).
# shellcheck source-path=SCRIPTDIR source=lib/cloud-run.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/cloud-run.sh"

name=${1#preview/}
if ! ascii_match "$name" "$PREVIEW_NAME_PATTERN"; then
  echo "::error::The preview name '$name' must be $PREVIEW_NAME_RULE"
  exit 1
fi

missing=()
for var in "${VARIABLES[@]}"; do
  [[ -n ${!var:-} ]] || missing+=("$var")
done
list=$(
  IFS=,
  echo "${missing[*]}"
)
list=${list//,/, }

configured=true
if [[ -z ${GCP_PROJECT_ID:-} || -z ${GCP_PREVIEW_DEPLOY_SA:-} ]]; then
  echo "::notice::No preview deployed: the repository variables $list aren't set (scripts/gcp-setup.sh sets them)"
  configured=false
elif [[ ${#missing[@]} -gt 0 ]]; then
  echo "::error::The preview can't deploy: the repository variables $list aren't set (scripts/gcp-setup.sh sets them)"
  exit 1
else
  # The deploy's own form checks, with its messages: a bad value would otherwise fail only after the build. A check
  # may print several problems, one per line.
  bad=false
  for check in publishable_key_problem guard_local_release_problem team_creation_settings_problems \
    operators_problem total_spending_limit_problem; do
    problems=$("$check")
    if [[ -n $problems ]]; then
      while IFS= read -r problem; do
        echo "::error::The preview can't deploy: $problem"
      done <<<"$problems"
      bad=true
    fi
  done
  [[ $bad == false ]] || exit 1
fi

{
  echo "name=$name"
  echo "configured=$configured"
} >>"$GITHUB_OUTPUT"
