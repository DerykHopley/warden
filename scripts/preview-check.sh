#!/usr/bin/env bash
# The preview workflow's first step, before anything is built: is the branch's name a Cloud Run tag, and are the
# repository variables the deploy reads set, and are the values whose form the deploy checks in that form?
#
# Usage: scripts/preview-check.sh <branch>     (preview/<name>, as GitHub's github.ref_name gives it)
# Env:   GITHUB_OUTPUT (GitHub Actions sets it), the six repository variables below, and the optional Team creation
#        limit and Discord server, WARDEN_TEAM_CREATION_LIMIT and WARDEN_DISCORD_SERVER_ID.
#
# - A name that isn't 1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a
#   hyphen: an error naming the rule, exit 1. scripts/cloud-run-deploy.sh holds the name to the same rule.
# - Without GCP_PROJECT_ID or GCP_PREVIEW_DEPLOY_SA there's nowhere to deploy (a fork, or before scripts/gcp-setup.sh
#   has run): a notice naming every missing variable, configured=false, exit 0, so the run is green and deploys
#   nothing.
# - With those two but another missing: an error naming every missing one, exit 1, so a half-set-up repository fails
#   here rather than after the build.
# - With all six set, the deploy's own form checks, from scripts/lib/cloud-run.sh, before the build rather than after
#   it (#900): a Team creation limit other than discord or open (team_creation_limit_problem), or a Discord server
#   other than 17 to 20 digits (discord_server_id_problem), is an error naming the variable and its rule. Each problem
#   gets its error, then exit 1. The deploy still checks each itself.
# Writes name=<name> and configured=true|false to GITHUB_OUTPUT, only when it exits 0.
set -euo pipefail

readonly NAME_RULE="1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen"
readonly VARIABLES=(GCP_PROJECT_ID GCP_PREVIEW_DEPLOY_SA GCP_WIF_PROVIDER CLOUD_SQL_CONNECTION VITE_CLERK_PUBLISHABLE_KEY
  WARDEN_GITHUB_APP_CLIENT_ID)
# The deploy's Team creation limit and Discord server checks (#900).
# shellcheck source-path=SCRIPTDIR source=lib/cloud-run.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/cloud-run.sh"

name=${1#preview/}
if [[ ! $name =~ ^[a-z]([a-z0-9-]{0,18}[a-z0-9])?$ ]]; then
  echo "::error::The preview name '$name' must be $NAME_RULE"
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
  # The deploy's own form checks, with its messages: a bad value would otherwise fail only after the build.
  bad=false
  for check in team_creation_limit_problem discord_server_id_problem; do
    problem=$("$check")
    if [[ -n $problem ]]; then
      echo "::error::The preview can't deploy: $problem"
      bad=true
    fi
  done
  [[ $bad == false ]] || exit 1
fi

{
  echo "name=$name"
  echo "configured=$configured"
} >>"$GITHUB_OUTPUT"
