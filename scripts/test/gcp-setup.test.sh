#!/usr/bin/env bash
# The Google Cloud setup script: its dry run (asserting on the gcloud commands it prints), then real runs against a
# fake gcloud, a stub cloud-sql-proxy and a node that stubs only the roles script, so nothing reaches Google or a
# database and no credentials are needed. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/gcp-setup.test.sh
set -euo pipefail

# Only what each case sets reaches the script, and never this machine's application-default credentials.
unset DRY_RUN WARDEN_GITHUB_REPO WARDEN_GITHUB_REPO_ID GOOGLE_APPLICATION_CREDENTIALS CLOUDSDK_CONFIG \
  GOOGLE_CLOUD_QUOTA_PROJECT CSQL_PROXY_QUOTA_PROJECT

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
setup="$root/scripts/gcp-setup.sh"
project=test-project
instance=test-db
repo=example-owner/example-repo
repo_id=987654321
usage="usage: [DRY_RUN=1] scripts/gcp-setup.sh <project-id> <instance>"
real_node=$(command -v node)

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

# assert_line <what> <fixed string> [text]: some line of the text (the dry run's output by default) contains it.
assert_line() {
  grep -qF -- "$2" <<<"${3-$output}" || fail "$1: no line contains: $2"
  pass "$1"
}

# assert_no_line <what> <fixed string> [text]
assert_no_line() {
  if grep -qF -- "$2" <<<"${3-$output}"; then fail "$1: a line contains: $2"; fi
  pass "$1"
}

# line_of <fixed string>: the number of the first line of the dry run's output that is exactly it; fails when none is.
line_of() {
  local found
  found=$(grep -nxF -- "$1" <<<"$output") || fail "no line is exactly: $1"
  head -1 <<<"$found" | cut -d: -f1
}

# capture <command...>: its output (stdout and stderr) in $out, its exit code in $code.
capture() {
  set +e
  out=$("$@" 2>&1)
  code=$?
  set -e
}

# The setup script with the repository variables set, plus any VAR=value given before the arguments.
setup_with() { env WARDEN_GITHUB_REPO="$repo" WARDEN_GITHUB_REPO_ID="$repo_id" "$@"; }

output=$(setup_with DRY_RUN=1 "$setup" "$project" "$instance")

# Every IAM binding granted to a service account, one per line as "<kind> <resource> <role>", sorted.
bindings_to() {
  local member="--member=serviceAccount:$1@$project.iam.gserviceaccount.com"
  grep -F -- 'add-iam-policy-binding' <<<"$output" | grep -F -- "$member" | awk '{
    for (i = 1; i <= NF; i++) {
      if ($i == "add-iam-policy-binding") target = $(i + 1)
      if ($i ~ /^--role=/) role = substr($i, 8)
    }
    print $2, target, role
  }' | sort
}

# The write app's two secrets (#334): only the two services read them, so Fix PRs open from the service alone. No
# Scan Job reads either: Scans stay read-only.
write_secrets="warden-github-write-app-client-secret warden-github-write-app-private-key"
# The Judge's three keys (#482), made by hand: the Scan Jobs call OpenRouter and trace to Langfuse with them, and so
# do the services, for Ask Warden (#1135).
judge_secrets="warden-openrouter-api-key warden-langfuse-public-key warden-langfuse-secret-key"
# assert_write_secrets_services_only <label> <text>: in the text (a dry run's output, or a real run's recorded calls),
# each write-app secret is granted to warden-run and warden-preview-run, and to no other account.
assert_write_secrets_services_only() {
  local secret account
  for secret in $write_secrets; do
    assert_equal "$1: only warden-run and warden-preview-run are granted $secret" \
      "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com" \
      "$(grep -F "add-iam-policy-binding $secret " <<<"$2" | grep -o -- '--member=[^ ]*' | sort)"
    for account in warden-scan warden-preview-scan; do
      assert_no_line "$1: $account isn't granted $secret" \
        "add-iam-policy-binding $secret --member=serviceAccount:$account@" "$2"
    done
  done
}

assert_equal "warden-run gets Cloud SQL client, twelve secrets (the Judge's three among them) and the Scan Job's executor with overrides, nothing else" \
  "projects $project roles/cloudsql.client
run warden-scan roles/run.jobsExecutorWithOverrides
secrets warden-clerk-jwt-key roles/secretmanager.secretAccessor
secrets warden-clerk-secret roles/secretmanager.secretAccessor
secrets warden-db-app-password roles/secretmanager.secretAccessor
secrets warden-github-app-client-secret roles/secretmanager.secretAccessor
secrets warden-github-app-private-key roles/secretmanager.secretAccessor
secrets warden-github-write-app-client-secret roles/secretmanager.secretAccessor
secrets warden-github-write-app-private-key roles/secretmanager.secretAccessor
secrets warden-langfuse-public-key roles/secretmanager.secretAccessor
secrets warden-langfuse-secret-key roles/secretmanager.secretAccessor
secrets warden-openrouter-api-key roles/secretmanager.secretAccessor
secrets warden-profile-secrets-key roles/secretmanager.secretAccessor
secrets warden-pseudonym-key roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-run)"
# The profile secrets keys (#807): the live service seals Laptop profiles' Application keys with the live key, a
# preview with its own, and nothing else reads either.
assert_equal "only warden-run reads warden-profile-secrets-key" \
  "--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-profile-secrets-key " <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
assert_equal "only warden-preview-run reads warden-preview-profile-secrets-key" \
  "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-preview-profile-secrets-key " <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
# The pseudonym keys (#185): the live service reads the live key, a preview its own, and nothing else reads either.
assert_equal "only warden-run reads warden-pseudonym-key" \
  "--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-pseudonym-key " <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
assert_equal "only warden-preview-run reads warden-preview-pseudonym-key" \
  "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-preview-pseudonym-key " <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
assert_write_secrets_services_only "a dry run" "$output"
assert_equal "a dry run prints the write app's steps under one note that they need both its secrets" \
  "# DRY_RUN: the write app's replication, grants and variable line below print as they would when both of the write app's secrets exist" \
  "$(grep -F "when both of the write app's secrets exist" <<<"$output")"
# The GitHub app's two secrets (#151, #188): each service reads both; each Scan Job reads the private key alone, so
# it can read repos but never sign anyone in. A preview shares the live read-only app (#275).
assert_equal "only warden-run and warden-preview-run read warden-github-app-client-secret" \
  "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-github-app-client-secret " <<<"$output" | grep -o -- '--member=[^ ]*' |
    sort)"
assert_equal "only the two services and the two Scan Jobs' accounts read warden-github-app-private-key" \
  "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com" \
  "$(grep -F "add-iam-policy-binding warden-github-app-private-key " <<<"$output" | grep -o -- '--member=[^ ]*' |
    sort)"
assert_equal "executor with overrides: warden-run and warden-daily on warden-scan, warden-preview-run on warden-scan-preview, no other" \
  "gcloud run jobs add-iam-policy-binding warden-scan --region=europe-west1 --member=serviceAccount:warden-run@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides --project=$project
gcloud run jobs add-iam-policy-binding warden-scan --region=europe-west1 --member=serviceAccount:warden-daily@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides --project=$project
gcloud run jobs add-iam-policy-binding warden-scan-preview --region=europe-west1 --member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides --project=$project" \
  "$(grep -F 'roles/run.jobsExecutorWithOverrides' <<<"$output")"

# The Scan Job (ADR 0009): it lists no Teams, so it reads the app password, never the admin one; and the GitHub app's
# private key, never its client secret. A Judge run (#482) calls OpenRouter and traces to Langfuse with the three
# Judge keys.
assert_equal "warden-scan gets Cloud SQL client, the app password, the GitHub app's private key and the Judge's keys, nothing else" \
  "projects $project roles/cloudsql.client
secrets warden-db-app-password roles/secretmanager.secretAccessor
secrets warden-github-app-private-key roles/secretmanager.secretAccessor
secrets warden-langfuse-public-key roles/secretmanager.secretAccessor
secrets warden-langfuse-secret-key roles/secretmanager.secretAccessor
secrets warden-openrouter-api-key roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-scan)"
# The Judge's keys (#482): the two Scan Jobs' accounts, and the two services' for Ask Warden (#1135). No other account:
# the daily Job starts Judge runs as warden-scan, and no migration or deploy account calls a model.
for secret in $judge_secrets; do
  assert_equal "only warden-scan, warden-preview-scan, warden-run and warden-preview-run read $secret" \
    "--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com" \
    "$(grep -F "add-iam-policy-binding $secret " <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
done
assert_line "it makes the warden-scan service account" \
  "gcloud iam service-accounts create warden-scan '--display-name=Warden: warden-scan' --project=$project"
assert_line "the Scan Job runs as warden-scan, with Google's placeholder job image, in europe-west1" \
  "gcloud run jobs create warden-scan --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-scan@$project.iam.gserviceaccount.com --project=$project"
scan_job_line=$(line_of "gcloud run jobs create warden-scan --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-scan@$project.iam.gserviceaccount.com --project=$project")
scan_binding_line=$(grep -nF 'add-iam-policy-binding warden-scan ' <<<"$output" | head -1 | cut -d: -f1)
[[ $scan_job_line -lt $scan_binding_line ]] || fail "the Scan Job's binding is printed before the Job"
pass "the Scan Job's binding is printed after the Job"

assert_equal "warden-migrate gets Cloud SQL client and the app and migrate passwords, nothing else" \
  "projects $project roles/cloudsql.client
secrets warden-db-app-password roles/secretmanager.secretAccessor
secrets warden-db-migrate-password roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-migrate)"

assert_equal "warden-deploy gets run.developer, the warden repository's writer, and acts as run, migrate, daily and scan only" \
  "artifacts warden roles/artifactregistry.writer
iam warden-daily@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
iam warden-migrate@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
iam warden-run@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
iam warden-scan@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
projects $project roles/run.developer" \
  "$(bindings_to warden-deploy)"

# Guard's daily step (#499) starts a Judge run for each missed Agent session as an execution of the live Scan Job,
# with the session's id and Team as an override: executor with overrides on warden-scan alone, never a preview Job, and
# no model or Langfuse key, which the run reads as warden-scan.
assert_equal "warden-daily gets Cloud SQL client, the app and admin passwords and executor with overrides on warden-scan, nothing else" \
  "projects $project roles/cloudsql.client
run warden-scan roles/run.jobsExecutorWithOverrides
secrets warden-db-admin-password roles/secretmanager.secretAccessor
secrets warden-db-app-password roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-daily)"
assert_equal "warden-daily binds on no preview Job" "" \
  "$(grep -F -- "--member=serviceAccount:warden-daily@" <<<"$output" | grep -E 'preview' || true)"
assert_line "it makes the warden-daily service account" \
  "gcloud iam service-accounts create warden-daily '--display-name=Warden: warden-daily' --project=$project"
assert_equal "only warden-daily reads the admin password" \
  "--member=serviceAccount:warden-daily@$project.iam.gserviceaccount.com" \
  "$(grep -F 'add-iam-policy-binding warden-db-admin-password' <<<"$output" | grep -o -- '--member=[^ ]*')"

assert_equal "warden-preview-run gets Cloud SQL client, the preview app password, the Clerk and GitHub app secrets, the Judge's three, the preview pseudonym and profile secrets keys and the preview Scan Job's executor with overrides, nothing else" \
  "projects $project roles/cloudsql.client
run warden-scan-preview roles/run.jobsExecutorWithOverrides
secrets warden-clerk-jwt-key roles/secretmanager.secretAccessor
secrets warden-clerk-secret roles/secretmanager.secretAccessor
secrets warden-db-preview-app-password roles/secretmanager.secretAccessor
secrets warden-github-app-client-secret roles/secretmanager.secretAccessor
secrets warden-github-app-private-key roles/secretmanager.secretAccessor
secrets warden-github-write-app-client-secret roles/secretmanager.secretAccessor
secrets warden-github-write-app-private-key roles/secretmanager.secretAccessor
secrets warden-langfuse-public-key roles/secretmanager.secretAccessor
secrets warden-langfuse-secret-key roles/secretmanager.secretAccessor
secrets warden-openrouter-api-key roles/secretmanager.secretAccessor
secrets warden-preview-profile-secrets-key roles/secretmanager.secretAccessor
secrets warden-preview-pseudonym-key roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-preview-run)"

# The preview Scan Job (#275): the live one's twin on the preview database, as its own account.
assert_equal "warden-preview-scan gets Cloud SQL client, the preview app password, the GitHub app's private key and the Judge's keys, nothing else" \
  "projects $project roles/cloudsql.client
secrets warden-db-preview-app-password roles/secretmanager.secretAccessor
secrets warden-github-app-private-key roles/secretmanager.secretAccessor
secrets warden-langfuse-public-key roles/secretmanager.secretAccessor
secrets warden-langfuse-secret-key roles/secretmanager.secretAccessor
secrets warden-openrouter-api-key roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-preview-scan)"
assert_line "it makes the warden-preview-scan service account" \
  "gcloud iam service-accounts create warden-preview-scan '--display-name=Warden: warden-preview-scan' --project=$project"
preview_scan_job="gcloud run jobs create warden-scan-preview --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-preview-scan@$project.iam.gserviceaccount.com --project=$project"
assert_line "the preview Scan Job runs as warden-preview-scan, with Google's placeholder job image, in europe-west1" \
  "$preview_scan_job"
preview_scan_job_line=$(line_of "$preview_scan_job")
preview_scan_binding_line=$(grep -nF 'add-iam-policy-binding warden-scan-preview ' <<<"$output" | head -1 | cut -d: -f1)
[[ $preview_scan_job_line -lt $preview_scan_binding_line ]] || fail "the preview Scan Job's binding is printed before the Job"
pass "the preview Scan Job's bindings are printed after the Job"
assert_equal "the preview Scan Job's only members are warden-preview-run and warden-preview-deploy" \
  "--member=serviceAccount:warden-preview-deploy@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com" \
  "$(grep -F 'add-iam-policy-binding warden-scan-preview ' <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"
assert_equal "the live Scan Job's only members are warden-run and warden-daily (#499)" \
  "--member=serviceAccount:warden-daily@$project.iam.gserviceaccount.com
--member=serviceAccount:warden-run@$project.iam.gserviceaccount.com" \
  "$(grep -F 'add-iam-policy-binding warden-scan ' <<<"$output" | grep -o -- '--member=[^ ]*' | sort)"

assert_equal "warden-preview-migrate gets Cloud SQL client and the preview migrate password, nothing else" \
  "projects $project roles/cloudsql.client
secrets warden-db-preview-migrate-password roles/secretmanager.secretAccessor" \
  "$(bindings_to warden-preview-migrate)"

# No project-level role, nothing on the live accounts, service or repository, and no secret.
assert_equal "warden-preview-deploy gets run.developer on the preview service and job, the preview repository's writer, and acts as the preview accounts only" \
  "artifacts warden-preview roles/artifactregistry.writer
iam warden-preview-migrate@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
iam warden-preview-run@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
iam warden-preview-scan@$project.iam.gserviceaccount.com roles/iam.serviceAccountUser
run warden-migrate-preview roles/run.developer
run warden-preview roles/run.developer
run warden-scan-preview roles/run.developer" \
  "$(bindings_to warden-preview-deploy)"
assert_line "warden-preview-deploy's run.developer is on the warden-preview service" \
  "gcloud run services add-iam-policy-binding warden-preview --region=europe-west1 --member=serviceAccount:warden-preview-deploy@$project.iam.gserviceaccount.com --role=roles/run.developer"
assert_line "warden-preview-deploy's run.developer is on the warden-migrate-preview job" \
  "gcloud run jobs add-iam-policy-binding warden-migrate-preview --region=europe-west1 --member=serviceAccount:warden-preview-deploy@$project.iam.gserviceaccount.com --role=roles/run.developer"

assert_no_line "no service account gets the postgres password" "add-iam-policy-binding warden-db-password"
for account in warden-run warden-migrate warden-deploy warden-daily warden-scan; do
  assert_no_line "$account gets nothing preview" "preview" "$(bindings_to "$account")"
done

assert_line "the repository binding is on the warden repository in europe-west1" \
  "gcloud artifacts repositories add-iam-policy-binding warden --location=europe-west1"

assert_no_line "no service account key is made" "keys create"

# The Workload Identity provider: the repository by its numeric id, pushed or dispatched, on main or preview/* only.
provider=$(grep -F 'providers create-oidc' <<<"$output")
assert_equal "the provider admits only the repository's pushes and dispatches on main and preview/*" \
  "'--attribute-condition=assertion.repository_id == \"$repo_id\" && assertion.event_name in [\"push\", \"workflow_dispatch\"] && (assertion.ref == \"refs/heads/main\" || assertion.ref.startsWith(\"refs/heads/preview/\"))'" \
  "$(grep -o "'--attribute-condition=[^']*'" <<<"$provider" || true)"
# google.subject may be at most 127 characters: the run, not the branch, whose name has no such bound.
# attribute.deploy carries the repository id beside the branch kind, so a token from another repository (through
# another provider in the pool) can never match a binding.
assert_equal "the subject is the repository and the run, and the mapping carries the repository and branch kind" \
  "'--attribute-mapping=google.subject=assertion.repository_id + \":\" + assertion.run_id + \":\" + assertion.run_attempt,attribute.repository_id=assertion.repository_id,attribute.ref=assertion.ref,attribute.event_name=assertion.event_name,attribute.deploy=assertion.repository_id + \":\" + (assertion.ref == \"refs/heads/main\" ? \"main\" : (assertion.ref.startsWith(\"refs/heads/preview/\") ? \"preview\" : \"other\"))'" \
  "$(grep -o "'--attribute-mapping=[^']*'" <<<"$provider" || true)"
pool_set="principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github"
assert_equal "only this repository's main tokens may act as warden-deploy, and only its preview/* tokens as warden-preview-deploy" \
  "warden-deploy@$project.iam.gserviceaccount.com --member=$pool_set/attribute.deploy/$repo_id:main
warden-preview-deploy@$project.iam.gserviceaccount.com --member=$pool_set/attribute.deploy/$repo_id:preview" \
  "$(grep -F 'roles/iam.workloadIdentityUser' <<<"$output" | awk '{
    for (i = 1; i <= NF; i++) {
      if ($i == "add-iam-policy-binding") account = $(i + 1)
      if ($i ~ /^--member=/) member = $i
    }
    print account, member
  }' | sort)"
assert_no_line "no binding admits the whole repository" "attribute.repository_id/"
assert_line "the repository is named from WARDEN_GITHUB_REPO" "# GitHub repository: $repo (id $repo_id)"

assert_line "authorized networks are cleared, connectors are required, and only encrypted connections are taken" \
  "gcloud sql instances patch $instance --clear-authorized-networks --connector-enforcement=REQUIRED --ssl-mode=ENCRYPTED_ONLY --project=$project"
assert_line "7 backups are kept, with 6 days of recovery logs (fewer than the backups, as Cloud SQL's docs say)" \
  "--retained-backups-count=7 --enable-point-in-time-recovery --retained-transaction-log-days=6"
assert_line "it warns that turning on point-in-time recovery restarts the instance" \
  "restarts $instance"

assert_line "it creates the warden database" "gcloud sql databases create warden --instance=$instance"
assert_line "it creates the warden_preview database" \
  "gcloud sql databases create warden_preview --instance=$instance"

assert_line "the _Default log bucket keeps 30 days" \
  "gcloud logging buckets update _Default --location=global --retention-days=30"

# Data Access logs: only Secret Manager's reads, merged into the project's policy by with_secret_reads_logged.
assert_equal "the only Data Access logs turned on are Secret Manager's reads" \
  "# auditConfigs gains: secretmanager.googleapis.com DATA_READ" \
  "$(grep -F 'DATA_READ' <<<"$output")"
assert_line "the edited policy is written back" "gcloud projects set-iam-policy $project"

generated="warden-db-app-password warden-db-migrate-password warden-db-preview-app-password warden-db-preview-migrate-password warden-db-admin-password warden-pseudonym-key warden-preview-pseudonym-key warden-profile-secrets-key warden-preview-profile-secrets-key"
for secret in $generated; do
  assert_line "$secret is made from a random value piped in, in europe-west1 only" \
    "<random value> | gcloud secrets create $secret --replication-policy=user-managed --locations=europe-west1 --data-file=- --project=$project"
done
for secret in warden-db-password warden-clerk-secret warden-clerk-publishable warden-clerk-jwt-key \
  warden-github-app-client-secret warden-github-app-private-key $judge_secrets $write_secrets $generated; do
  assert_line "$secret's replication is printed" \
    "gcloud secrets describe $secret '--format=yaml(name,replication)' --project=$project"
done
# The note over that list says what docs/data.md's Secret Manager row says (#340): the four made by hand outside the
# GitHub apps use automatic replication; the rest are user-managed, in europe-west1 only.
assert_equal "the replication note names the four automatic secrets and the rest as user-managed in europe-west1" \
  "# Each secret's replication: warden-db-password, warden-clerk-secret, warden-clerk-publishable and warden-clerk-jwt-key use automatic replication (made by hand); every other one should be user-managed, in europe-west1 only" \
  "$(grep -F "Each secret's replication" <<<"$output")"

# The roles step: from this machine, as postgres, through the proxy, once per set on its own database.
assert_line "the roles step starts the Cloud SQL Auth Proxy on a free local port" \
  "cloud-sql-proxy --quiet --address=127.0.0.1 --port=LOCAL_PORT $project:europe-west1:$instance &"
assert_line "the live roles run on warden as postgres, with placeholders for the passwords, the admin one included" \
  "WARDEN_DATABASE_ROLES=live PGHOST=127.0.0.1 PGPORT=LOCAL_PORT PGUSER=postgres PGDATABASE=warden PGPASSWORD=<from warden-db-password> WARDEN_APP_PASSWORD=<from warden-db-app-password> WARDEN_MIGRATE_PASSWORD=<from warden-db-migrate-password> WARDEN_ADMIN_PASSWORD=<from warden-db-admin-password> node server/src/roles.ts"
assert_line "the preview roles run on warden_preview as postgres, with the preview passwords' placeholders and no admin password" \
  "WARDEN_DATABASE_ROLES=preview PGHOST=127.0.0.1 PGPORT=LOCAL_PORT PGUSER=postgres PGDATABASE=warden_preview PGPASSWORD=<from warden-db-password> WARDEN_APP_PASSWORD=<from warden-db-preview-app-password> WARDEN_MIGRATE_PASSWORD=<from warden-db-preview-migrate-password> node server/src/roles.ts"

assert_line "it makes the warden-preview repository in europe-west1" \
  "gcloud artifacts repositories create warden-preview --repository-format=docker --location=europe-west1 --project=$project"
assert_line "the service runs as warden-run, public, at most 2 instances" \
  "gcloud run deploy warden --image=us-docker.pkg.dev/cloudrun/container/hello --region=europe-west1 --service-account=warden-run@$project.iam.gserviceaccount.com --allow-unauthenticated --max-instances=2 --project=$project"
assert_line "the preview service runs as warden-preview-run, public, at most 1 instance" \
  "gcloud run deploy warden-preview --image=us-docker.pkg.dev/cloudrun/container/hello --region=europe-west1 --service-account=warden-preview-run@$project.iam.gserviceaccount.com --allow-unauthenticated --max-instances=1 --project=$project"
assert_line "the preview migration job runs as warden-preview-migrate, with Google's placeholder job image" \
  "gcloud run jobs create warden-migrate-preview --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-preview-migrate@$project.iam.gserviceaccount.com --project=$project"

# The daily Job and its Cloud Scheduler trigger (ADR 0009): Scheduler runs as warden-scheduler, which may start that
# one Job and nothing else.
assert_equal "the APIs turned on include Cloud Scheduler's" \
  "gcloud services enable run.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com artifactregistry.googleapis.com iam.googleapis.com sts.googleapis.com iamcredentials.googleapis.com cloudscheduler.googleapis.com --project=$project" \
  "$(grep -F 'gcloud services enable' <<<"$output")"
assert_line "it makes the warden-scheduler service account" \
  "gcloud iam service-accounts create warden-scheduler '--display-name=Warden: warden-scheduler' --project=$project"
assert_equal "warden-scheduler may start warden-daily-expiry, nothing else" \
  "run warden-daily-expiry roles/run.invoker" \
  "$(bindings_to warden-scheduler)"
assert_no_line "no one may act as warden-scheduler" \
  "gcloud iam service-accounts add-iam-policy-binding warden-scheduler@"
daily_job="gcloud run jobs create warden-daily-expiry --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-daily@$project.iam.gserviceaccount.com --project=$project"
assert_line "the daily Job runs as warden-daily, with Google's placeholder job image, in europe-west1" "$daily_job"
daily_binding="gcloud run jobs add-iam-policy-binding warden-daily-expiry --region=europe-west1 --member=serviceAccount:warden-scheduler@$project.iam.gserviceaccount.com --role=roles/run.invoker --project=$project"
assert_equal "the daily Job's one binding is warden-scheduler's run.invoker" "$daily_binding" \
  "$(grep -F 'add-iam-policy-binding warden-daily-expiry' <<<"$output")"
daily_trigger="gcloud scheduler jobs create http warden-daily-expiry --location=europe-west1 '--schedule=0 4 * * *' --time-zone=Etc/UTC --uri=https://run.googleapis.com/v2/projects/$project/locations/europe-west1/jobs/warden-daily-expiry:run --http-method=POST --oauth-service-account-email=warden-scheduler@$project.iam.gserviceaccount.com --project=$project"
assert_line "the Scheduler job POSTs to the daily Job's :run daily at 04:00 UTC, with an OAuth token as warden-scheduler" \
  "$daily_trigger"
# Assigned one at a time, so a line_of that fails stops the test (set -e) rather than comparing an empty number.
job_line=$(line_of "$daily_job")
binding_line=$(line_of "$daily_binding")
trigger_line=$(line_of "$daily_trigger")
[[ $job_line -lt $binding_line && $binding_line -lt $trigger_line ]] ||
  fail "the Scheduler job isn't printed after the daily Job and its binding"
pass "the Scheduler job is printed after the daily Job and its binding"

variables=$(grep -E '^gh variable set' <<<"$output" | awk '{ print $4 }' | sort)
assert_equal "a gh variable line for each of the nine variables" \
  "CLOUD_SQL_CONNECTION
GCP_DEPLOY_SA
GCP_PREVIEW_DEPLOY_SA
GCP_PROJECT_ID
GCP_WIF_PROVIDER
VITE_CLERK_PUBLISHABLE_KEY
WARDEN_GITHUB_APP_CLIENT_ID
WARDEN_GITHUB_WRITE_APP_CLIENT_ID
WARDEN_JUDGE_KEYS" \
  "$variables"
# The Judge's three secrets exist once preflight passes, so the line that lets a deploy pin them is printed (#482).
assert_line "the Judge's keys variable switches them on for the Scan Jobs and the services" \
  "gh variable set WARDEN_JUDGE_KEYS --body on --repo $repo"
write_variable="gh variable set WARDEN_GITHUB_WRITE_APP_CLIENT_ID --body \"\$(secret-tool lookup service warden-github-write-app-client-id)\" --repo $repo"
assert_equal "the write app's client id is read from the keyring when the line is pasted" \
  "$write_variable" "$(grep -F 'gh variable set WARDEN_GITHUB_WRITE_APP_CLIENT_ID ' <<<"$output")"
read_variable_line=$(line_of "gh variable set WARDEN_GITHUB_APP_CLIENT_ID --body \"\$(secret-tool lookup service warden-github-app-client-id)\" --repo $repo")
write_variable_line=$(line_of "$write_variable")
[[ $read_variable_line -lt $write_variable_line ]] || fail "the write app's variable line is printed before the read-only app's"
pass "the write app's variable line is printed after the read-only app's"
assert_line "the deploy account variable names warden-deploy" \
  "gh variable set GCP_DEPLOY_SA --body warden-deploy@$project.iam.gserviceaccount.com --repo $repo"
assert_line "the preview deploy account variable names warden-preview-deploy" \
  "gh variable set GCP_PREVIEW_DEPLOY_SA --body warden-preview-deploy@$project.iam.gserviceaccount.com --repo $repo"
assert_line "the connection variable names the instance" \
  "gh variable set CLOUD_SQL_CONNECTION --body $project:europe-west1:$instance --repo $repo"
assert_line "the publishable key is read from the keyring when the line is pasted, not by the script" \
  "gh variable set VITE_CLERK_PUBLISHABLE_KEY --body \"\$(secret-tool lookup service warden-clerk-publishable)\" --repo $repo"
# GitHub refuses a variable name that starts with GITHUB_, so the repository variable is WARDEN_GITHUB_APP_CLIENT_ID.
assert_equal "the GitHub app's client id is read from the keyring when the line is pasted, not by the script" \
  "gh variable set WARDEN_GITHUB_APP_CLIENT_ID --body \"\$(secret-tool lookup service warden-github-app-client-id)\" --repo $repo" \
  "$(grep -F 'gh variable set WARDEN_GITHUB_APP_CLIENT_ID ' <<<"$output")"
assert_no_line "no variable line names a password or a Clerk secret key" "password --body"

# bash 3.2 (macOS) calls an empty array unbound under set -u: every array expansion is guarded.
assert_equal "no array is expanded without the \${a[@]+\"\${a[@]}\"} guard" "" \
  "$(grep -nE '"\$\{[A-Za-z_]+\[@\]\}"' "$setup" | grep -vE '\$\{([A-Za-z_]+)\[@\]\+"\$\{\1\[@\]\}"\}' || true)"

# Missing arguments: exit 1 with a usage line, before anything runs.
check_usage() {
  local label=$1
  shift
  capture setup_with DRY_RUN=1 "$setup" "$@"
  assert_equal "$label: exit 1" 1 "$code"
  assert_equal "$label: a usage line and nothing else" "$usage" "$out"
}
check_usage "with no arguments"
check_usage "with only the project" "$project"

# The repository that may deploy: both variables, the id numeric, before anything runs.
check_repository() {
  local label=$1 message=$2
  shift 2
  capture env DRY_RUN=1 "$@" "$setup" "$project" "$instance"
  assert_equal "$label: exit 1" 1 "$code"
  assert_line "$label: says so" "$message" "$out"
  assert_no_line "$label: prints no command" "gcloud " "$out"
}
check_repository "without WARDEN_GITHUB_REPO" "set WARDEN_GITHUB_REPO" WARDEN_GITHUB_REPO_ID="$repo_id"
check_repository "without WARDEN_GITHUB_REPO_ID" "set WARDEN_GITHUB_REPO" WARDEN_GITHUB_REPO="$repo"
check_repository "with a repository id that isn't a number" "WARDEN_GITHUB_REPO_ID must be the repository's numeric id" \
  WARDEN_GITHUB_REPO="$repo" WARDEN_GITHUB_REPO_ID=12ab

# The checks run in the C locale whatever the caller's (#765): under en_US.UTF-8, bash's [A-Za-z] also matches é and
# its [0-9] matches ١ (an Arabic-Indic digit), names GitHub and GCP refuse. An empty LC_ALL and LC_CTYPE leave LANG in
# charge. Where the locale doesn't widen the ranges (it isn't installed, say), these cases would pass by accident.
utf8=(LC_ALL= LC_CTYPE= LANG=en_US.UTF-8)
env "${utf8[@]}" bash --norc -c '[[ é =~ ^[A-Za-z]$ && ١ =~ ^[0-9]$ ]]' ||
  fail "bash's ranges don't match é and ١ under en_US.UTF-8, so the locale cases can't fail: is it installed (locale -a)?"
pass "bash's ranges match é and ١ under en_US.UTF-8"
check_repository "under en_US.UTF-8, with é in the repository" "WARDEN_GITHUB_REPO must be <owner>/<repo>" \
  "${utf8[@]}" WARDEN_GITHUB_REPO=example-owner/café WARDEN_GITHUB_REPO_ID="$repo_id"
check_repository "under en_US.UTF-8, with a non-ASCII digit in the repository id" \
  "WARDEN_GITHUB_REPO_ID must be the repository's numeric id" \
  "${utf8[@]}" WARDEN_GITHUB_REPO="$repo" WARDEN_GITHUB_REPO_ID=98765١

# Outside DRY_RUN=1: no gcloud, or one that isn't signed in, stops it before any change.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/bin"
capture env PATH="$scratch/bin" WARDEN_GITHUB_REPO="$repo" WARDEN_GITHUB_REPO_ID="$repo_id" \
  "$BASH" "$setup" "$project" "$instance"
assert_equal "without gcloud: exit 1" 1 "$code"
assert_line "without gcloud: says so" "gcloud isn't on PATH" "$out"

# A gcloud that lists no signed-in account, and records every call. DRY_RUN=0 is a real run.
cat >"$scratch/bin/gcloud" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$(dirname "$0")/calls"
FAKE
chmod +x "$scratch/bin/gcloud"
capture setup_with DRY_RUN=0 PATH="$scratch/bin:/usr/bin:/bin" "$setup" "$project" "$instance"
assert_equal "signed out: exit 1" 1 "$code"
assert_line "signed out: says so" "gcloud isn't signed in" "$out"
assert_equal "signed out: gcloud was only asked who is signed in" \
  "auth list --filter=status:ACTIVE --format=value(account)" "$(cat "$scratch/bin/calls")"

# DRY_RUN is 1 or 0 (or unset or empty): anything else stops before any gcloud call.
for value in true yes; do
  : >"$scratch/bin/calls"
  capture setup_with DRY_RUN="$value" PATH="$scratch/bin:/usr/bin:/bin" "$setup" "$project" "$instance"
  assert_equal "DRY_RUN=$value: exit 1" 1 "$code"
  assert_line "DRY_RUN=$value: names the allowed values" "DRY_RUN must be 1 (a dry run) or 0 (a real run" "$out"
  assert_equal "DRY_RUN=$value: no gcloud call" "" "$(cat "$scratch/bin/calls")"
done

# A fake gcloud that's signed in, records every call, and finds what FAKE_STATE says:
#   fresh         the instance and the eight hand-made secrets only (the write app's two among them), as on a first run
#   rerun         everything, with point-in-time recovery on
#   before-scan   as rerun, but without the warden-scan account and Job (the owner's rerun for the Scan Job, #115)
#   before-preview-scan  as rerun, but without the warden-preview-scan account and warden-scan-preview Job (#275)
#   unprepared    neither the instance nor warden-clerk-jwt-key
#   no-github-app as fresh, but without the GitHub app's two secrets (#132 not done yet)
#   no-write-app  as fresh, but without the write app's two secrets (an owner who never registered it)
#   one-write-secret  as fresh, but without the write app's private key
#   pseudonym-keys  as fresh, but with both pseudonym keys already made (#185)
#   denied      every secret refuses with PERMISSION_DENIED
#   no-adc      as fresh, but with no application-default credentials
# Each describe that finds nothing fails the way that gcloud command does. A secret's value is what was piped into
# `secrets create`, or fake-<name> for one made by hand. FAKE_SA_CREATE makes a service-account create fail:
#   429-once    with 429 (RESOURCE_EXHAUSTED, the per-minute quota) the first time, then succeed
#   429-always  with 429 every time
#   denied      with PERMISSION_DENIED
# and FAKE_RETRY_DELAY (42s, say) adds RetryInfo's retryDelay to a 429, as gcloud prints an error's details.
cat >"$scratch/fake-gcloud" <<'FAKE'
#!/usr/bin/env bash
dir=$(dirname "$0")
printf '%s\n' "$*" >>"$dir/calls"
not_found() { echo "ERROR: (gcloud.$1) $2" >&2; exit 1; }
case "$*" in
  "auth list"*) echo owner@example.com ;;
  "auth application-default print-access-token"*)
    [[ $FAKE_STATE == no-adc ]] && { echo "ERROR: (gcloud.auth.application-default.print-access-token) no credentials" >&2; exit 1; }
    echo fake-token ;;
  "sql instances describe"*pointInTimeRecoveryEnabled*)
    if [[ $FAKE_STATE == rerun || $FAKE_STATE == before-* ]]; then echo True; else echo False; fi ;;
  "projects describe"*) echo 123456789 ;;
  "projects get-iam-policy"*) echo '{"bindings":[{"role":"roles/owner","members":["user:a@example.com"]}],"etag":"BwX="}' ;;
  "projects set-iam-policy"*) cp "$4" "$dir/policy" ;;
  "secrets create"*) cat >"$dir/secret-$3" ;;
  "iam service-accounts create"*)
    case ${FAKE_SA_CREATE-} in
      denied)
        echo "ERROR: (gcloud.iam.service-accounts.create) PERMISSION_DENIED: Permission 'iam.serviceAccounts.create' denied on resource." >&2
        exit 1 ;;
      429-once | 429-always)
        if [[ $FAKE_SA_CREATE == 429-always || ! -e $dir/sa-429 ]]; then
          touch "$dir/sa-429"
          echo "ERROR: (gcloud.iam.service-accounts.create) RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Service Account Creation Requests' and limit 'Service Account Creation Requests per minute' of service 'iam.googleapis.com'." >&2
          if [[ -n ${FAKE_RETRY_DELAY-} ]]; then
            printf '%s\n' "- '@type': type.googleapis.com/google.rpc.RetryInfo" "  retryDelay: $FAKE_RETRY_DELAY" >&2
          fi
          exit 1
        fi ;;
    esac
    echo "Created service account [$4]." >&2 ;;
  "secrets versions access"*)
    for arg in "$@"; do [[ $arg == --secret=* ]] && name=${arg#--secret=}; done
    if [[ -f $dir/secret-$name ]]; then cat "$dir/secret-$name"; else printf 'fake-%s' "$name"; fi ;;
  *describe*--format=*) echo "name: $3" ;;
  "secrets describe"*)
    [[ $FAKE_STATE == denied ]] && not_found secrets.describe "PERMISSION_DENIED: Permission denied on secret $3."
    [[ $FAKE_STATE == rerun || $FAKE_STATE == before-* ]] && exit 0
    case "$3" in
      warden-db-password | warden-clerk-secret | warden-clerk-publishable) exit 0 ;;
      warden-clerk-jwt-key) [[ $FAKE_STATE != unprepared ]] && exit 0 ;;
      warden-github-app-client-secret | warden-github-app-private-key) [[ $FAKE_STATE != no-github-app ]] && exit 0 ;;
      warden-github-write-app-client-secret) [[ $FAKE_STATE != no-write-app ]] && exit 0 ;;
      warden-github-write-app-private-key)
        [[ $FAKE_STATE != no-write-app && $FAKE_STATE != one-write-secret ]] && exit 0 ;;
      warden-pseudonym-key | warden-preview-pseudonym-key) [[ $FAKE_STATE == pseudonym-keys ]] && exit 0 ;;
      warden-openrouter-api-key | warden-langfuse-public-key | warden-langfuse-secret-key)
        [[ $FAKE_STATE != no-judge-keys ]] && exit 0 ;;
    esac
    not_found secrets.describe "NOT_FOUND: Secret [projects/1/secrets/$3] not found or has no versions." ;;
  "sql instances describe"*)
    [[ $FAKE_STATE == unprepared ]] &&
      not_found sql.instances.describe "There was no instance found at projects/p/instances/$4 or you are not authorized to access it."
    exit 0 ;;
  "iam service-accounts describe warden-scan@"*)
    [[ $FAKE_STATE == before-scan ]] &&
      not_found iam.service-accounts.describe "NOT_FOUND: Unknown service account" ;;&
  "run jobs describe warden-scan "*)
    [[ $FAKE_STATE == before-scan ]] && not_found run.jobs.describe "Cannot find job [$4]." ;;&
  "iam service-accounts describe warden-preview-scan@"*)
    [[ $FAKE_STATE == before-preview-scan ]] &&
      not_found iam.service-accounts.describe "NOT_FOUND: Unknown service account" ;;&
  "run jobs describe warden-scan-preview "*)
    [[ $FAKE_STATE == before-preview-scan ]] && not_found run.jobs.describe "Cannot find job [$4]." ;;&
  *describe*) [[ $FAKE_STATE == rerun || $FAKE_STATE == before-* ]] && exit 0 ;;&
  "sql databases describe"*) not_found sql.databases.describe "HTTPError 404: Not Found" ;;
  "run services describe"*) not_found run.services.describe "Cannot find service [$4]" ;;
  "run jobs describe"*) not_found run.jobs.describe "Cannot find job [$4]." ;;
  *describe*) not_found describe "NOT_FOUND: Requested entity was not found." ;;
esac
exit 0
FAKE
chmod +x "$scratch/fake-gcloud"

# A Cloud SQL Auth Proxy that listens on the port it's given (so the script's wait for it ends), and records its pid
# and arguments. FAKE_PROXY=fail makes it exit at once as on a port another process holds; fail-once, only the first
# time.
cat >"$scratch/fake-proxy" <<FAKE
#!/usr/bin/env bash
dir=\$(dirname "\$0")
echo "\$\$" >"\$dir/proxy-pid"
printf '%s\n' "\$*" >>"\$dir/proxy-calls"
for arg in "\$@"; do [[ \$arg == --port=* ]] && port=\${arg#--port=}; done
if [[ \${FAKE_PROXY-} == fail || ( \${FAKE_PROXY-} == fail-once && ! -f \$dir/proxy-failed ) ]]; then
  touch "\$dir/proxy-failed"
  echo "listen tcp 127.0.0.1:\$port: bind: address already in use" >&2
  exit 1
fi
PORT=\$port exec "$real_node" -e 'require("node:net").createServer((s) => s.end()).listen(Number(process.env.PORT), "127.0.0.1")'
FAKE
chmod +x "$scratch/fake-proxy"

# A node that stands in for the roles script only, recording the set, the database and where it connects, and the
# passwords it was given (one per line), and exiting FAKE_ROLES_EXIT. FAKE_ROLES_ERROR=28P01 makes it fail as when
# postgres's password doesn't match, logging the error as roles.ts does. With FAKE_FREE_PORT, the script's free-port
# lookup gets that port. Anything else goes to the real node.
cat >"$scratch/fake-node" <<FAKE
#!/usr/bin/env bash
if [[ -n \${FAKE_FREE_PORT-} && \${1-} == -e && \${2-} == *'listen(0'* ]]; then
  printf '%s' "\$FAKE_FREE_PORT"
  exit 0
fi
if [[ \${1-} == */server/src/roles.ts ]]; then
  dir=\$(dirname "\$0")
  printf '%s %s %s %s:%s\n' "\$WARDEN_DATABASE_ROLES" "\$PGDATABASE" "\$PGUSER" "\$PGHOST" "\$PGPORT" >>"\$dir/roles-runs"
  printf '%s\n' "\$PGPASSWORD" "\$WARDEN_APP_PASSWORD" "\$WARDEN_MIGRATE_PASSWORD" "admin:\${WARDEN_ADMIN_PASSWORD-}" >>"\$dir/roles-passwords"
  if [[ \${FAKE_ROLES_ERROR-} == 28P01 ]]; then
    echo '{"error":{"name":"error","message":"password authentication failed for user \\"postgres\\"","code":"28P01"},"severity":"ERROR","message":"creating the roles failed"}'
    exit 1
  fi
  [[ \${FAKE_ROLES_EXIT:-0} == 0 ]] || echo '{"severity":"ERROR","message":"creating the roles failed"}'
  exit "\${FAKE_ROLES_EXIT:-0}"
fi
exec "$real_node" "\$@"
FAKE
chmod +x "$scratch/fake-node"

# A sleep that records each wait over 10 seconds (a 429's) and returns at once, so a test never waits a minute;
# shorter ones (the proxy's wait, and a binding's 10s retry, which no case triggers) are real.
cat >"$scratch/fake-sleep" <<'FAKE'
#!/usr/bin/env bash
if [[ ${1-} =~ ^[0-9]+$ && $1 -gt 10 ]]; then
  printf '%s\n' "$1" >>"$(dirname "$0")/sleeps"
  exit 0
fi
PATH=/usr/bin:/bin exec sleep "$@"
FAKE
chmod +x "$scratch/fake-sleep"

env PATH=/usr/bin:/bin bash --norc -c 'command -v cloud-sql-proxy' >/dev/null &&
  fail "a cloud-sql-proxy in /usr/bin or /bin would stand in for the stub"

# A copy of the script in a tree whose server dependencies look installed (#868): the script checks for
# server/node_modules/pg before any gcloud call, so running it from this checkout made every real run depend on whether
# `pnpm install` had been run here. CI installs them; a fresh checkout or worktree doesn't. The fake node stands in for
# the roles script, so the folder only has to exist.
mkdir -p "$scratch/installed/scripts" "$scratch/installed/server/node_modules/pg"
cp "$setup" "$scratch/installed/scripts/gcp-setup.sh"

# real_run <name> <state> [VAR=value...]: a real run of that copy against the fakes in that state, in its own folder,
# with only the fakes and /usr/bin and /bin on PATH; its gcloud calls are in $calls. WITHOUT names a fake to leave out,
# and SETUP_SCRIPT another copy of the script. The folder is gcloud's config folder (CLOUDSDK_CONFIG), holding an
# application-default credentials file with no quota project, or with ADC_QUOTA as its quota project.
real_run() {
  local name=$1 state=$2
  shift 2
  local dir="$scratch/$name"
  mkdir "$dir"
  cp "$scratch/fake-gcloud" "$dir/gcloud"
  [[ ${WITHOUT-} == proxy ]] || cp "$scratch/fake-proxy" "$dir/cloud-sql-proxy"
  cp "$scratch/fake-node" "$dir/node"
  cp "$scratch/fake-sleep" "$dir/sleep"
  touch "$dir/calls"
  adc_file "$dir/application_default_credentials.json" "${ADC_QUOTA-}"
  capture setup_with FAKE_STATE="$state" PATH="$dir:/usr/bin:/bin" CLOUDSDK_CONFIG="$dir" "$@" \
    "${SETUP_SCRIPT:-$scratch/installed/scripts/gcp-setup.sh}" "$project" "$instance"
  calls=$(cat "$dir/calls")
}
# adc_file <path> [quota project]: an application-default credentials file as gcloud auth application-default login
# writes it, with that quota project, or none.
adc_file() {
  printf '{"client_id":"fake","client_secret":"fake","refresh_token":"fake",%s"type":"authorized_user"}\n' \
    "${2:+\"quota_project_id\":\"$2\",}" >"$1"
}
# A call that changes something: anything but signing in and reading.
changes() { grep -vE '^auth |describe|get-iam-policy|versions access' <<<"$calls" || true; }
# assert_write_app <label>: a real run with both of the write app's secrets granted them to the two services only,
# printed their replication, and printed the write app's variable line.
assert_write_app() {
  local secret
  assert_write_secrets_services_only "$1" "$calls"
  for secret in $write_secrets; do
    assert_line "$1: $secret's replication is printed" \
      "secrets describe $secret --format=yaml(name,replication) --project=$project" "$calls"
  done
  assert_line "$1: the write app's variable line is printed" "$write_variable" "$out"
  assert_no_line "$1: no Fix PRs-off note" "Fix PRs stay off" "$out"
}
# How many times the run tried to create the warden-run service account.
run_sa_creates() { grep -c '^iam service-accounts create warden-run ' <<<"$calls" || true; }

real_run unprepared unprepared
assert_equal "before the instance and the hand-made secrets exist: exit 1" 1 "$code"
assert_line "it names the missing instance" "Cloud SQL instance $instance" "$out"
assert_line "it names the missing secret" "secret warden-clerk-jwt-key" "$out"
assert_no_line "it names no secret that exists" "secret warden-clerk-secret" "$out"
assert_equal "it changes nothing" "" "$(changes)"

# The GitHub app's two secrets are made by hand (#132): a run without them stops before any change, naming each.
real_run no-github-app no-github-app
assert_equal "before the GitHub app's secrets exist: exit 1" 1 "$code"
assert_line "it names the missing client secret" "secret warden-github-app-client-secret" "$out"
assert_line "it names the missing private key" "secret warden-github-app-private-key" "$out"
assert_line "it says where to read how to make them" "make these first" "$out"
assert_no_line "it names no secret that exists" "secret warden-clerk" "$out"
assert_no_line "it doesn't name the instance, which exists" "Cloud SQL instance" "$out"
assert_equal "it changes nothing" "" "$(changes)"

# The Judge's three keys are made by hand (#482): a run without them stops before any change, naming each.
real_run no-judge-keys no-judge-keys
assert_equal "before the Judge's keys exist: exit 1" 1 "$code"
for secret in $judge_secrets; do
  assert_line "it names the missing $secret" "secret $secret" "$out"
done
assert_line "it says where to read how to make them" "make these first" "$out"
assert_no_line "it names no secret that exists" "secret warden-github" "$out"
assert_no_line "it doesn't name the instance, which exists" "Cloud SQL instance" "$out"
assert_equal "it changes nothing" "" "$(changes)"

# The write app is optional (#334), but only as a pair: one of its two secrets alone stops the run before any change,
# naming the other.
real_run one-write-secret one-write-secret
assert_equal "with one of the write app's secrets: exit 1" 1 "$code"
assert_line "it names the missing private key" "secret warden-github-write-app-private-key" "$out"
assert_no_line "it doesn't name the client secret, which exists" "secret warden-github-write-app-client-secret" "$out"
assert_line "it says the write app needs both or neither" "the write app needs both its secrets, or neither" "$out"
assert_no_line "it names no other secret" "secret warden-clerk" "$out"
assert_equal "it changes nothing" "" "$(changes)"

# Neither of the write app's secrets: the run goes on with Fix PRs off, granting and printing nothing for it.
real_run no-write-app no-write-app
[[ $code == 0 ]] || fail "a run without the write app's secrets failed: $out"
pass "a run without the write app's secrets ends"
assert_line "it says Fix PRs stay off until both are made, then to run it again" \
  "# Fix PRs stay off: the write app's secrets warden-github-write-app-client-secret and warden-github-write-app-private-key don't exist. Make both (docs/connecting-github.md, \"Granting write access\"), then run this script again" \
  "$out"
for secret in $write_secrets; do
  assert_no_line "without the write app: no grant on $secret" "add-iam-policy-binding $secret " "$calls"
  assert_no_line "without the write app: no replication line for $secret" \
    "secrets describe $secret --format=yaml(name,replication)" "$calls"
done
assert_no_line "without the write app: no WARDEN_GITHUB_WRITE_APP_CLIENT_ID line" \
  "WARDEN_GITHUB_WRITE_APP_CLIENT_ID" "$out"
assert_line "without the write app: the read-only app is still granted" \
  "secrets add-iam-policy-binding warden-github-app-client-secret --member=serviceAccount:warden-run@" "$calls"

real_run denied denied
assert_equal "a describe refused for another reason than not found: exit 1" 1 "$code"
assert_line "it prints gcloud's error" "PERMISSION_DENIED: Permission denied on secret" "$out"
assert_equal "it changes nothing" "" "$(changes)"

# What the roles step needs, each checked before any change.
WITHOUT=proxy real_run no-proxy fresh
assert_equal "without cloud-sql-proxy: exit 1" 1 "$code"
assert_line "without cloud-sql-proxy: says so" "cloud-sql-proxy isn't on PATH" "$out"
assert_equal "without cloud-sql-proxy: it changes nothing" "" "$(changes)"

real_run no-adc no-adc
assert_equal "without application-default credentials: exit 1" 1 "$code"
assert_line "without application-default credentials: says so" "gcloud auth application-default login" "$out"
assert_equal "without application-default credentials: it changes nothing" "" "$(changes)"

# Application-default credentials whose quota project is another project: the proxy's calls would be refused there
# (#61), so it stops first, naming both projects and the fix.
fix="gcloud auth application-default set-quota-project $project"
ADC_QUOTA=other-project real_run adc-other-quota fresh
assert_equal "ADC with another quota project: exit 1" 1 "$code"
assert_line "ADC with another quota project: names both projects, quoted (#109)" \
  "quota project is 'other-project', not '$project'" "$out"
assert_line "ADC with another quota project: names the fix" "$fix" "$out"
assert_equal "ADC with another quota project: it changes nothing" "" "$(changes)"

# GOOGLE_APPLICATION_CREDENTIALS comes before gcloud's file, as it does for the proxy.
adc_file "$scratch/adc-elsewhere.json" other-project
real_run adc-env-other-quota fresh GOOGLE_APPLICATION_CREDENTIALS="$scratch/adc-elsewhere.json"
assert_line "GOOGLE_APPLICATION_CREDENTIALS with another quota project: names the fix" "$fix" "$out"

# A credentials file that isn't valid JSON: it stops, and never echoes the file, which holds secrets.
# (A stray token: Node's JSON.parse quotes the input back in its error.)
printf '{"client_secret":"marker-adc-secret" x}\n' >"$scratch/adc-malformed.json"
real_run adc-malformed fresh GOOGLE_APPLICATION_CREDENTIALS="$scratch/adc-malformed.json"
assert_equal "a malformed credentials file: exit 1" 1 "$code"
assert_no_line "a malformed credentials file: none of it is printed" "marker-adc-secret" "$out"
assert_line "a malformed credentials file: says it isn't valid JSON" "isn't valid JSON" "$out"
assert_equal "a malformed credentials file: it changes nothing" "" "$(changes)"

# A credentials file it can't read: it says so, not that the file isn't valid JSON (#66).
adc_file "$scratch/adc-unreadable.json" "$project"
chmod 000 "$scratch/adc-unreadable.json"
[[ -r $scratch/adc-unreadable.json ]] && fail "a file with no permissions is still readable (run as root?)"
real_run adc-unreadable fresh GOOGLE_APPLICATION_CREDENTIALS="$scratch/adc-unreadable.json"
assert_equal "an unreadable credentials file: exit 1" 1 "$code"
assert_line "an unreadable credentials file: says it can't read it" \
  "can't read $scratch/adc-unreadable.json" "$out"
assert_no_line "an unreadable credentials file: doesn't say it isn't valid JSON" "isn't valid JSON" "$out"
assert_line "an unreadable credentials file: says nothing was changed" "nothing was changed" "$out"
assert_equal "an unreadable credentials file: it changes nothing" "" "$(changes)"

# GOOGLE_APPLICATION_CREDENTIALS naming a file that doesn't exist: it stops, rather than skipping the check (#66).
# With gcloud failing for its token too, the file is checked first, so the script's own message shows rather than
# the one for gcloud's failure (#64).
real_run adc-env-missing no-adc GOOGLE_APPLICATION_CREDENTIALS="$scratch/adc-missing.json"
assert_equal "a missing GOOGLE_APPLICATION_CREDENTIALS file: exit 1" 1 "$code"
assert_line "a missing GOOGLE_APPLICATION_CREDENTIALS file: says so" \
  "the file GOOGLE_APPLICATION_CREDENTIALS names doesn't exist" "$out"
assert_line "a missing GOOGLE_APPLICATION_CREDENTIALS file: names it" "$scratch/adc-missing.json" "$out"
assert_no_line "a missing GOOGLE_APPLICATION_CREDENTIALS file: not the message for gcloud's failure" \
  "no application-default credentials" "$out"
assert_no_line "a missing GOOGLE_APPLICATION_CREDENTIALS file: gcloud isn't asked for a token" \
  "print-access-token" "$calls"
assert_equal "a missing GOOGLE_APPLICATION_CREDENTIALS file: it changes nothing" "" "$(changes)"

# GOOGLE_CLOUD_QUOTA_PROJECT comes before the file's quota project, as it does for the proxy's Google auth library
# (cloud.google.com/go/auth: override, then the variable, then the file), so it's checked the same way (#66).
real_run quota-env-other fresh GOOGLE_CLOUD_QUOTA_PROJECT=other-project
assert_equal "GOOGLE_CLOUD_QUOTA_PROJECT set to another project: exit 1" 1 "$code"
assert_line "GOOGLE_CLOUD_QUOTA_PROJECT set to another project: names the variable and both projects" \
  "GOOGLE_CLOUD_QUOTA_PROJECT is 'other-project', not '$project'" "$out"
assert_equal "GOOGLE_CLOUD_QUOTA_PROJECT set to another project: it changes nothing" "" "$(changes)"
# One that differs only by a trailing space: the quotes show it (#109).
real_run quota-env-trailing-space fresh GOOGLE_CLOUD_QUOTA_PROJECT="$project "
assert_equal "GOOGLE_CLOUD_QUOTA_PROJECT with a trailing space: exit 1" 1 "$code"
assert_line "GOOGLE_CLOUD_QUOTA_PROJECT with a trailing space: the quotes show the space" \
  "GOOGLE_CLOUD_QUOTA_PROJECT is '$project ', not '$project'" "$out"
assert_equal "GOOGLE_CLOUD_QUOTA_PROJECT with a trailing space: it changes nothing" "" "$(changes)"
ADC_QUOTA=other-project real_run quota-env-overrides fresh GOOGLE_CLOUD_QUOTA_PROJECT="$project"
[[ $code == 0 ]] || fail "GOOGLE_CLOUD_QUOTA_PROJECT set to the target over a file with another: the run failed: $out"
pass "GOOGLE_CLOUD_QUOTA_PROJECT set to the target over a file with another: a run ends"

# A blank GOOGLE_CLOUD_QUOTA_PROJECT: the auth library takes any value but an empty one as it is, so the proxy would
# bill its calls to a project named " " (#64).
real_run quota-env-blank fresh GOOGLE_CLOUD_QUOTA_PROJECT=" "
assert_equal "a blank GOOGLE_CLOUD_QUOTA_PROJECT: exit 1" 1 "$code"
assert_line "a blank GOOGLE_CLOUD_QUOTA_PROJECT: says it's blank, and the fix" \
  "GOOGLE_CLOUD_QUOTA_PROJECT is set but blank; unset it, or set it to $project" "$out"
assert_equal "a blank GOOGLE_CLOUD_QUOTA_PROJECT: it changes nothing" "" "$(changes)"
# An empty one the library reads as unset, and so does the script.
real_run quota-env-empty fresh GOOGLE_CLOUD_QUOTA_PROJECT=
[[ $code == 0 ]] || fail "an empty GOOGLE_CLOUD_QUOTA_PROJECT: the run failed: $out"
pass "an empty GOOGLE_CLOUD_QUOTA_PROJECT: a run ends"

# CSQL_PROXY_QUOTA_PROJECT is the proxy's --quota-project flag, which comes before the variable and the file (#64).
real_run csql-quota-other fresh CSQL_PROXY_QUOTA_PROJECT=other-project
assert_equal "CSQL_PROXY_QUOTA_PROJECT set to another project: exit 1" 1 "$code"
assert_line "CSQL_PROXY_QUOTA_PROJECT set to another project: names the variable and both projects" \
  "CSQL_PROXY_QUOTA_PROJECT is 'other-project', not '$project'" "$out"
assert_equal "CSQL_PROXY_QUOTA_PROJECT set to another project: it changes nothing" "" "$(changes)"
real_run csql-quota-blank fresh CSQL_PROXY_QUOTA_PROJECT=" "
assert_line "a blank CSQL_PROXY_QUOTA_PROJECT: says it's blank" \
  "CSQL_PROXY_QUOTA_PROJECT is set but blank" "$out"
ADC_QUOTA=other-project real_run csql-quota-overrides fresh CSQL_PROXY_QUOTA_PROJECT="$project" \
  GOOGLE_CLOUD_QUOTA_PROJECT=other-project
[[ $code == 0 ]] || fail "CSQL_PROXY_QUOTA_PROJECT set to the target over another everywhere else: the run failed: $out"
pass "CSQL_PROXY_QUOTA_PROJECT set to the target over another everywhere else: a run ends"

# GCP's per-minute quota on service-account creates (429, #64): a refused create is tried again, after as long as
# RetryInfo says (rounded up to a whole second), or a minute when it says nothing; any other error stops at once.
real_run sa-429-once fresh FAKE_SA_CREATE=429-once FAKE_RETRY_DELAY=41.2s
[[ $code == 0 ]] || fail "a create refused once with 429: the run failed: $out"
pass "a create refused once with 429: the run ends"
assert_equal "a create refused once with 429: it's tried twice" 2 "$(run_sa_creates)"
assert_equal "a create refused once with 429: it waits as long as RetryInfo says" 42 \
  "$(cat "$scratch/sa-429-once/sleeps")"
assert_line "a create refused once with 429: the next account is made" \
  "iam service-accounts create warden-scheduler " "$calls"

real_run sa-429-always fresh FAKE_SA_CREATE=429-always
assert_equal "a create always refused with 429: exit 1" 1 "$code"
assert_line "a create always refused with 429: it prints gcloud's error" \
  "RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Service Account Creation Requests'" "$out"
assert_equal "a create always refused with 429: it's tried 4 times" 4 "$(run_sa_creates)"
assert_equal "a create always refused with 429: a minute between tries, without RetryInfo" $'60\n60\n60' \
  "$(cat "$scratch/sa-429-always/sleeps")"
assert_no_line "a create always refused with 429: nothing after it runs" "service-accounts create warden-migrate" \
  "$calls"

# A RetryInfo wait far longer than a minute isn't the per-minute quota (a day, for a hard limit): no wait for it.
real_run sa-429-long fresh FAKE_SA_CREATE=429-always FAKE_RETRY_DELAY=86401s
assert_equal "a 429 that says to wait a day: exit 1" 1 "$code"
assert_equal "a 429 that says to wait a day: it's tried once" 1 "$(run_sa_creates)"
[[ ! -e $scratch/sa-429-long/sleeps ]] || fail "a 429 that says to wait a day: it waited"
pass "a 429 that says to wait a day: it doesn't wait"

real_run sa-denied fresh FAKE_SA_CREATE=denied
assert_equal "a create refused for another reason: exit 1" 1 "$code"
assert_line "a create refused for another reason: it prints gcloud's error" "PERMISSION_DENIED" "$out"
assert_equal "a create refused for another reason: it's tried once" 1 "$(run_sa_creates)"
[[ ! -e $scratch/sa-denied/sleeps ]] || fail "a create refused for another reason: it waited"
pass "a create refused for another reason: it doesn't wait"

ADC_QUOTA=$project real_run adc-same-quota fresh
[[ $code == 0 ]] || fail "ADC whose quota project is the target: the run failed: $out"
pass "ADC whose quota project is the target: a run ends"

# A copy of the script in a tree with no server dependencies installed.
mkdir -p "$scratch/tree/scripts"
cp "$setup" "$scratch/tree/scripts/gcp-setup.sh"
SETUP_SCRIPT="$scratch/tree/scripts/gcp-setup.sh" real_run no-deps fresh
assert_equal "without the server's dependencies: exit 1" 1 "$code"
assert_line "without the server's dependencies: says so" "pnpm install" "$out"
assert_equal "without the server's dependencies: it changes nothing" "" "$(changes)"

# A first run: the passwords reach `secrets create` on its stdin, and the roles script's environment, and nowhere
# else.
real_run fresh fresh
[[ $code == 0 ]] || fail "a first run against the fake gcloud failed: $out"
pass "a first run against the fake gcloud ends"
for secret in $generated; do
  value=$(cat "$scratch/fresh/secret-$secret")
  [[ $value =~ ^[0-9a-f]{64}$ ]] || fail "$secret: the value piped in isn't 64 hex characters"
  pass "$secret: a 64-hex-character value is piped in"
  assert_no_line "$secret: its value isn't in the output" "$value" "$out"
  assert_no_line "$secret: its value isn't on a command line" "$value" "$calls"
done
[[ $(sort "$scratch"/fresh/secret-* | uniq -d) == "" ]] || fail "two of the passwords are the same"
pass "the five passwords, the two pseudonym keys and the two profile secrets keys differ"
assert_equal "the roles script runs twice, as postgres through the proxy: live on warden, then preview on warden_preview" \
  "live warden postgres 127.0.0.1:$(cut -d= -f2 <<<"$(grep -o -- '--port=[0-9]*' "$scratch/fresh/proxy-calls")")
preview warden_preview postgres 127.0.0.1:$(cut -d= -f2 <<<"$(grep -o -- '--port=[0-9]*' "$scratch/fresh/proxy-calls")")" \
  "$(cat "$scratch/fresh/roles-runs")"
assert_equal "each run gets the postgres password and its own set's passwords: the admin one for live only" \
  "fake-warden-db-password
$(cat "$scratch/fresh/secret-warden-db-app-password")
$(cat "$scratch/fresh/secret-warden-db-migrate-password")
admin:$(cat "$scratch/fresh/secret-warden-db-admin-password")
fake-warden-db-password
$(cat "$scratch/fresh/secret-warden-db-preview-app-password")
$(cat "$scratch/fresh/secret-warden-db-preview-migrate-password")
admin:" \
  "$(cat "$scratch/fresh/roles-passwords")"
assert_no_line "the postgres password isn't in the output" "fake-warden-db-password" "$out"
assert_line "the proxy connects to the instance" "$project:europe-west1:$instance" "$(cat "$scratch/fresh/proxy-calls")"
if kill -0 "$(cat "$scratch/fresh/proxy-pid")" 2>/dev/null; then fail "the proxy is still running after the run"; fi
pass "the proxy is stopped after the run"
policy=$(cat "$scratch/fresh/policy")
assert_line "the policy written back logs Secret Manager's reads" '"logType":"DATA_READ"' "$policy"
assert_line "the policy written back keeps the etag it was read with" '"etag":"BwX="' "$policy"
assert_line "warden-deploy's pool binding names the project's number" \
  "principalSet://iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/github/attribute.deploy/$repo_id:main" \
  "$calls"
assert_line "a first run makes the service" "run deploy warden " "$calls"
assert_line "a first run makes the preview service" "run deploy warden-preview " "$calls"
assert_line "a first run makes the preview migration job" "run jobs create warden-migrate-preview " "$calls"
assert_line "a first run makes the daily Job" "run jobs create warden-daily-expiry " "$calls"
assert_line "a first run makes the Scan Job" "run jobs create warden-scan " "$calls"
assert_line "a first run makes the preview Scan Job" "run jobs create warden-scan-preview " "$calls"
assert_line "a first run makes the daily Job's Scheduler job" "scheduler jobs create http warden-daily-expiry " "$calls"
assert_write_app "a first run with the write app's secrets"

# Both pseudonym keys already made (#185): neither is made again, as a new key would give every developer a new
# pseudonym; the passwords still missing are made.
real_run pseudonym-keys pseudonym-keys
[[ $code == 0 ]] || fail "a run with both pseudonym keys made failed: $out"
for secret in warden-pseudonym-key warden-preview-pseudonym-key; do
  assert_no_line "both pseudonym keys made: $secret isn't made again" "secrets create $secret " "$calls"
done
assert_line "both pseudonym keys made: a missing password is still made" \
  "secrets create warden-db-app-password " "$calls"

# An empty DRY_RUN is a real run too.
real_run empty-dry-run fresh DRY_RUN=
[[ $code == 0 ]] || fail "a real run with DRY_RUN empty failed: $out"
assert_line "DRY_RUN empty: a real run" "run deploy warden " "$calls"

# A failing roles run stops the script with its exit code and the roles script's error, and the proxy is stopped.
real_run roles-fail fresh FAKE_ROLES_EXIT=3
assert_equal "a failing roles run: the script exits with its code" 3 "$code"
assert_line "a failing roles run: the roles script's error is shown" "creating the roles failed" "$out"
assert_line "a failing roles run: the script says which run failed" "the roles step failed for the live set on warden" "$out"
assert_no_line "a failing roles run: nothing after it runs" "service-accounts create" "$calls"
[[ -s $scratch/roles-fail/proxy-pid ]] || fail "a failing roles run: the proxy never started"
if kill -0 "$(cat "$scratch/roles-fail/proxy-pid")" 2>/dev/null; then fail "a failing roles run: the proxy is still running"; fi
pass "a failing roles run: the proxy is stopped"
assert_no_line "a failing roles run for another reason: no password hint" "doesn't match the secret" "$out"

# postgres's password on the instance doesn't match warden-db-password (28P01): a plain line says how to reset it,
# with the command that reads the secret when pasted, never the password itself.
real_run roles-28P01 fresh FAKE_ROLES_ERROR=28P01
assert_equal "postgres's password doesn't match: the script keeps the roles script's exit code" 1 "$code"
assert_line "postgres's password doesn't match: it says so, naming the secret, and to run the script again after" \
  "the postgres password doesn't match the secret warden-db-password; reset it with this command, then run this script again:" \
  "$out"
# shellcheck disable=SC2016 # the command as printed, for the owner to paste
assert_equal "postgres's password doesn't match: the reset command is on its own line, ready to paste" \
  '  gcloud sql users set-password postgres --instance='"$instance"' --project='"$project"' --password="$(gcloud secrets versions access latest --secret=warden-db-password --project='"$project"')"' \
  "$(tail -1 <<<"$out")"
assert_no_line "postgres's password doesn't match: the password isn't printed" "fake-warden-db-password" "$out"

# A proxy that can't bind its port, which another process holds: the script never takes that process for the proxy,
# so no password is sent to it. It tries once more on a fresh port, then stops.
"$real_node" -e 'const s = require("node:net").createServer((c) => c.end());
  s.listen(0, "127.0.0.1", () => console.log(s.address().port));' >"$scratch/squatter-port" &
squatter=$!
# set -e holds inside the trap too: a kill of a squatter already stopped (below) must not end the trap with status 1.
trap 'kill "$squatter" 2>/dev/null || true; rm -rf "$scratch"' EXIT
for _ in 1 2 3 4 5 6 7 8 9 10; do [[ -s $scratch/squatter-port ]] && break; sleep 0.2; done
squatted=$(cat "$scratch/squatter-port")
[[ $squatted =~ ^[0-9]+$ ]] || fail "the squatter didn't report its port"
real_run port-taken fresh FAKE_PROXY=fail FAKE_FREE_PORT="$squatted"
kill "$squatter" 2>/dev/null || true
assert_equal "a proxy that can't bind: the script exits 1" 1 "$code"
assert_line "a proxy that can't bind: it says the proxy stopped" "the Cloud SQL Auth Proxy stopped before it was ready" "$out"
[[ ! -e $scratch/port-taken/roles-runs ]] || fail "a proxy that can't bind: the roles script ran against another process"
pass "a proxy that can't bind: no roles run, so no password is sent to the process holding the port"
assert_equal "a proxy that can't bind: it's tried twice" 2 "$(wc -l <"$scratch/port-taken/proxy-calls" | tr -d ' ')"

# A proxy that fails to bind once: the script retries on a fresh port, and the roles run there.
real_run proxy-retry fresh FAKE_PROXY=fail-once
[[ $code == 0 ]] || fail "a proxy that fails once: the run failed: $out"
ports=$(grep -o -- '--port=[0-9]*' "$scratch/proxy-retry/proxy-calls" | cut -d= -f2)
assert_equal "a proxy that fails once: it's started twice" 2 "$(wc -l <<<"$ports" | tr -d ' ')"
assert_equal "a proxy that fails once: the roles connect to the second proxy's port" \
  "127.0.0.1:$(tail -1 <<<"$ports")
127.0.0.1:$(tail -1 <<<"$ports")" \
  "$(cut -d' ' -f4 "$scratch/proxy-retry/roles-runs")"

# A rerun: nothing is made again, and each setting is put back.
real_run rerun rerun
[[ $code == 0 ]] || fail "a rerun against the fake gcloud failed: $out"
pass "a rerun against the fake gcloud ends"
for made in "secrets create" "sql databases create" "service-accounts create" "workload-identity-pools create" \
  "providers create-oidc" "run deploy" "run jobs create" "scheduler jobs create" "repositories create" \
  "--enable-point-in-time-recovery"; do
  assert_no_line "a rerun doesn't run $made" "$made" "$calls"
done
assert_line "a rerun with point-in-time recovery on still sets the backups, without the recovery flag" \
  "sql instances patch $instance --backup-start-time=03:00 --retained-backups-count=7 --retained-transaction-log-days=6 --project=$project" \
  "$calls"
assert_line "a rerun puts the provider's condition back" \
  "iam workload-identity-pools providers update-oidc warden" "$calls"
assert_line "a rerun puts the service's account and instance limit back" \
  "run services update warden --region=europe-west1 --service-account=warden-run@$project.iam.gserviceaccount.com --max-instances=2 --project=$project" \
  "$calls"
assert_line "a rerun keeps the service public" \
  "run services add-iam-policy-binding warden --region=europe-west1 --member=allUsers --role=roles/run.invoker --project=$project" \
  "$calls"
assert_line "a rerun puts the preview service's account and instance limit back" \
  "run services update warden-preview --region=europe-west1 --service-account=warden-preview-run@$project.iam.gserviceaccount.com --max-instances=1 --project=$project" \
  "$calls"
assert_line "a rerun keeps the preview service public" \
  "run services add-iam-policy-binding warden-preview --region=europe-west1 --member=allUsers --role=roles/run.invoker --project=$project" \
  "$calls"
assert_line "a rerun puts the preview job's account back" \
  "run jobs update warden-migrate-preview --region=europe-west1 --service-account=warden-preview-migrate@$project.iam.gserviceaccount.com --project=$project" \
  "$calls"
assert_line "a rerun puts the daily Job's account back" \
  "run jobs update warden-daily-expiry --region=europe-west1 --service-account=warden-daily@$project.iam.gserviceaccount.com --project=$project" \
  "$calls"
assert_no_line "a rerun keeps each job's image" "--image=" "$(grep -F 'run jobs update' <<<"$calls")"
assert_line "a rerun puts the daily Job's Scheduler job back" \
  "scheduler jobs update http warden-daily-expiry --location=europe-west1 --schedule=0 4 * * * --time-zone=Etc/UTC --uri=https://run.googleapis.com/v2/projects/$project/locations/europe-west1/jobs/warden-daily-expiry:run --http-method=POST --oauth-service-account-email=warden-scheduler@$project.iam.gserviceaccount.com --project=$project" \
  "$calls"
assert_equal "a rerun runs the roles script for both sets again" \
  "live warden
preview warden_preview" \
  "$(cut -d' ' -f1,2 "$scratch/rerun/roles-runs")"
assert_write_app "a rerun with the write app's secrets"

# The owner's rerun for the Scan Job (#115): everything else exists, so it makes the warden-scan account and Job, and
# nothing else, and binds them.
real_run before-scan before-scan
[[ $code == 0 ]] || fail "a rerun before the Scan Job failed: $out"
pass "a rerun before the Scan Job ends"
assert_equal "a rerun before the Scan Job makes the warden-scan account and Job, and nothing else" \
  "iam service-accounts create warden-scan --display-name=Warden: warden-scan --project=$project
run jobs create warden-scan --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-scan@$project.iam.gserviceaccount.com --project=$project" \
  "$(grep -E ' create |create-oidc|^run deploy |--enable-point-in-time-recovery' <<<"$calls")"
for binding in \
  "projects add-iam-policy-binding $project --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/cloudsql.client" \
  "secrets add-iam-policy-binding warden-db-app-password --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-github-app-private-key --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-openrouter-api-key --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-langfuse-public-key --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-langfuse-secret-key --member=serviceAccount:warden-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "iam service-accounts add-iam-policy-binding warden-scan@$project.iam.gserviceaccount.com --member=serviceAccount:warden-deploy@$project.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser" \
  "run jobs add-iam-policy-binding warden-scan --region=europe-west1 --member=serviceAccount:warden-run@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides" \
  "run jobs add-iam-policy-binding warden-scan --region=europe-west1 --member=serviceAccount:warden-daily@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides"; do
  assert_line "a rerun before the Scan Job binds: ${binding%% --member*} ${binding##*--role=}" "$binding" "$calls"
done

# The owner's rerun for the preview Scan Job (#275): everything else exists, so it makes the warden-preview-scan account
# and the warden-scan-preview Job, and nothing else, and binds them.
real_run before-preview-scan before-preview-scan
[[ $code == 0 ]] || fail "a rerun before the preview Scan Job failed: $out"
pass "a rerun before the preview Scan Job ends"
assert_equal "a rerun before the preview Scan Job makes the warden-preview-scan account and warden-scan-preview Job, and nothing else" \
  "iam service-accounts create warden-preview-scan --display-name=Warden: warden-preview-scan --project=$project
run jobs create warden-scan-preview --image=us-docker.pkg.dev/cloudrun/container/job:latest --region=europe-west1 --service-account=warden-preview-scan@$project.iam.gserviceaccount.com --project=$project" \
  "$(grep -E ' create |create-oidc|^run deploy |--enable-point-in-time-recovery' <<<"$calls")"
for binding in \
  "projects add-iam-policy-binding $project --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/cloudsql.client" \
  "secrets add-iam-policy-binding warden-db-preview-app-password --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-github-app-private-key --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-openrouter-api-key --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-langfuse-public-key --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-langfuse-secret-key --member=serviceAccount:warden-preview-scan@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-github-app-client-secret --member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "secrets add-iam-policy-binding warden-github-app-private-key --member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor" \
  "iam service-accounts add-iam-policy-binding warden-preview-scan@$project.iam.gserviceaccount.com --member=serviceAccount:warden-preview-deploy@$project.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser" \
  "run jobs add-iam-policy-binding warden-scan-preview --region=europe-west1 --member=serviceAccount:warden-preview-run@$project.iam.gserviceaccount.com --role=roles/run.jobsExecutorWithOverrides" \
  "run jobs add-iam-policy-binding warden-scan-preview --region=europe-west1 --member=serviceAccount:warden-preview-deploy@$project.iam.gserviceaccount.com --role=roles/run.developer"; do
  assert_line "a rerun before the preview Scan Job binds: ${binding%% --member*} ${binding##*--role=}" "$binding" "$calls"
done

# with_secret_reads_logged: the policy edit itself, on policies with and without audit configs.
# shellcheck source=../gcp-setup.sh
source "$setup"
merge() { with_secret_reads_logged <<<"$1"; }
assert_equal "an empty policy gains Secret Manager's DATA_READ only" \
  '{"auditConfigs":[{"service":"secretmanager.googleapis.com","auditLogConfigs":[{"logType":"DATA_READ"}]}]}' \
  "$(merge '{}')"
assert_equal "bindings, etag and another service's config are kept as they are" \
  '{"bindings":[{"role":"roles/owner","members":["user:a@example.com"]}],"etag":"BwX=","version":1,"auditConfigs":[{"service":"cloudsql.googleapis.com","auditLogConfigs":[{"logType":"DATA_WRITE"}]},{"service":"secretmanager.googleapis.com","auditLogConfigs":[{"logType":"DATA_READ"}]}]}' \
  "$(merge '{"bindings":[{"role":"roles/owner","members":["user:a@example.com"]}],"etag":"BwX=","version":1,"auditConfigs":[{"service":"cloudsql.googleapis.com","auditLogConfigs":[{"logType":"DATA_WRITE"}]}]}')"
assert_equal "Secret Manager's other log types are kept, and DATA_READ added" \
  '{"auditConfigs":[{"service":"secretmanager.googleapis.com","auditLogConfigs":[{"logType":"ADMIN_READ"},{"logType":"DATA_READ"}]}]}' \
  "$(merge '{"auditConfigs":[{"service":"secretmanager.googleapis.com","auditLogConfigs":[{"logType":"ADMIN_READ"}]}]}')"
already='{"auditConfigs":[{"service":"secretmanager.googleapis.com","auditLogConfigs":[{"logType":"DATA_READ"}]}]}'
assert_equal "a policy that already has it is unchanged" "$already" "$(merge "$already")"

echo "gcp-setup: all passed"
