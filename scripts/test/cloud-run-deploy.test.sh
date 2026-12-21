#!/usr/bin/env bash
# The Cloud Run deploy script, preview and release modes: real runs against a stub gcloud and a stub curl, first on
# PATH, which record every call and answer as each case sets, so nothing reaches Google and no credentials are needed.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/cloud-run-deploy.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
deploy="$root/scripts/cloud-run-deploy.sh"
project=test-project
connection="$project:europe-west1:test-db"
image="europe-west1-docker.pkg.dev/$project/warden-preview/warden:abc1234def5678"
release_image="europe-west1-docker.pkg.dev/$project/warden/warden:abc1234def5678"
publishable=pk_test_Y2ktcGxhY2Vob2xkZXIuY2xlcmsuYWNjb3VudHMuZGV2JA
# The GitHub app's client id (public), as the repository variable WARDEN_GITHUB_APP_CLIENT_ID holds it.
github_client_id=Iv23liExampleClientId0
# The stub reports two URLs for each service <s>: the deterministic one, https://<s>-123456789012.europe-west1.run.app
# (status.url), and the older hash one, https://<s>-abcdefghij-ew.a.run.app (in the run.googleapis.com/urls
# annotation).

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

# assert_no_match <what> <extended regex> <text>: no line of the text matches it.
assert_no_match() {
  if grep -qE -- "$2" <<<"$3"; then fail "$1: a line matches: $2"$'\n'"$(grep -E -- "$2" <<<"$3")"; fi
  pass "$1"
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# A checkout like the release workflow's: main is c1 → c2 → c3 in a bare origin, and side, off c1, is on no branch of
# origin. The script runs in it, and reads main's tip from origin.
fixture_git() {
  env -i HOME="$scratch" PATH=/usr/bin:/bin GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t \
    GIT_COMMITTER_EMAIL=t@example.com git -C "$scratch/repo" "$@"
}
git init -q --bare "$scratch/origin.git"
git init -q -b main "$scratch/repo"
fixture_git remote add origin "$scratch/origin.git"
fixture_git commit -q --allow-empty -m c1
c1=$(fixture_git rev-parse HEAD)
fixture_git commit -q --allow-empty -m c2
c2=$(fixture_git rev-parse HEAD)
fixture_git commit -q --allow-empty -m c3
c3=$(fixture_git rev-parse HEAD)
fixture_git push -q origin main
fixture_git checkout -q -b side "$c1"
fixture_git commit -q --allow-empty -m side
side=$(fixture_git rev-parse HEAD)
fixture_git checkout -q main
# rel_of <commit>: a release revision of that commit, as a release names it.
rel_of() { printf 'warden-rel-%s-9-1' "${1:0:7}"; }

# A stub gcloud: records each call, one per line, and answers as FAKE_MIGRATION says (ok, or fail: the job's
# execution fails the way `gcloud run jobs execute --wait` reports it). FAKE_DESCRIBE=fail makes reading the service
# fail, as when the deploy account can't; FAKE_DESCRIBE=nourl describes a service with no URL at all (no status.url,
# no annotation), as before its first revision is ready; FAKE_DESCRIBE=hashfirst gives the hash URL as status.url and
# the deterministic one second. FAKE_DAILY=fail makes updating the daily Job fail, and FAKE_SCAN=fail updating the
# Scan Job; FAKE_SCAN=missing makes describing the Scan Job fail, as before the setup script makes it.
# FAKE_PREVIEW_SCAN does the same for the preview Scan Job, warden-scan-preview. FAKE_REVISION=fail makes deploying a
# revision fail. The service's traffic is all on FAKE_SERVING (default: a release revision,
# <service>-rel-0000000-11-1, of a commit that isn't in the checkout), and FAKE_PREVIOUS, when set, is the revision
# tagged previous.
cat >"$scratch/gcloud" <<'FAKE'
#!/usr/bin/env bash
dir=$(dirname "$0")
printf 'gcloud %s\n' "$*" >>"$dir/calls"
case "$*" in
  "run services describe "*)
    service=$4
    case ${FAKE_DESCRIBE-} in
      fail)
        echo "ERROR: (gcloud.run.services.describe) PERMISSION_DENIED" >&2
        exit 1
        ;;
      nourl)
        echo "{\"metadata\":{\"name\":\"$service\",\"annotations\":{}},\"status\":{}}"
        exit 0
        ;;
    esac
    new="https://$service-123456789012.europe-west1.run.app"
    old="https://$service-abcdefghij-ew.a.run.app"
    # The annotation is a JSON list inside a JSON string, so its quotes are escaped.
    if [[ ${FAKE_DESCRIBE-} == hashfirst ]]; then
      first=$old
      urls="[\\\"$old\\\",\\\"$new\\\"]"
    else
      first=$new
      urls="[\\\"$new\\\",\\\"$old\\\"]"
    fi
    traffic="{\"revisionName\":\"${FAKE_SERVING:-$service-rel-0000000-11-1}\",\"percent\":100}"
    if [[ -n ${FAKE_PREVIOUS-} ]]; then
      traffic+=",{\"revisionName\":\"$FAKE_PREVIOUS\",\"tag\":\"previous\"}"
    fi
    cat <<JSON
{"metadata":{"name":"$service","annotations":{"run.googleapis.com/urls":"$urls"}},
 "status":{"url":"$first","traffic":[$traffic]}}
JSON
    ;;
  "run jobs execute "*)
    if [[ $FAKE_MIGRATION == fail ]]; then
      echo "ERROR: (gcloud.run.jobs.execute) The execution failed." >&2
      exit 1
    fi
    ;;
  "run jobs update warden-daily-expiry "*)
    if [[ ${FAKE_DAILY-} == fail ]]; then
      echo "ERROR: (gcloud.run.jobs.update) PERMISSION_DENIED" >&2
      exit 1
    fi
    ;;
  "run jobs update warden-scan "*)
    if [[ ${FAKE_SCAN-} == fail ]]; then
      echo "ERROR: (gcloud.run.jobs.update) PERMISSION_DENIED" >&2
      exit 1
    fi
    ;;
  "run jobs describe warden-scan "*)
    if [[ ${FAKE_SCAN-} == missing ]]; then
      echo "ERROR: (gcloud.run.jobs.describe) Cannot find job [warden-scan]." >&2
      exit 1
    fi
    echo '{"metadata":{"name":"warden-scan"}}'
    ;;
  "run jobs update warden-scan-preview "*)
    if [[ ${FAKE_PREVIEW_SCAN-} == fail ]]; then
      echo "ERROR: (gcloud.run.jobs.update) PERMISSION_DENIED" >&2
      exit 1
    fi
    ;;
  "run jobs describe warden-scan-preview "*)
    if [[ ${FAKE_PREVIEW_SCAN-} == missing ]]; then
      echo "ERROR: (gcloud.run.jobs.describe) Cannot find job [warden-scan-preview]." >&2
      exit 1
    fi
    echo '{"metadata":{"name":"warden-scan-preview"}}'
    ;;
  "run deploy "*)
    if [[ ${FAKE_REVISION-} == fail ]]; then
      echo "ERROR: (gcloud.run.deploy) Revision failed to become ready." >&2
      exit 1
    fi
    ;;
esac
exit 0
FAKE
# A stub curl: records each call, and writes FAKE_HEALTH as the status code curl's -w '%{http_code}' would.
cat >"$scratch/curl" <<'FAKE'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$(dirname "$0")/calls"
printf '%s' "$FAKE_HEALTH"
FAKE
chmod +x "$scratch/gcloud" "$scratch/curl"

# run_deploy <health> <migration> [VAR=value...] -- [arguments]: the script in the fixture checkout, with only the
# stubs, /usr/bin and /bin on PATH, the variables the workflow sets (GITHUB_SHA main's tip, c3) plus any given (VAR=
# unsets one), no wait between health tries. Its output (stdout and stderr) is in $out, its exit code in $code, the
# stubs' calls in $calls. DEPLOY_SCRIPT runs another copy of the script.
run_deploy() {
  local health=$1 migration=$2
  shift 2
  local vars=(GCP_PROJECT_ID="$project" CLOUD_SQL_CONNECTION="$connection" VITE_CLERK_PUBLISHABLE_KEY="$publishable"
    WARDEN_GITHUB_APP_CLIENT_ID="$github_client_id" GITHUB_SHA="$c3" GITHUB_RUN_NUMBER=12 GITHUB_RUN_ATTEMPT=1)
  while [[ $1 != -- ]]; do
    vars+=("$1")
    shift
  done
  shift
  : >"$scratch/calls"
  set +e
  out=$(cd "$scratch/repo" && env -i HOME="$scratch" PATH="$scratch:/usr/bin:/bin" FAKE_HEALTH="$health" \
    FAKE_MIGRATION="$migration" HEALTH_INTERVAL=0 "${vars[@]}" bash "${DEPLOY_SCRIPT:-$deploy}" "$@" 2>&1)
  code=$?
  set -e
  calls=$(cat "$scratch/calls")
}

# flag <name> <call>: the value of --name=... in that recorded call (no value has a space, but those spaced_flag
# reads).
flag() { grep -o -- "--$1=[^ ]*" <<<"$2" | head -1 | cut -d= -f2-; }
# spaced_flag <name> <call>: the value of --name=..., which may hold spaces, up to the next " --" in that call.
spaced_flag() {
  local rest=${2#* --$1=}
  [[ $rest != "$2" ]] || return 1
  printf '%s\n' "${rest%% --*}"
}
# What the migration job runs: the migrations, then the CVE snapshot, in one shell, stopping at the first failure.
readonly MIGRATE_JOB="sh -c,node server/src/migrate.ts && node server/src/modules/patch/cve-snapshot.ts"
# call_of <fixed prefix>: the first recorded call that starts with it; fails when none does.
call_of() {
  local found
  found=$(grep -F -- "$1" <<<"$calls" | head -1)
  [[ -n $found ]] || fail "no recorded call starts: $1"$'\n'"--- calls"$'\n'"$calls"
  printf '%s' "$found"
}
# line_no <fixed prefix>: the line number of the first recorded call containing it.
line_no() { grep -nF -- "$1" <<<"$calls" | head -1 | cut -d: -f1; }
# gcloud_dict <value>: a dict flag's value read the way gcloud reads it (`gcloud topic escaping`): a leading ^D^
# makes D the delimiter, otherwise a comma; each item is KEY=VALUE, split at the first =. One KEY=VALUE per line.
gcloud_dict() {
  local value=$1 delim=,
  if [[ $value =~ ^\^([^^]+)\^(.*)$ ]]; then
    delim=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
  fi
  awk -v RS="$delim" '{ sub(/\n$/, ""); print }' <<<"$value"
}
# assert_scan_job <what> <call> <image> <account> <database> <user> <password secret> [judge]: that recorded update
# sets the Scan Job's whole configuration afresh: <image>, `node server/src/scan-job.ts` as <account>, the Cloud SQL
# instance, one retry, an hour a task, <database> as <user> with the GitHub app's client id, and pinned secrets: the
# password and the GitHub app's private key, and with `judge` (WARDEN_JUDGE_KEYS set) the Judge's OpenRouter key and
# Langfuse keys too (#482). Never the app's client secret, which signs people in.
assert_scan_job() {
  local what=$1 call=$2 image=$3 account=$4 database=$5 user=$6 password=$7 judge=${8-} secrets expected
  assert_equal "$what runs the image" "$image" "$(flag image "$call")"
  assert_equal "$what runs as $account" "$account@$project.iam.gserviceaccount.com" \
    "$(flag service-account "$call")"
  assert_equal "$what runs node server/src/scan-job.ts" "node server/src/scan-job.ts" \
    "$(flag command "$call") $(flag args "$call")"
  assert_equal "$what has the Cloud SQL instance attached" "$connection" "$(flag set-cloudsql-instances "$call")"
  assert_equal "$what retries once" 1 "$(flag max-retries "$call")"
  assert_equal "$what's task may take an hour" 3600s "$(flag task-timeout "$call")"
  assert_equal "$what's plain values: as $user on $database, and the GitHub app's client id" \
    "PGHOST=/cloudsql/$connection
PGUSER=$user
PGDATABASE=$database
GITHUB_APP_CLIENT_ID=$github_client_id" \
    "$(gcloud_dict "$(flag set-env-vars "$call")")"
  secrets=$(gcloud_dict "$(flag set-secrets "$call")")
  expected="PGPASSWORD=$password
GITHUB_APP_PRIVATE_KEY=warden-github-app-private-key"
  if [[ $judge == judge ]]; then
    expected+="
OPENROUTER_API_KEY=warden-openrouter-api-key
LANGFUSE_PUBLIC_KEY=warden-langfuse-public-key
LANGFUSE_SECRET_KEY=warden-langfuse-secret-key"
    assert_equal "$what's five secrets: $password, the GitHub app's private key, and the Judge's three keys" \
      "$expected" "$(sed 's/:[^:]*$//' <<<"$secrets")"
  else
    assert_equal "$what's two secrets: $password and the GitHub app's private key, none of the Judge's" \
      "$expected" "$(sed 's/:[^:]*$//' <<<"$secrets")"
  fi
  assert_equal "each of $what's secrets is pinned to a version number" "" \
    "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$secrets" || true)"
}

# --- A preview named demo, everything answering well ---
run_deploy 200 ok -- "$image" preview demo
[[ $code == 0 ]] || fail "preview demo against the stubs failed (exit $code): $out"
pass "preview demo against the stubs exits 0"

job_deploy=$(call_of "gcloud run jobs deploy warden-migrate-preview ")
assert_equal "the migration job runs the image" "$image" "$(flag image "$job_deploy")"
assert_equal "the migration job runs as warden-preview-migrate" \
  "warden-preview-migrate@$project.iam.gserviceaccount.com" "$(flag service-account "$job_deploy")"
assert_equal "the migration job has the Cloud SQL instance attached" "$connection" \
  "$(flag set-cloudsql-instances "$job_deploy")"
assert_equal "the migration job runs the migrations, then the CVE snapshot loader" "$MIGRATE_JOB" \
  "$(flag command "$job_deploy") $(spaced_flag args "$job_deploy")"
assert_equal "the migration job's plain values: the preview set, as warden_preview_migrate on warden_preview" \
  "PGHOST=/cloudsql/$connection
WARDEN_DATABASE_ROLES=preview
PGUSER=warden_preview_migrate
PGDATABASE=warden_preview" \
  "$(gcloud_dict "$(flag set-env-vars "$job_deploy")")"
job_secrets=$(gcloud_dict "$(flag set-secrets "$job_deploy")")
[[ $job_secrets =~ ^PGPASSWORD=warden-db-preview-migrate-password:[1-9][0-9]*$ ]] ||
  fail "the migration job's only secret is PGPASSWORD, a pinned version of the preview migrate password: $job_secrets"
pass "the migration job's only secret is PGPASSWORD, a pinned version of the preview migrate password"

execute=$(call_of "gcloud run jobs execute warden-migrate-preview ")
assert_line "the script waits for the migration job" "--wait" "$execute"
service_deploy=$(call_of "gcloud run deploy warden-preview ")
(($(line_no "gcloud run jobs deploy") < $(line_no "gcloud run jobs execute"))) ||
  fail "the job is run before it's deployed"
(($(line_no "gcloud run jobs execute") < $(line_no "gcloud run deploy"))) ||
  fail "the revision is deployed before the migration job ends"
pass "the migration job is deployed, then run and waited for, before the revision is deployed"
assert_no_match "no call names roles.ts or the postgres password" 'roles\.ts|warden-db-password' "$calls"

assert_line "the revision gets no traffic" " --no-traffic" "$service_deploy"
assert_equal "the revision is tagged demo" demo "$(flag tag "$service_deploy")"
assert_equal "the revision's suffix is pre-demo-<sha7>-<run>" "pre-demo-${c3:0:7}-12-1" \
  "$(flag revision-suffix "$service_deploy")"
assert_equal "the revision runs the image" "$image" "$(flag image "$service_deploy")"
assert_equal "the revision runs as warden-preview-run" "warden-preview-run@$project.iam.gserviceaccount.com" \
  "$(flag service-account "$service_deploy")"
assert_equal "the revision has the Cloud SQL instance attached" "$connection" \
  "$(flag set-cloudsql-instances "$service_deploy")"
assert_no_match "no call uses an --update- flag" ' --update-' "$calls"

assert_equal "the revision's plain values, CLERK_AUTHORIZED_PARTIES the tag's two URLs comma-separated and intact, the preview Scan Job's name and the GitHub app's client id" \
  "PGHOST=/cloudsql/$connection
PGUSER=warden_preview_app
PGDATABASE=warden_preview
VITE_CLERK_PUBLISHABLE_KEY=$publishable
CLERK_AUTHORIZED_PARTIES=https://demo---warden-preview-123456789012.europe-west1.run.app,https://demo---warden-preview-abcdefghij-ew.a.run.app
WARDEN_SCAN_JOB=projects/$project/locations/europe-west1/jobs/warden-scan-preview
GITHUB_APP_CLIENT_ID=$github_client_id" \
  "$(gcloud_dict "$(flag set-env-vars "$service_deploy")")"
service_secrets=$(gcloud_dict "$(flag set-secrets "$service_deploy")")
# A preview shares the live read-only GitHub app (#275): the same two secrets as a release's revision.
assert_equal "the revision's secrets: the preview app password, the two Clerk keys, the GitHub app's two and the preview pseudonym and profile secrets keys" \
  "PGPASSWORD=warden-db-preview-app-password
CLERK_SECRET_KEY=warden-clerk-secret
CLERK_JWT_KEY=warden-clerk-jwt-key
GITHUB_APP_CLIENT_SECRET=warden-github-app-client-secret
GITHUB_APP_PRIVATE_KEY=warden-github-app-private-key
WARDEN_PSEUDONYM_KEY=warden-preview-pseudonym-key
WARDEN_PROFILE_SECRETS_KEY=warden-preview-profile-secrets-key" \
  "$(sed 's/:[^:]*$//' <<<"$service_secrets")"
assert_equal "each of the revision's secrets is pinned to a version number" "" \
  "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$service_secrets" || true)"
# The pseudonym key (#185): a preview has its own, so its pseudonyms can't be matched against live ones.
assert_equal "the revision's pseudonym key is pinned at version 1" "1" \
  "$(grep '^WARDEN_PSEUDONYM_KEY=' <<<"$service_secrets" | sed 's/.*://')"
assert_no_match "no call of a preview names the live pseudonym key" 'warden-pseudonym-key' "$calls"
assert_no_match "the preview's revision gets neither the Judge's OpenRouter key nor a Langfuse key" \
  'openrouter|OPENROUTER|langfuse|LANGFUSE' "$service_deploy"
assert_no_match "no job of a preview (migration or Scan) gets a pseudonym key" 'pseudonym|PSEUDONYM' \
  "$(grep -F 'gcloud run jobs ' <<<"$calls")"
# The profile secrets key (#807): a preview has its own, so preview code can't open a live profile's Application key.
assert_equal "the revision's profile secrets key is pinned at version 1" "1" \
  "$(grep '^WARDEN_PROFILE_SECRETS_KEY=' <<<"$service_secrets" | sed 's/.*://')"
assert_no_match "no call of a preview names the live profile secrets key" 'warden-profile-secrets-key' "$calls"
assert_no_match "no job of a preview (migration or Scan) gets a profile secrets key" 'profile-secrets|PROFILE_SECRETS' \
  "$(grep -F 'gcloud run jobs ' <<<"$calls")"

assert_line "the health gate calls /api/health on the tag's URL" \
  "https://demo---warden-preview-123456789012.europe-west1.run.app/api/health" "$(grep '^curl ' <<<"$calls")"
assert_line "after a 200, the script prints the tagged URL" \
  "https://demo---warden-preview-123456789012.europe-west1.run.app" "$out"

(($(line_no "gcloud run jobs describe warden-scan-preview ") < $(line_no "gcloud run jobs deploy warden-migrate-preview "))) ||
  fail "the migration runs before the preview Scan Job is found"
pass "the preview Scan Job is found before anything is migrated or deployed"
# Before the revision, whose tagged URL starts Scans as soon as it's up (decided on #275).
(($(line_no "gcloud run jobs execute warden-migrate-preview ") < $(line_no "gcloud run jobs update warden-scan-preview "))) ||
  fail "the preview Scan Job is updated before the migration ends"
(($(line_no "gcloud run jobs update warden-scan-preview ") < $(line_no "gcloud run deploy warden-preview "))) ||
  fail "the revision is deployed before the preview Scan Job is updated"
pass "the preview Scan Job is updated after the migration, before the revision is deployed"
assert_scan_job "the preview Scan Job" "$(call_of "gcloud run jobs update warden-scan-preview ")" "$image" \
  warden-preview-scan warden_preview warden_preview_app warden-db-preview-app-password

assert_no_match "no call moves traffic" 'update-traffic' "$calls"
assert_no_match "no call names the warden service" '^gcloud .* warden( |$)' "$calls"
assert_no_match "no call names a live account" '(^|[^-])warden-(run|migrate|deploy|daily|scan|scheduler)@' "$calls"
assert_no_match "no call names the daily Job" 'warden-daily-expiry' "$calls"
assert_no_match "no call names the live Scan Job" 'warden-scan($|[^-])' "$calls"
assert_no_match "no call names the live migration job" 'warden-migrate( |$)' "$calls"
assert_no_match "no call names a live database secret" 'warden-db-(app|migrate|admin)-password' "$calls"

# --- A preview with no preview Scan Job yet (the setup script not rerun): nothing is migrated or deployed ---
run_deploy 200 ok FAKE_PREVIEW_SCAN=missing -- "$image" preview demo
assert_equal "preview, with no preview Scan Job: exit 1" 1 "$code"
assert_line "preview, with no preview Scan Job: names the Job" "warden-scan-preview" "$out"
assert_line "preview, with no preview Scan Job: says to rerun the setup script" "rerun scripts/gcp-setup.sh" "$out"
assert_no_match "preview, with no preview Scan Job: nothing is migrated, deployed or updated" \
  '^gcloud run (jobs (deploy|execute|update)|deploy) ' "$calls"

# --- A preview whose Scan Job update fails: the run names warden-scan-preview, and no revision is deployed ---
run_deploy 200 ok FAKE_PREVIEW_SCAN=fail -- "$image" preview demo
assert_equal "preview, with the preview Scan Job's update failing: exit 1" 1 "$code"
assert_line "preview, with the preview Scan Job's update failing: names the Job" "warden-scan-preview" "$out"
assert_no_match "preview, with the preview Scan Job's update failing: no revision is deployed" \
  '^gcloud run deploy ' "$calls"

# --- A service whose status.url is the hash URL: the run still prints the deterministic tagged URL to open ---
run_deploy 200 ok FAKE_DESCRIBE=hashfirst -- "$image" preview demo
assert_equal "preview, with the hash URL first: exit 0" 0 "$code"
assert_line "preview, with the hash URL first: prints the deterministic tagged URL" \
  "https://demo---warden-preview-123456789012.europe-west1.run.app" "$out"

# --- update_scan_job refuses a mode it doesn't know, or a preview without its names, before any gcloud call ---
# scan_job_call <arguments...>: update_scan_job, from the library alone, with the stubs first on PATH; its output in
# $out, its exit code in $code, the stubs' calls in $calls.
scan_job_call() {
  : >"$scratch/calls"
  set +e
  out=$(env -i HOME="$scratch" PATH="$scratch:/usr/bin:/bin" GCP_PROJECT_ID="$project" \
    CLOUD_SQL_CONNECTION="$connection" WARDEN_GITHUB_APP_CLIENT_ID="$github_client_id" bash --norc -c \
    'set -euo pipefail; PROGRAM=test; USAGE=usage; source "$0"; update_scan_job "$@"' \
    "$root/scripts/lib/cloud-run.sh" "$@" 2>&1)
  code=$?
  set -e
  calls=$(cat "$scratch/calls")
}
scan_job_call "$image" staging
assert_equal "update_scan_job with the mode staging: exit 1" 1 "$code"
assert_line "update_scan_job with the mode staging: names it" "staging" "$out"
assert_equal "update_scan_job with the mode staging: no gcloud call" "" "$calls"
scan_job_call "$image" preview
assert_equal "update_scan_job preview with no names: exit 1" 1 "$code"
assert_equal "update_scan_job preview with no names: no gcloud call" "" "$calls"

# --- The longest name a tag may have (20 characters) is taken ---
run_deploy 200 ok -- "$image" preview a234567890123456789z
assert_equal "a 20-character name: exit 0" 0 "$code"

# --- No 200 from the health gate ---
run_deploy 503 ok -- "$image" preview demo
assert_equal "with the tag's URL answering 503: exit 1" 1 "$code"
assert_line "with the tag's URL answering 503: says the health check failed" "/api/health" "$out"
(($(grep -c '^curl ' <<<"$calls") > 1)) || fail "the health gate didn't retry"
pass "the health gate retries before giving up"

# --- A preview that fails after its Scan Job took the image: the run says warden-scan-preview runs it now ---
# No 200 from the health gate.
run_deploy 503 ok HEALTH_ATTEMPTS=1 -- "$image" preview demo
assert_equal "preview, with no 200 from the health gate: exit 1" 1 "$code"
assert_line "preview, with no 200 from the health gate: names the Scan Job" "warden-scan-preview" "$out"
assert_line "preview, with no 200 from the health gate: says to push a working preview" "push a working preview" "$out"
# The revision's deploy fails.
run_deploy 200 ok FAKE_REVISION=fail -- "$image" preview demo
assert_equal "preview, with the revision's deploy failing: exit 1" 1 "$code"
assert_line "preview, with the revision's deploy failing: names the Scan Job" "warden-scan-preview" "$out"
assert_line "preview, with the revision's deploy failing: says to push a working preview" "push a working preview" \
  "$out"
assert_no_match "preview, with the revision's deploy failing: the health gate isn't called" '^curl ' "$calls"

# --- The migration job fails ---
run_deploy 200 fail -- "$image" preview demo
assert_equal "with the migration job failing: exit 1" 1 "$code"
assert_no_match "with the migration job failing: no revision is deployed" '^gcloud run deploy ' "$calls"
assert_no_match "with the migration job failing: the health gate isn't called" '^curl ' "$calls"

# --- The service's URLs can't be read ---
run_deploy 200 ok FAKE_DESCRIBE=fail -- "$image" preview demo
assert_equal "with the service's URLs unreadable: exit 1" 1 "$code"
assert_line "with the service's URLs unreadable: says so" "couldn't read warden-preview's URLs" "$out"
assert_no_match "with the service's URLs unreadable: no job or revision is deployed" '^gcloud run (jobs )?deploy ' \
  "$calls"

# --- The service reports no URL: jq reads a missing status.url as null, which is no URL ---
for mode in "preview demo" release; do
  # shellcheck disable=SC2086 # the mode and its name are two words
  run_deploy 200 ok FAKE_DESCRIBE=nourl -- "$image" $mode
  assert_equal "$mode, with the service reporting no URL: exit 1" 1 "$code"
  assert_line "$mode, with the service reporting no URL: says so" "reports no URL" "$out"
  assert_no_match "$mode, with the service reporting no URL: no job or revision is deployed" \
    '^gcloud run (jobs )?deploy ' "$calls"
done

# --- A release, everything answering well ---
run_deploy 200 ok -- "$release_image" release
[[ $code == 0 ]] || fail "release against the stubs failed (exit $code): $out"
pass "release against the stubs exits 0"

job_deploy=$(call_of "gcloud run jobs deploy warden-migrate ")
assert_equal "release: the migration job runs the image" "$release_image" "$(flag image "$job_deploy")"
assert_equal "release: the migration job runs as warden-migrate" \
  "warden-migrate@$project.iam.gserviceaccount.com" "$(flag service-account "$job_deploy")"
assert_equal "release: the migration job has the Cloud SQL instance attached" "$connection" \
  "$(flag set-cloudsql-instances "$job_deploy")"
assert_equal "release: the migration job runs the migrations, then the CVE snapshot loader" "$MIGRATE_JOB" \
  "$(flag command "$job_deploy") $(spaced_flag args "$job_deploy")"
assert_equal "release: the migration job's plain values: the live set, as warden_migrate on warden" \
  "PGHOST=/cloudsql/$connection
WARDEN_DATABASE_ROLES=live
PGUSER=warden_migrate
PGDATABASE=warden" \
  "$(gcloud_dict "$(flag set-env-vars "$job_deploy")")"
job_secrets=$(gcloud_dict "$(flag set-secrets "$job_deploy")")
[[ $job_secrets =~ ^PGPASSWORD=warden-db-migrate-password:[1-9][0-9]*$ ]] ||
  fail "release: the migration job's only secret is PGPASSWORD, a pinned version of the migrate password: $job_secrets"
pass "release: the migration job's only secret is PGPASSWORD, a pinned version of the migrate password"
assert_line "release: the script waits for the migration job" "--wait" \
  "$(call_of "gcloud run jobs execute warden-migrate ")"
(($(line_no "gcloud run jobs deploy warden-migrate ") < $(line_no "gcloud run jobs execute warden-migrate "))) ||
  fail "release: the job is run before it's deployed"
(($(line_no "gcloud run jobs execute warden-migrate ") < $(line_no "gcloud run deploy warden "))) ||
  fail "release: the revision is deployed before the migration job ends"
pass "release: the migration job is deployed, then run and waited for, before the revision is deployed"
assert_no_match "release: no call names roles.ts or the postgres password" 'roles\.ts|warden-db-password' "$calls"

service_deploy=$(call_of "gcloud run deploy warden ")
assert_line "release: the revision gets no traffic" " --no-traffic" "$service_deploy"
assert_equal "release: the revision is tagged candidate" candidate "$(flag tag "$service_deploy")"
assert_equal "release: the revision's suffix is rel-<sha7>-<run>-<attempt>" "rel-${c3:0:7}-12-1" \
  "$(flag revision-suffix "$service_deploy")"
assert_equal "release: the revision runs the image" "$release_image" "$(flag image "$service_deploy")"
assert_equal "release: the revision runs as warden-run" "warden-run@$project.iam.gserviceaccount.com" \
  "$(flag service-account "$service_deploy")"
assert_equal "release: the revision has the Cloud SQL instance attached" "$connection" \
  "$(flag set-cloudsql-instances "$service_deploy")"
assert_no_match "release: neither the job nor the revision deploy uses an --update- flag" ' --update-' \
  "$job_deploy"$'\n'"$service_deploy"
assert_equal "release: the revision's plain values, CLERK_AUTHORIZED_PARTIES the service's two URLs comma-separated and intact, the Scan Job's name and the GitHub app's client id" \
  "PGHOST=/cloudsql/$connection
PGUSER=warden_app
PGDATABASE=warden
VITE_CLERK_PUBLISHABLE_KEY=$publishable
CLERK_AUTHORIZED_PARTIES=https://warden-123456789012.europe-west1.run.app,https://warden-abcdefghij-ew.a.run.app
WARDEN_SCAN_JOB=projects/$project/locations/europe-west1/jobs/warden-scan
GITHUB_APP_CLIENT_ID=$github_client_id" \
  "$(gcloud_dict "$(flag set-env-vars "$service_deploy")")"
service_secrets=$(gcloud_dict "$(flag set-secrets "$service_deploy")")
assert_equal "release: the revision's secrets: the app password, the two Clerk keys, the GitHub app's two and the pseudonym and profile secrets keys" \
  "PGPASSWORD=warden-db-app-password
CLERK_SECRET_KEY=warden-clerk-secret
CLERK_JWT_KEY=warden-clerk-jwt-key
GITHUB_APP_CLIENT_SECRET=warden-github-app-client-secret
GITHUB_APP_PRIVATE_KEY=warden-github-app-private-key
WARDEN_PSEUDONYM_KEY=warden-pseudonym-key
WARDEN_PROFILE_SECRETS_KEY=warden-profile-secrets-key" \
  "$(sed 's/:[^:]*$//' <<<"$service_secrets")"
assert_equal "release: the revision's pseudonym key is pinned at version 1 (#185)" "1" \
  "$(grep '^WARDEN_PSEUDONYM_KEY=' <<<"$service_secrets" | sed 's/.*://')"
assert_no_match "release: no job (migration, Scan or daily) gets a pseudonym key" 'pseudonym|PSEUDONYM' \
  "$(grep -F 'gcloud run jobs ' <<<"$calls")"
assert_equal "release: the revision's profile secrets key is pinned at version 1 (#807)" "1" \
  "$(grep '^WARDEN_PROFILE_SECRETS_KEY=' <<<"$service_secrets" | sed 's/.*://')"
assert_no_match "release: no job (migration, Scan or daily) gets a profile secrets key" 'profile-secrets|PROFILE_SECRETS' \
  "$(grep -F 'gcloud run jobs ' <<<"$calls")"
assert_no_match "release: no call names a preview's profile secrets key" 'warden-preview-profile-secrets-key' "$calls"
assert_no_match "release: the revision gets neither the Judge's OpenRouter key nor a Langfuse key" \
  'openrouter|OPENROUTER|langfuse|LANGFUSE' "$service_deploy"
assert_equal "release: the GitHub app's secrets are pinned at version 1, as #132 makes them" \
  "GITHUB_APP_CLIENT_SECRET=warden-github-app-client-secret:1
GITHUB_APP_PRIVATE_KEY=warden-github-app-private-key:1" \
  "$(grep '^GITHUB_APP_' <<<"$service_secrets")"
assert_equal "release: each of the revision's secrets is pinned to a version number" "" \
  "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$service_secrets" || true)"

assert_line "release: the health gate calls /api/health on the candidate tag's URL" \
  "https://candidate---warden-123456789012.europe-west1.run.app/api/health" "$(grep '^curl ' <<<"$calls")"
traffic=$(call_of "gcloud run services update-traffic warden ")
assert_equal "release: traffic moves, all of it, to the new revision by name" "warden-rel-${c3:0:7}-12-1=100" \
  "$(flag to-revisions "$traffic")"
assert_equal "release: the same call tags the release that was serving previous, for a rollback" \
  "previous=warden-rel-0000000-11-1" "$(flag update-tags "$traffic")"
assert_no_match "release: no call moves traffic to the latest revision" '--to-latest' "$calls"
(($(line_no "curl ") < $(line_no "gcloud run services update-traffic"))) ||
  fail "release: traffic moves before the health gate answers"
pass "release: traffic moves after the health gate's 200"

daily=$(call_of "gcloud run jobs update warden-daily-expiry ")
(($(line_no "gcloud run services update-traffic") < $(line_no "gcloud run jobs update warden-daily-expiry "))) ||
  fail "release: the daily Job is updated before traffic moves"
pass "release: the daily Job is updated after traffic moves"
assert_equal "release: the daily Job runs the release's image" "$release_image" "$(flag image "$daily")"
assert_equal "release: the daily Job runs as warden-daily" "warden-daily@$project.iam.gserviceaccount.com" \
  "$(flag service-account "$daily")"
assert_equal "release: the daily Job runs node server/src/daily-expiry.ts" "node server/src/daily-expiry.ts" \
  "$(flag command "$daily") $(flag args "$daily")"
assert_equal "release: the daily Job has the Cloud SQL instance attached" "$connection" \
  "$(flag set-cloudsql-instances "$daily")"
assert_equal "release: the daily Job retries once" 1 "$(flag max-retries "$daily")"
assert_equal "release: the daily Job's plain values: as warden_app on warden, starting Judge runs as warden-scan (#499)" \
  "PGHOST=/cloudsql/$connection
PGUSER=warden_app
PGDATABASE=warden
WARDEN_SCAN_JOB=projects/$project/locations/europe-west1/jobs/warden-scan" \
  "$(gcloud_dict "$(flag set-env-vars "$daily")")"
daily_secrets=$(gcloud_dict "$(flag set-secrets "$daily")")
assert_equal "release: the daily Job's secrets: the app password and the admin password, no model or Langfuse key" \
  "PGPASSWORD=warden-db-app-password
WARDEN_ADMIN_PASSWORD=warden-db-admin-password" \
  "$(sed 's/:[^:]*$//' <<<"$daily_secrets")"
assert_equal "release: each of the daily Job's secrets is pinned to a version number" "" \
  "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$daily_secrets" || true)"

(($(line_no "gcloud run jobs describe warden-scan ") < $(line_no "gcloud run jobs deploy warden-migrate "))) ||
  fail "release: the migration runs before the Scan Job is found"
pass "release: the Scan Job is found before anything is migrated or deployed"
scan=$(call_of "gcloud run jobs update warden-scan ")
(($(line_no "curl ") < $(line_no "gcloud run jobs update warden-scan "))) ||
  fail "release: the Scan Job is updated before the health gate answers"
(($(line_no "gcloud run jobs update warden-scan ") < $(line_no "gcloud run services update-traffic"))) ||
  fail "release: traffic moves before the Scan Job is updated"
pass "release: the Scan Job is updated after the health gate, before traffic moves"
assert_scan_job "release: the Scan Job" "$scan" "$release_image" warden-scan warden warden_app warden-db-app-password

assert_no_match "release: no call names Cloud Scheduler" '^gcloud scheduler' "$calls"
assert_no_match "release: no call names a preview service, job or account" \
  'warden-preview|warden-(migrate|scan)-preview' "$calls"
assert_line "release: after the traffic move, the script prints the service's URL" \
  "https://warden-123456789012.europe-west1.run.app" "$out"
assert_line "release: the last line names the Scan Job" "warden-scan" "$(tail -1 <<<"$out")"

# --- The write app (#334): optional, switched on by WARDEN_GITHUB_WRITE_APP_CLIENT_ID, for the service alone ---
# A preview shares the live write app (#224), as it shares the read-only one. No Scan Job ever gets a write-app value.
write_client_id=Iv23liWRITE00000000
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview scan_job=warden-scan-preview
    scan_names=(warden-preview-scan warden_preview warden_preview_app warden-db-preview-app-password)
  else
    args=("$release_image" release) service=warden scan_job=warden-scan
    scan_names=(warden-scan warden warden_app warden-db-app-password)
  fi

  run_deploy 200 ok WARDEN_GITHUB_WRITE_APP_CLIENT_ID="$write_client_id" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with the write app against the stubs failed (exit $code): $out"
  pass "$mode with the write app: exits 0"
  service_deploy=$(call_of "gcloud run deploy $service ")
  assert_equal "$mode with the write app: the revision's plain values gain its client id" \
    "GITHUB_WRITE_APP_CLIENT_ID=$write_client_id" \
    "$(gcloud_dict "$(flag set-env-vars "$service_deploy")" | grep '^GITHUB_WRITE_APP_')"
  service_secrets=$(gcloud_dict "$(flag set-secrets "$service_deploy")")
  assert_equal "$mode with the write app: the revision's secrets gain its two, pinned at version 1" \
    "GITHUB_WRITE_APP_CLIENT_SECRET=warden-github-write-app-client-secret:1
GITHUB_WRITE_APP_PRIVATE_KEY=warden-github-write-app-private-key:1" \
    "$(grep '^GITHUB_WRITE_APP_' <<<"$service_secrets")"
  assert_equal "$mode with the write app: each of the revision's secrets is pinned to a version number" "" \
    "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$service_secrets" || true)"
  scan=$(call_of "gcloud run jobs update $scan_job ")
  assert_scan_job "$mode with the write app: the Scan Job" "$scan" "${args[0]}" "${scan_names[@]}"
  assert_no_match "$mode with the write app: no job (migration, Scan or daily) gets a write-app value" \
    'GITHUB_WRITE_APP|write-app' "$(grep -F 'gcloud run jobs ' <<<"$calls")"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_GITHUB_WRITE_APP_CLIENT_ID= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with the write app's client id $setting failed (exit $code): $out"
    pass "$mode with the write app's client id $setting: exits 0"
    assert_no_match "$mode with the write app's client id $setting: no call names the write app" \
      'GITHUB_WRITE_APP|write-app' "$calls"
  done
done

# --- Guard Local's release repo (#704): optional, two plain values for the service alone ---
# Set, the revision's Guard Local routes read the release repo through the read-only app; unset or empty, they answer
# 503. No job (migration, Scan or daily) ever gets either. Between them the two modes take the edges of the form the
# script checks and loadConfig reads (#733): `_`, `.` and `-` in a repo, and the largest safe installation id.
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview
    release_repo=Some_Org/repo.name-2 release_installation=9007199254740991
  else
    args=("$release_image" release) service=warden
    release_repo=warden-owner/warden release_installation=12345678
  fi

  run_deploy 200 ok WARDEN_GUARD_LOCAL_RELEASE_REPO="$release_repo" \
    WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID="$release_installation" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with Guard Local's release repo against the stubs failed (exit $code): $out"
  pass "$mode with Guard Local's release repo: exits 0"
  assert_equal "$mode with Guard Local's release repo: the revision's plain values gain both" \
    "GUARD_LOCAL_RELEASE_INSTALLATION_ID=$release_installation
GUARD_LOCAL_RELEASE_REPO=$release_repo" \
    "$(gcloud_dict "$(flag set-env-vars "$(call_of "gcloud run deploy $service ")")" | grep '^GUARD_LOCAL_' | sort)"
  assert_no_match "$mode with Guard Local's release repo: no job (migration, Scan or daily) gets it" \
    'GUARD_LOCAL' "$(grep -F 'gcloud run jobs ' <<<"$calls")"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_GUARD_LOCAL_RELEASE_REPO= WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with Guard Local's release repo $setting failed (exit $code): $out"
    pass "$mode with Guard Local's release repo $setting: exits 0"
    assert_no_match "$mode with Guard Local's release repo $setting: no call names it" 'GUARD_LOCAL' "$calls"
  done
done

# --- Who may create a new Team (#732): optional, one plain value for the service alone ---
# Set, the revision gets WARDEN_TEAM_CREATORS as given, its comma and space included (dict's @ keeps it whole); unset
# or empty, it gets none, and its list is empty. No job (migration, Scan or daily) ever gets it. The
# list is config.test.ts's valid one, with a space after the comma.
team_creators="user_2abc, user_e2e_ada"
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview
  else
    args=("$release_image" release) service=warden
  fi

  run_deploy 200 ok WARDEN_TEAM_CREATORS="$team_creators" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with the Team creators against the stubs failed (exit $code): $out"
  pass "$mode with the Team creators: exits 0"
  assert_equal "$mode with the Team creators: the revision's plain values hold the list whole" \
    "WARDEN_TEAM_CREATORS=$team_creators" \
    "$(gcloud_dict "$(spaced_flag set-env-vars "$(call_of "gcloud run deploy $service ")")" |
      grep '^WARDEN_TEAM_CREATORS=')"
  assert_no_match "$mode with the Team creators: no job (migration, Scan or daily) gets them" \
    'TEAM_CREATORS' "$(grep -F 'gcloud run jobs ' <<<"$calls")"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_TEAM_CREATORS= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with the Team creators $setting failed (exit $code): $out"
    pass "$mode with the Team creators $setting: exits 0"
    assert_no_match "$mode with the Team creators $setting: no call names them" 'TEAM_CREATORS' "$calls"
  done
done

# --- Who reads Feedback (#1712): optional, one plain value for the service alone ---
# Set, the revision gets WARDEN_OPERATORS as given, as the Team creators list; unset or empty, it gets none, and nobody
# reads Feedback. No job (migration, Scan or daily) ever gets it.
operators="user_2abc, user_e2e_edith"
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview
  else
    args=("$release_image" release) service=warden
  fi

  run_deploy 200 ok WARDEN_OPERATORS="$operators" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with the Operators against the stubs failed (exit $code): $out"
  pass "$mode with the Operators: exits 0"
  assert_equal "$mode with the Operators: the revision's plain values hold the list whole" \
    "WARDEN_OPERATORS=$operators" \
    "$(gcloud_dict "$(spaced_flag set-env-vars "$(call_of "gcloud run deploy $service ")")" |
      grep '^WARDEN_OPERATORS=')"
  assert_no_match "$mode with the Operators: no job (migration, Scan or daily) gets them" \
    'OPERATORS' "$(grep -F 'gcloud run jobs ' <<<"$calls")"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_OPERATORS= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with the Operators $setting failed (exit $code): $out"
    pass "$mode with the Operators $setting: exits 0"
    assert_no_match "$mode with the Operators $setting: no call names them" 'OPERATORS' "$calls"
  done
done

# --- The Total spending limit (#1710): optional, one plain value for the service and the mode's Scan Job ---
# Set, the revision (Ask Warden) and the mode's Scan Job (a Judge run) get WARDEN_TOTAL_SPENDING_LIMIT_USD as given;
# unset or empty, neither gets it, and the server's default, $0.50, holds. The migration and daily Jobs never get it.
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview scan_job=warden-scan-preview
  else
    args=("$release_image" release) service=warden scan_job=warden-scan
  fi

  run_deploy 200 ok WARDEN_TOTAL_SPENDING_LIMIT_USD=0.01 -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with a Total spending limit against the stubs failed (exit $code): $out"
  pass "$mode with a Total spending limit: exits 0"
  assert_equal "$mode with a Total spending limit: the revision's plain values hold it" \
    "WARDEN_TOTAL_SPENDING_LIMIT_USD=0.01" \
    "$(gcloud_dict "$(spaced_flag set-env-vars "$(call_of "gcloud run deploy $service ")")" |
      grep '^WARDEN_TOTAL_SPENDING_LIMIT_USD=')"
  assert_equal "$mode with a Total spending limit: $scan_job's plain values hold it" \
    "WARDEN_TOTAL_SPENDING_LIMIT_USD=0.01" \
    "$(gcloud_dict "$(flag set-env-vars "$(call_of "gcloud run jobs update $scan_job ")")" |
      grep '^WARDEN_TOTAL_SPENDING_LIMIT_USD=')"
  assert_no_match "$mode with a Total spending limit: no other job (migration or daily) gets it" \
    'TOTAL_SPENDING' "$(grep -F 'gcloud run jobs ' <<<"$calls" | grep -vF "gcloud run jobs update $scan_job ")"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_TOTAL_SPENDING_LIMIT_USD= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with the Total spending limit $setting failed (exit $code): $out"
    pass "$mode with the Total spending limit $setting: exits 0"
    assert_no_match "$mode with the Total spending limit $setting: no call names it" 'TOTAL_SPENDING' "$calls"
  done
done

# --- The Team creation limit and its Discord server (#900): optional, two plain values for the service alone ---
# Set, the revision gets each as given; unset or empty, it gets none, and the server's default holds (discord with no
# Discord server: the Team creators list alone). No job (migration, Scan or daily) ever gets either.
discord_server_id=12345678901234567
# revision_values <service>: the plain values the recorded deploy of <service>'s revision sets.
revision_values() { gcloud_dict "$(flag set-env-vars "$(call_of "gcloud run deploy $1 ")")"; }
# team_creation_values <service>: those of its plain values that are Team creation settings, in their order.
team_creation_values() { revision_values "$1" | grep -E '^WARDEN_(TEAM_CREATION_LIMIT|DISCORD_SERVER_ID)='; }
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview
  else
    args=("$release_image" release) service=warden
  fi

  run_deploy 200 ok WARDEN_TEAM_CREATION_LIMIT=open WARDEN_DISCORD_SERVER_ID="$discord_server_id" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with open and a Discord server against the stubs failed (exit $code): $out"
  pass "$mode with open and a Discord server: exits 0"
  assert_equal "$mode with open and a Discord server: the revision's plain values gain both, as given" \
    "WARDEN_TEAM_CREATION_LIMIT=open
WARDEN_DISCORD_SERVER_ID=$discord_server_id" \
    "$(team_creation_values "$service")"
  assert_no_match "$mode with open and a Discord server: no job (migration, Scan or daily) gets either" \
    'TEAM_CREATION_LIMIT|DISCORD_SERVER_ID' "$(grep -F 'gcloud run jobs ' <<<"$calls")"

  # discord with no Discord server is the server's list-alone case, not a mistake.
  run_deploy 200 ok WARDEN_TEAM_CREATION_LIMIT=discord -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with discord and no Discord server failed (exit $code): $out"
  pass "$mode with discord and no Discord server: exits 0"
  assert_equal "$mode with discord and no Discord server: the revision gets the limit alone" \
    "WARDEN_TEAM_CREATION_LIMIT=discord" \
    "$(team_creation_values "$service")"
  assert_no_match "$mode with discord and no Discord server: no call names a Discord server" \
    'DISCORD_SERVER_ID' "$calls"

  run_deploy 200 ok WARDEN_DISCORD_SERVER_ID="$discord_server_id" -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with a Discord server and no limit failed (exit $code): $out"
  pass "$mode with a Discord server and no limit: exits 0"
  assert_equal "$mode with a Discord server and no limit: the revision gets the server alone" \
    "WARDEN_DISCORD_SERVER_ID=$discord_server_id" \
    "$(team_creation_values "$service")"
  assert_no_match "$mode with a Discord server and no limit: no call names the limit" 'TEAM_CREATION_LIMIT' "$calls"

  for setting in unset empty; do
    if [[ $setting == unset ]]; then
      run_deploy 200 ok -- "${args[@]}"
    else
      run_deploy 200 ok WARDEN_TEAM_CREATION_LIMIT= WARDEN_DISCORD_SERVER_ID= -- "${args[@]}"
    fi
    [[ $code == 0 ]] || fail "$mode with the limit and the Discord server $setting failed (exit $code): $out"
    pass "$mode with the limit and the Discord server $setting: exits 0"
    assert_no_match "$mode with the limit and the Discord server $setting: no call names either" \
      'TEAM_CREATION_LIMIT|DISCORD_SERVER_ID' "$calls"
  done
done

# --- The Judge's keys (#482): optional, switched on by WARDEN_JUDGE_KEYS, for the Scan Job and the revision ---
# Until the owner has made the three secrets, a deploy that pinned them would fail; unset, the Scan Job runs without
# them, and a Judge run stops on its own ConfigError naming OPENROUTER_API_KEY. Ask Warden (#1135) calls OpenRouter
# from the service, so the revision gets the same three, in both modes: a preview shares the live keys.
for mode in preview release; do
  if [[ $mode == preview ]]; then
    args=("$image" preview demo) service=warden-preview scan_job=warden-scan-preview
    scan_names=(warden-preview-scan warden_preview warden_preview_app warden-db-preview-app-password)
  else
    args=("$release_image" release) service=warden scan_job=warden-scan
    scan_names=(warden-scan warden warden_app warden-db-app-password)
  fi

  run_deploy 200 ok WARDEN_JUDGE_KEYS=on -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with the Judge's keys against the stubs failed (exit $code): $out"
  pass "$mode with the Judge's keys: exits 0"
  assert_scan_job "$mode with the Judge's keys: the Scan Job" "$(call_of "gcloud run jobs update $scan_job ")" \
    "${args[0]}" "${scan_names[@]}" judge
  service_secrets=$(gcloud_dict "$(flag set-secrets "$(call_of "gcloud run deploy $service ")")")
  assert_equal "$mode with the Judge's keys: the revision's secrets gain the Judge's three, pinned (the OpenRouter key at version 2)" \
    "OPENROUTER_API_KEY=warden-openrouter-api-key:2
LANGFUSE_PUBLIC_KEY=warden-langfuse-public-key:1
LANGFUSE_SECRET_KEY=warden-langfuse-secret-key:1" \
    "$(grep -E '^(OPENROUTER|LANGFUSE)_' <<<"$service_secrets")"
  assert_equal "$mode with the Judge's keys: each of the revision's secrets is pinned to a version number" "" \
    "$(grep -vE '^[A-Z_]+=[a-z-]+:[1-9][0-9]*$' <<<"$service_secrets" || true)"
  assert_no_match "$mode with the Judge's keys: no migration job gets a model or Langfuse secret" \
    'OPENROUTER|LANGFUSE|openrouter|langfuse' "$(grep -F 'gcloud run jobs deploy ' <<<"$calls")"
  if [[ $mode == release ]]; then
    # The daily Job starts Judge runs as the Scan Job, which reads its own keys (#499).
    daily=$(call_of "gcloud run jobs update warden-daily-expiry ")
    assert_line "release with the Judge's keys: the daily Job names the Scan Job in WARDEN_SCAN_JOB" \
      "WARDEN_SCAN_JOB=projects/$project/locations/europe-west1/jobs/warden-scan" \
      "$(gcloud_dict "$(flag set-env-vars "$daily")")"
    assert_no_match "release with the Judge's keys: the daily Job still gets no model or Langfuse secret" \
      'OPENROUTER|LANGFUSE|openrouter|langfuse' "$daily"
  fi

  run_deploy 200 ok WARDEN_JUDGE_KEYS= -- "${args[@]}"
  [[ $code == 0 ]] || fail "$mode with WARDEN_JUDGE_KEYS empty failed (exit $code): $out"
  pass "$mode with WARDEN_JUDGE_KEYS empty: exits 0"
  assert_scan_job "$mode with WARDEN_JUDGE_KEYS empty: the Scan Job" "$(call_of "gcloud run jobs update $scan_job ")" \
    "${args[0]}" "${scan_names[@]}"
  assert_no_match "$mode with WARDEN_JUDGE_KEYS empty: no call names a Judge secret" \
    'openrouter|langfuse' "$calls"
done

# --- The first release, from Google's placeholder: no release to tag previous ---
run_deploy 200 ok FAKE_SERVING=warden-00001-xyz -- "$release_image" release
assert_equal "release from the placeholder: exit 0" 0 "$code"
assert_no_match "release from the placeholder: the placeholder isn't tagged previous" '--update-tags' "$calls"
assert_no_match "release from the placeholder, with no previous tag: no tag is removed" '--remove-tags' "$calls"

# --- A release from a revision that isn't a release (after a rollback to it by name): a stale previous goes ---
run_deploy 200 ok FAKE_SERVING=warden-00001-xyz FAKE_PREVIOUS="$(rel_of "$c1")" -- "$release_image" release
assert_equal "release from a non-release with a stale previous: exit 0" 0 "$code"
traffic=$(call_of "gcloud run services update-traffic warden ")
assert_equal "release from a non-release with a stale previous: the same call removes the previous tag" previous \
  "$(flag remove-tags "$traffic")"
assert_no_match "release from a non-release with a stale previous: nothing is tagged previous" '--update-tags' \
  "$traffic"

# --- Which commit releases: only one on main, and only one newer than the serving release ---
# A commit newer than the serving release releases, even when main's tip (c3) is newer still and never released (its
# full lane failed, or it skipped CI).
run_deploy 200 ok GITHUB_SHA="$c2" FAKE_SERVING="$(rel_of "$c1")" -- "$release_image" release
assert_equal "c2, with c1 serving and c3 main's tip: exit 0" 0 "$code"
assert_equal "c2, with c1 serving and c3 main's tip: releases c2" "warden-rel-${c2:0:7}-12-1=100" \
  "$(flag to-revisions "$(call_of "gcloud run services update-traffic warden ")")"
# An older commit than the serving release skips everything, and exits 0.
run_deploy 200 ok GITHUB_SHA="$c2" FAKE_SERVING="$(rel_of "$c3")" -- "$release_image" release
assert_equal "c2, with c3 serving: exit 0" 0 "$code"
assert_line "c2, with c3 serving: says a newer commit is serving" "newer" "$out"
assert_no_match "c2, with c3 serving: nothing is migrated, deployed, moved or updated" \
  '^gcloud run (jobs (deploy|execute|update)|deploy|services update-traffic) ' "$calls"
# The same commit as the serving release (a re-run after the daily Job's update failed): only the daily Job is set.
run_deploy 200 ok GITHUB_SHA="$c2" FAKE_SERVING="$(rel_of "$c2")" -- "$release_image" release
assert_equal "c2, with c2 serving: exit 0" 0 "$code"
assert_line "c2, with c2 serving: says it's already serving" "already serving" "$out"
assert_no_match "c2, with c2 serving: nothing is migrated, deployed or moved" \
  '^gcloud run (jobs (deploy|execute)|deploy|services update-traffic) ' "$calls"
assert_equal "c2, with c2 serving: the daily Job is set to the release's image" "$release_image" \
  "$(flag image "$(call_of "gcloud run jobs update warden-daily-expiry ")")"
assert_equal "c2, with c2 serving: the Scan Job is set to the release's image" "$release_image" \
  "$(flag image "$(call_of "gcloud run jobs update warden-scan ")")"
assert_line "c2, with c2 serving: says both Jobs were set" "warden-scan" "$out"
# The same re-run, with the Scan Job's update failing: exit 1, naming it.
run_deploy 200 ok GITHUB_SHA="$c2" FAKE_SERVING="$(rel_of "$c2")" FAKE_SCAN=fail -- "$release_image" release
assert_equal "c2, with c2 serving and the Scan Job's update failing: exit 1" 1 "$code"
assert_line "c2, with c2 serving and the Scan Job's update failing: names the Job" "warden-scan" "$out"
# A commit that isn't on main stops before anything changes.
run_deploy 200 ok GITHUB_SHA="$side" FAKE_SERVING="$(rel_of "$c1")" -- "$release_image" release
assert_equal "a commit not on main: exit 1" 1 "$code"
assert_line "a commit not on main: says so" "isn't on main" "$out"
assert_no_match "a commit not on main: nothing is migrated or deployed" '^gcloud run (jobs )?deploy ' "$calls"

# --- A release whose candidate never answers 200 ---
run_deploy 503 ok -- "$release_image" release
assert_equal "release, with the candidate answering 503: exit 1" 1 "$code"
assert_no_match "release, with the candidate answering 503: no traffic moves" 'update-traffic' "$calls"
assert_no_match "release, with the candidate answering 503: the daily Job isn't touched" 'warden-daily-expiry' "$calls"
assert_no_match "release, with the candidate answering 503: the Scan Job isn't touched" 'jobs update warden-scan' "$calls"
# One try: the run says the revision gets no traffic, and nothing about a Scan Job taking the image.
run_deploy 503 ok HEALTH_ATTEMPTS=1 -- "$release_image" release
assert_equal "release, with no 200 from one try: exit 1" 1 "$code"
assert_line "release, with no 200 from one try: says the revision gets no traffic" "the revision gets no traffic" "$out"
assert_no_match "release, with no 200 from one try: no Scan Job is updated" '^gcloud run jobs update warden-scan' \
  "$calls"
assert_no_match "release, with no 200 from one try: doesn't say to push a preview" 'push a working preview' "$out"

# --- A release whose migration fails ---
run_deploy 200 fail -- "$release_image" release
assert_equal "release, with the migration job failing: exit 1" 1 "$code"
assert_no_match "release, with the migration job failing: no revision is deployed" '^gcloud run deploy ' "$calls"
assert_no_match "release, with the migration job failing: no traffic moves" 'update-traffic' "$calls"

# --- A release whose daily Job update fails: traffic has moved, and the run says the Job is behind ---
run_deploy 200 ok FAKE_DAILY=fail -- "$release_image" release
assert_equal "release, with the daily Job's update failing: exit 1" 1 "$code"
assert_line "release, with the daily Job's update failing: traffic had moved" \
  "gcloud run services update-traffic warden " "$calls"
assert_line "release, with the daily Job's update failing: names the Job" "warden-daily-expiry" "$out"

# --- A release whose Scan Job update fails: traffic stays, and the run names warden-scan ---
run_deploy 200 ok FAKE_SCAN=fail -- "$release_image" release
assert_equal "release, with the Scan Job's update failing: exit 1" 1 "$code"
assert_line "release, with the Scan Job's update failing: names the Job" "warden-scan" "$out"
assert_line "release, with the Scan Job's update failing: says traffic didn't move" "no traffic moved" "$out"
assert_no_match "release, with the Scan Job's update failing: no traffic moves" 'update-traffic' "$calls"
assert_no_match "release, with the Scan Job's update failing: the daily Job isn't touched" 'warden-daily-expiry' \
  "$calls"

# --- A release with no Scan Job yet (the setup script not rerun): nothing is migrated, deployed or moved ---
run_deploy 200 ok FAKE_SCAN=missing -- "$release_image" release
assert_equal "release, with no Scan Job: exit 1" 1 "$code"
assert_line "release, with no Scan Job: names the Job" "warden-scan" "$out"
assert_line "release, with no Scan Job: says what makes it" "scripts/gcp-setup.sh" "$out"
assert_no_match "release, with no Scan Job: nothing is migrated, deployed, moved or updated" \
  '^gcloud run (jobs (deploy|execute|update)|deploy|services update-traffic) ' "$calls"

# --- A secret with no pinned version stops the deploy before the gcloud call that would name it ---
# without_pin <secret>: a copy of the script and its library, whose version table has no row for that secret.
without_pin() {
  local dir="$scratch/without-$1"
  mkdir -p "$dir/lib"
  cp "$deploy" "$dir/cloud-run-deploy.sh"
  grep -vF -- "    $1) echo" "$root/scripts/lib/cloud-run.sh" >"$dir/lib/cloud-run.sh"
  grep -qF -- "    $1) echo" "$dir/lib/cloud-run.sh" && fail "the copy still pins $1"
  printf '%s' "$dir/cloud-run-deploy.sh"
}
# Assigned first, so set -e stops the test when a copy can't be made.
no_migrate_pin=$(without_pin warden-db-preview-migrate-password)
no_jwt_pin=$(without_pin warden-clerk-jwt-key)
DEPLOY_SCRIPT=$no_migrate_pin run_deploy 200 ok -- "$image" preview demo
assert_equal "with no pinned version for the migrate password: exit 1" 1 "$code"
assert_line "with no pinned version for the migrate password: names it" \
  "no pinned version for the secret warden-db-preview-migrate-password" "$out"
assert_no_match "with no pinned version for the migrate password: no job or revision is deployed" \
  '^gcloud run (jobs )?deploy ' "$calls"
DEPLOY_SCRIPT=$no_jwt_pin run_deploy 200 ok -- "$image" preview demo
assert_equal "with no pinned version for the Clerk JWT key: exit 1" 1 "$code"
assert_line "with no pinned version for the Clerk JWT key: names it" \
  "no pinned version for the secret warden-clerk-jwt-key" "$out"
assert_no_match "with no pinned version for the Clerk JWT key: no revision is deployed" '^gcloud run deploy ' "$calls"

# --- Bad input: exit 1 with a message, before any gcloud call ---
# bad_input <what> <expected message> [VAR=value...] -- [arguments]
bad_input() {
  local what=$1 message=$2
  shift 2
  run_deploy 200 ok "$@"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: says why" "$message" "$out"
  assert_equal "$what: no gcloud call" "" "$calls"
}
name_rule="1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen"
bad_input "preview Bad_Name" "$name_rule" -- "$image" preview Bad_Name
bad_input "a 21-character name" "$name_rule" -- "$image" preview a2345678901234567890z
bad_input "a name starting with a digit" "$name_rule" -- "$image" preview 1demo
bad_input "a name ending in a hyphen" "$name_rule" -- "$image" preview demo-
bad_input "preview with no name" "usage:" -- "$image" preview
bad_input "no mode" "usage:" -- "$image"
bad_input "no image" "usage:" --
bad_input "release with an extra argument" "usage:" -- "$image" release extra
bad_input "deploy (not a mode)" "usage:" -- "$image" deploy demo
bad_input "an extra argument" "usage:" -- "$image" preview demo extra
bad_input "an unset CLOUD_SQL_CONNECTION" "CLOUD_SQL_CONNECTION" CLOUD_SQL_CONNECTION= -- "$image" preview demo
bad_input "an unset GCP_PROJECT_ID" "GCP_PROJECT_ID" GCP_PROJECT_ID= -- "$image" preview demo
bad_input "an unset VITE_CLERK_PUBLISHABLE_KEY" "VITE_CLERK_PUBLISHABLE_KEY" VITE_CLERK_PUBLISHABLE_KEY= -- \
  "$image" preview demo
bad_input "an unset GITHUB_SHA" "GITHUB_SHA" GITHUB_SHA= -- "$image" preview demo
bad_input "a release with an unset WARDEN_GITHUB_APP_CLIENT_ID" "set WARDEN_GITHUB_APP_CLIENT_ID" \
  WARDEN_GITHUB_APP_CLIENT_ID= -- "$release_image" release
# A preview's revision and Scan Job read the GitHub app too (#275).
bad_input "a preview with an unset WARDEN_GITHUB_APP_CLIENT_ID" "set WARDEN_GITHUB_APP_CLIENT_ID" \
  WARDEN_GITHUB_APP_CLIENT_ID= -- "$image" preview demo
# Guard Local's two values go together (#704): with one alone, the revision would fail at start after the live database
# was migrated, so the run stops first, naming the one that's missing.
bad_input "a release with Guard Local's release repo alone" "set WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID" \
  WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden -- "$release_image" release
bad_input "a release with Guard Local's installation alone" "set WARDEN_GUARD_LOCAL_RELEASE_REPO" \
  WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=12345678 -- "$release_image" release
bad_input "a preview with Guard Local's release repo alone, the installation empty" \
  "set WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID" WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden \
  WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID= -- "$image" preview demo
# And each in the form loadConfig reads (#733): a value the server refuses would stop the revision at its start, after
# the database was migrated, so the run stops first, naming the variable and its form.
repo_form="WARDEN_GUARD_LOCAL_RELEASE_REPO must be <owner>/<name>"
bad_input "a release with Guard Local's release repo as a URL" "$repo_form" \
  WARDEN_GUARD_LOCAL_RELEASE_REPO=https://github.com/example/none WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=12345678 \
  -- "$release_image" release
bad_input "a preview with Guard Local's release repo with no slash" "$repo_form" \
  WARDEN_GUARD_LOCAL_RELEASE_REPO=owner WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=12345678 -- "$image" preview demo
for value in owner/name/extra owner/.. owner/name.git/ " owner/name"; do
  bad_input "a release with Guard Local's release repo '$value'" "$repo_form" \
    WARDEN_GUARD_LOCAL_RELEASE_REPO="$value" WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=12345678 \
    -- "$release_image" release
done
id_form="WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID must be a positive whole number"
for value in abc 0 012 -5 1.5 9007199254740992; do
  bad_input "a release with Guard Local's installation '$value'" "$id_form" \
    WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID="$value" \
    -- "$release_image" release
done

# The Team creators, in the form loadConfig reads (#732): a list the server refuses would stop the revision at its
# start, after the database was migrated, so the run stops first, naming the variable and its form, never the list.
# The rows hold config.test.ts's three refused values (an email, an empty entry, an org_ id).
creators_form="WARDEN_TEAM_CREATORS must be Clerk user ids"
# bad_creators <what> <value> -- <arguments>: the run with that list stops, naming the form, never the list.
bad_creators() {
  local what=$1 value=$2
  shift 2
  bad_input "$what" "$creators_form" WARDEN_TEAM_CREATORS="$value" "$@"
  # A list of blanks is no list to leak.
  if [[ -n ${value//[[:blank:]]/} ]]; then
    [[ $out != *"$value"* ]] || fail "$what: the output holds the list"
    pass "$what: the output doesn't hold the list"
  fi
}
for value in user_a, ,user_a user_a,,user_b user_2abc,,user_3def owner@example.com org_2abc "   " "user_a user_b"; do
  bad_creators "a release with the Team creators '$value'" "$value" -- "$release_image" release
done
bad_creators "a preview with the Team creators 'user_a,'" user_a, -- "$image" preview demo
# A web-UI paste may leave a newline or CR after an id (#865), or a non-breaking space that looks like a space (#871):
# the list looks right, so the message says which blanks may surround an id, still without the list.
creators_blanks="only ASCII spaces or tabs around an id (no newlines, CRs or other blanks)"
# bad_blanks <what> <value>: a release with that list stops, saying which blanks, with no id in the output.
bad_blanks() {
  bad_creators "$1" "$2" -- "$release_image" release
  assert_line "$1: says which blanks" "$creators_blanks" "$out"
  [[ $out != *user_a* ]] || fail "$1: the output holds an id"
  pass "$1: the output holds no id"
}
for value in $'user_a\n' $'user_a\r' $'user_a\r\n' $'user_a\n,user_b' $'user_a\v'; do
  bad_blanks "a release with the Team creators ${value@Q}" "$value"
done
# ${value@Q} would print a non-breaking space as a space, so its row is named.
bad_blanks "a release with the Team creators 'user_a' and a non-breaking space" $'user_a\xc2\xa0'

# The Operators (#1712), in the same form as the Team creators: a list the server refuses would stop the revision at its
# start, so the run stops first, naming the variable and its form, never the list.
operators_form="WARDEN_OPERATORS must be Clerk user ids"
for value in user_a, owner@example.com org_2abc "user_a user_b" $'user_a\n'; do
  bad_input "a release with the Operators ${value@Q}" "$operators_form" WARDEN_OPERATORS="$value" \
    -- "$release_image" release
  [[ $out != *user_a* && $out != *owner@example.com* && $out != *org_2abc* ]] ||
    fail "a release with the Operators ${value@Q}: the output holds the list"
  pass "a release with the Operators ${value@Q}: the output doesn't hold the list"
done
bad_input "a preview with the Operators 'user_a,'" "$operators_form" WARDEN_OPERATORS=user_a, \
  -- "$image" preview demo

# The Total spending limit (#1710), in the form loadConfig reads: a value the server refuses would stop the revision at
# its start, after the database was migrated, so the run stops first, naming the variable and its form.
spending_form="WARDEN_TOTAL_SPENDING_LIMIT_USD must be a dollar amount"
for value in '$0.50' -1 0,50 . .5 5. half "0.5 " $'0.5\n'; do
  bad_input "a release with the Total spending limit ${value@Q}" "$spending_form" \
    WARDEN_TOTAL_SPENDING_LIMIT_USD="$value" -- "$release_image" release
done
bad_input "a preview with the Total spending limit '\$0.50'" "$spending_form" \
  WARDEN_TOTAL_SPENDING_LIMIT_USD='$0.50' -- "$image" preview demo

# The publishable key, in the form loadConfig's frontendApiHost reads (#744): pk_test_ or pk_live_, then base64 of
# <host>$. A key the server refuses would stop the revision at its start, after the database was migrated, so the run
# stops first, naming the variable, without printing the key.
clerk_form="VITE_CLERK_PUBLISHABLE_KEY holds no Clerk Frontend API host"
# b64 <text>: the text in unpadded base64, as Clerk issues a key.
b64() { printf '%s' "$1" | base64 -w0 | tr -d '='; }
# bad_key <what> <key> [VAR=value...] -- <arguments>: the run with that key stops, naming the form, never the key. Both
# modes check the key in the same place, after the mode's own checks, so a preview runs only for the ticket's case.
bad_key() {
  local what=$1 key=$2
  shift 2
  bad_input "$what" "$clerk_form" VITE_CLERK_PUBLISHABLE_KEY="$key" "$@"
  # A bare prefix is no key to leak, and the message names both prefixes.
  if [[ $key != pk_test_ ]]; then
    [[ $out != *"$key"* ]] || fail "$what: the output holds the key"
    pass "$what: the output doesn't hold the key"
  fi
}
bad_key "a release with the publishable key of a host in another form (config.test.ts's)" pk_test_bm90LWEtaG9zdA \
  -- "$release_image" release
bad_key "a preview with the publishable key of a host in another form (config.test.ts's)" pk_test_bm90LWEtaG9zdA \
  -- "$image" preview demo
bad_key "a release with the publishable key with a secret key's prefix" "sk_test_${publishable#pk_test_}" \
  -- "$release_image" release
bad_key "a release with the publishable key with nothing after its prefix" pk_test_ -- "$release_image" release
bad_key "a release with the publishable key that isn't base64" 'pk_test_!!!' -- "$release_image" release
bad_key "a release with the publishable key with no trailing \$" "pk_test_$(b64 clerk.example.com)" \
  -- "$release_image" release
bad_key "a release with the publishable key of a host with no dot" "pk_test_$(b64 'localhost$')" \
  -- "$release_image" release
# The fixture's host as a live key, padded, still deploys, with the key on the revision as it was given.
live_key="pk_live_$(printf '%s' 'ci-placeholder.clerk.accounts.dev$' | base64 -w0)"
run_deploy 200 ok VITE_CLERK_PUBLISHABLE_KEY="$live_key" -- "$release_image" release
assert_equal "a release with a pk_live_ key: exit 0" 0 "$code"
assert_line "a release with a pk_live_ key: the revision gets it" "VITE_CLERK_PUBLISHABLE_KEY=$live_key" \
  "$(gcloud_dict "$(flag set-env-vars "$(call_of "gcloud run deploy warden ")")")"

# --- The checks hold ASCII only, as the server's do, whatever the caller's locale (#744) ---
# Bash's ranges follow the locale: under en_US.UTF-8, [a-z] matches é. The cases below pass by accident where it
# doesn't (the locale isn't installed, say), so the test stops first.
assert_locale_widens_ranges
bad_input "under $locale, a preview named démo" "$name_rule" LANG=$locale -- "$image" preview démo
for value in Ówner/name owner/ñ; do
  bad_input "under $locale, a release with Guard Local's release repo '$value'" "$repo_form" LANG=$locale \
    WARDEN_GUARD_LOCAL_RELEASE_REPO="$value" WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID=12345678 \
    -- "$release_image" release
done
for value in １ ٣; do
  bad_input "under $locale, a release with Guard Local's installation '$value'" "$id_form" LANG=$locale \
    WARDEN_GUARD_LOCAL_RELEASE_REPO=warden-owner/warden WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID="$value" \
    -- "$release_image" release
done
bad_key "under $locale, a release with the publishable key of the host clérk.example.com" \
  "pk_test_$(b64 'clérk.example.com$')" LANG=$locale -- "$release_image" release
bad_creators "under $locale, a release with the Team creators 'user_é'" user_é LANG=$locale -- "$release_image" release

# The Team creation limit and its Discord server, in the form loadConfig reads (#900): a value the server refuses
# would stop the revision at its start, after the database was migrated, so the run stops first, naming the variable.
limit_rule="WARDEN_TEAM_CREATION_LIMIT must be discord or open"
server_rule="WARDEN_DISCORD_SERVER_ID must be 17 to 20 digits"
for value in Discord closed open,discord " open"; do
  bad_input "a release with the limit '$value'" "$limit_rule" WARDEN_TEAM_CREATION_LIMIT="$value" -- \
    "$release_image" release
  bad_input "a preview with the limit '$value'" "$limit_rule" WARDEN_TEAM_CREATION_LIMIT="$value" -- \
    "$image" preview demo
done
for value in abc 1234567890123456 123456789012345678901 " $discord_server_id" "$discord_server_id "; do
  bad_input "a release with the Discord server '$value'" "$server_rule" WARDEN_DISCORD_SERVER_ID="$value" -- \
    "$release_image" release
  bad_input "a preview with the Discord server '$value'" "$server_rule" WARDEN_DISCORD_SERVER_ID="$value" -- \
    "$image" preview demo
done

# Under en_US.UTF-8, bash's [0-9] also matches other scripts' digits, such as ١ (Arabic-Indic one). The row below
# would pass by accident where the locale doesn't widen it (not installed, say), so the test stops first. `$locale`
# is lib/locale.sh's.
# Its UTF-8 bytes, so the value doesn't hang on the test's own locale.
arabic_one=$'\xd9\xa1'
env -i PATH=/usr/bin:/bin LANG=$locale bash --norc -c '[[ $1 =~ ^[0-9]$ ]]' _ "$arabic_one" ||
  fail "under $locale, bash's [0-9] doesn't match ١ here, so the locale row below can't fail: install the locale"
pass "under $locale, bash's [0-9] matches ١"
bad_input "under $locale, a release with a Discord server holding ١" "$server_rule" LANG=$locale \
  WARDEN_DISCORD_SERVER_ID="1234567890123456$arabic_one" -- "$release_image" release

echo "cloud-run-deploy: all passed"
