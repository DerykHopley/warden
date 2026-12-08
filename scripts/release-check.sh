#!/usr/bin/env bash
# The release workflow's first job, before the full lane and the image build (#785): is the publishable key in the
# form the deploy checks?
#
# Usage: scripts/release-check.sh
# Env:   the five repository variables a release needs: GCP_PROJECT_ID, GCP_DEPLOY_SA, GCP_WIF_PROVIDER,
#        CLOUD_SQL_CONNECTION and VITE_CLERK_PUBLISHABLE_KEY.
#
# - With any of the five unset or empty, the release deploys nothing (the workflow's not-configured job names the
#   missing ones), so nothing is checked: exit 0, and the run stays green.
# - With all five set, a publishable key holding no Clerk Frontend API host (publishable_key_problem, from
#   scripts/lib/cloud-run.sh, the rule scripts/cloud-run-deploy.sh holds it to after the build) is an error naming the
#   variable and its rule, never the key: exit 1, so a malformed key costs no full lane and no build. The deploy still
#   checks it itself.
# The check runs in the C locale, through ascii_match, so it holds ASCII only, as the server's does.
set -euo pipefail

readonly VARIABLES=(GCP_PROJECT_ID GCP_DEPLOY_SA GCP_WIF_PROVIDER CLOUD_SQL_CONNECTION VITE_CLERK_PUBLISHABLE_KEY)
# The deploy's key check, publishable_key_problem, and the rule it names (#774).
# shellcheck source-path=SCRIPTDIR source=lib/cloud-run.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/cloud-run.sh"

for var in "${VARIABLES[@]}"; do
  [[ -n ${!var:-} ]] || exit 0
done

problem=$(publishable_key_problem)
if [[ -n $problem ]]; then
  echo "::error::The release can't deploy: $problem"
  exit 1
fi
