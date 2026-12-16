# shellcheck shell=bash
# What the Cloud Run deploy and rollback scripts share: the region, the daily Job and the Scan Job and how each is
# configured, the pinned secret versions, the service's URLs and serving revision, and the health check; and, with
# scripts/preview-check.sh too, the preview name's rule, the C-locale match, the publishable key's rule
# (publishable_key_ok), Guard Local's release pair's checks (guard_local_release_problem) and the Team creation
# settings' form checks, the Team creators list among them (team_creation_settings_problems), and the Total spending
# limit's (total_spending_limit_problem, #1710), so a preview refuses
# before its build what the deploy would refuse after it (#774, #732, #900); scripts/release-check.sh runs the key's
# check before a release's full lane and build (#785). Sourced, never run; the script
# sets PROGRAM (its name, for messages) and USAGE first, GCP_PROJECT_ID and CLOUD_SQL_CONNECTION before calling
# anything that reaches gcloud, and WARDEN_GITHUB_APP_CLIENT_ID (and, once the Judge's three secrets exist,
# WARDEN_JUDGE_KEYS) before update_scan_job; WARDEN_JUDGE_KEYS before judge_secrets too.
#
# Every secret is a reference to a pinned version (secret_version below), never `latest` (ADR 0009): a new version
# reaches a revision or a job only through a PR that moves its number here.

readonly REGION=europe-west1
# shellcheck disable=SC2034 # read by the scripts that source this
readonly RELEASE_PREFIX=warden-rel-
readonly DAILY_JOB=warden-daily-expiry
readonly DAILY_ACCOUNT=warden-daily
# The Scan Job (ADR 0009): the service starts one execution per Scan, naming it by WARDEN_SCAN_JOB. An owner preview's
# Scan Job (#275) is named by cloud-run-deploy.sh's names_for.
readonly SCAN_JOB=warden-scan
readonly SCAN_ACCOUNT=warden-scan
# The Judge's three secrets (#482): a Judge run in a Scan Job, and Ask Warden in the service (#1135), call OpenRouter
# with the key and trace to the Langfuse project. judge_secrets adds them.
readonly OPENROUTER_KEY_SECRET=warden-openrouter-api-key
readonly LANGFUSE_PUBLIC_KEY_SECRET=warden-langfuse-public-key
readonly LANGFUSE_SECRET_KEY_SECRET=warden-langfuse-secret-key

# Secret Manager versions the deploys read, one per secret: the only place a version number lives. gcp-setup.sh makes
# each generated password, pseudonym key and profile secrets key as version 1 (a key never gets a second: #185, #807:
# a new version would leave every stored one unreadable or unmatched); check a hand-made secret's
# with `gcloud secrets versions list <secret>`.
secret_version() {
  case $1 in
    warden-db-app-password) echo 1 ;;
    warden-db-migrate-password) echo 1 ;;
    warden-db-admin-password) echo 1 ;;
    warden-db-preview-app-password) echo 1 ;;
    warden-db-preview-migrate-password) echo 1 ;;
    warden-clerk-secret) echo 1 ;;
    warden-clerk-jwt-key) echo 1 ;;
    warden-github-app-client-secret) echo 1 ;;
    warden-github-app-private-key) echo 1 ;;
    warden-github-write-app-client-secret) echo 1 ;;
    warden-github-write-app-private-key) echo 1 ;;
    warden-pseudonym-key) echo 1 ;;
    warden-preview-pseudonym-key) echo 1 ;;
    warden-profile-secrets-key) echo 1 ;;
    warden-preview-profile-secrets-key) echo 1 ;;
    warden-openrouter-api-key) echo 1 ;;
    warden-langfuse-public-key) echo 1 ;;
    warden-langfuse-secret-key) echo 1 ;;
    *)
      echo "$PROGRAM: no pinned version for the secret $1" >&2
      exit 1
      ;;
  esac
}

# The Team creation limit (#900, ADR 0011), as loadConfig reads WARDEN_TEAM_CREATION_LIMIT: exactly one of its two
# words. A value the server refuses would stop the revision at its start, after the database was migrated.
readonly TEAM_CREATION_LIMIT_RULE="discord or open, in lower case with nothing around it"
# The Discord server whose members may create a Team under discord, as loadConfig reads WARDEN_DISCORD_SERVER_ID.
readonly DISCORD_SERVER_ID_RULE="17 to 20 digits (0 to 9) with nothing around them"

# Prints the problem with WARDEN_TEAM_CREATION_LIMIT, or nothing when it's unset or empty (the server's default,
# discord) or in form (TEAM_CREATION_LIMIT_RULE). A case pattern of plain words matches them alone, in any locale.
team_creation_limit_problem() {
  case ${WARDEN_TEAM_CREATION_LIMIT:-} in
    "" | discord | open) ;;
    *) echo "WARDEN_TEAM_CREATION_LIMIT must be $TEAM_CREATION_LIMIT_RULE" ;;
  esac
}

# Prints the problem with WARDEN_DISCORD_SERVER_ID, or nothing when it's unset or empty (no Discord server: under
# discord, the Team creators list alone) or in form (DISCORD_SERVER_ID_RULE). The digits are listed, not a range:
# under en_US.UTF-8, bash's [0-9] also matches other scripts' digits, such as ١, which the server's \d doesn't.
discord_server_id_problem() {
  local id=${WARDEN_DISCORD_SERVER_ID:-}
  if [[ -n $id && ! $id =~ ^[0123456789]{17,20}$ ]]; then
    echo "WARDEN_DISCORD_SERVER_ID must be $DISCORD_SERVER_ID_RULE"
  fi
}

# Prints each problem with the Team creation settings (the Team creators list, #732; the limit and its Discord server,
# #900), one per line, or nothing when every one is unset, empty or in form: the one list of these checks. The deploy
# stops at the first; scripts/preview-check.sh reports them all.
team_creation_settings_problems() {
  team_creators_problem
  team_creation_limit_problem
  discord_server_id_problem
}

# <message>: the message and the usage line, then exit 1.
usage_error() {
  echo "$PROGRAM: $1" >&2
  echo "$USAGE" >&2
  exit 1
}

# A preview's name, which becomes its revision's Cloud Run tag: the deploy's preview mode and scripts/preview-check.sh
# both hold it to this, with ascii_match. 20 keeps the revision name short.
# shellcheck disable=SC2034 # read by the scripts that source this
readonly PREVIEW_NAME_PATTERN='^[a-z]([a-z0-9-]{0,18}[a-z0-9])?$'
# shellcheck disable=SC2034 # read by the scripts that source this
readonly PREVIEW_NAME_RULE="1 to 20 lowercase letters, digits and hyphens, starting with a letter and not ending in a hyphen"

# <value> <extended regex>: whether the value matches, in the C locale whatever the caller's, so the pattern's ranges
# ([a-z], [0-9]) hold ASCII only, as the server's and Cloud Run's checks do. Under en_US.UTF-8, bash's [a-z] also
# matches é and its [0-9] matches ١ (#744).
ascii_match() {
  local LC_ALL=C
  [[ $1 =~ $2 ]]
}

# The publishable key, as loadConfig's frontendApiHost reads it (#744), checked by publishable_key_ok.
# shellcheck disable=SC2034 # read by the scripts that source this
readonly CLERK_KEY_RULE="pk_test_ or pk_live_, then base64 of <host>\$ (the key as Clerk's dashboard gives it)"
readonly CLERK_HOST_PATTERN='^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'

# <key>: whether the publishable key holds a Clerk Frontend API host, the way loadConfig's frontendApiHost reads it:
# pk_test_ or pk_live_, then base64, padded or not (Clerk issues it unpadded), of <host>$, the host matching
# CLERK_HOST_PATTERN. Base64url's - and _, which Node's decoder skips, are refused: Clerk keys hold none.
publishable_key_ok() {
  local rest decoded
  ascii_match "$1" '^pk_(test|live)_[A-Za-z0-9+/]+={0,2}$' || return 1
  rest=${1#pk_*_}
  rest=${rest%%=*}
  case $((${#rest} % 4)) in
    1) return 1 ;;
    2) rest+='==' ;;
    3) rest+='=' ;;
  esac
  # A NUL, which bash would drop, becomes a newline, which no host holds; the x keeps a trailing newline.
  decoded=$(base64 -d <<<"$rest" 2>/dev/null | tr '\0' '\n' && echo x) || return 1
  decoded=${decoded%x}
  [[ $decoded == *'$' ]] && ascii_match "${decoded%'$'}" "$CLERK_HOST_PATTERN"
}

# Prints the problem with VITE_CLERK_PUBLISHABLE_KEY, or nothing when publishable_key_ok accepts it. The key itself is
# never printed.
publishable_key_problem() {
  publishable_key_ok "${VITE_CLERK_PUBLISHABLE_KEY:-}" ||
    echo "VITE_CLERK_PUBLISHABLE_KEY holds no Clerk Frontend API host: it must be $CLERK_KEY_RULE"
}

# Guard Local's release values, in the form loadConfig reads (#733): server/src/repo-name.ts's REPO_FULL_NAME, whose
# name is never . or .. (checked apart), and a positive safe integer (its size checked apart).
readonly REPO_PATTERN='^[A-Za-z0-9_-]{1,100}/[A-Za-z0-9._-]{1,100}$'
readonly REPO_RULE="<owner>/<name> only: owner 1-100 of A-Za-z0-9_-, name 1-100 of A-Za-z0-9._- (not . or ..)"
readonly INSTALLATION_PATTERN='^[1-9][0-9]{0,15}$'
readonly INSTALLATION_RULE="a positive whole number with no leading zero, at most 9007199254740991"

# Prints the first problem with WARDEN_GUARD_LOCAL_RELEASE_REPO and WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID, or
# nothing when both are fine or both unset (empty is unset). They go together: with one alone, the revision would stop
# at its start after the database was migrated. Then each must be in the form loadConfig reads (REPO_RULE,
# INSTALLATION_RULE), for the same reason.
guard_local_release_problem() {
  local repo=${WARDEN_GUARD_LOCAL_RELEASE_REPO:-} id=${WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID:-}
  if [[ -n $repo && -z $id ]]; then
    echo "set WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID too, or unset WARDEN_GUARD_LOCAL_RELEASE_REPO"
  elif [[ -z $repo && -n $id ]]; then
    echo "set WARDEN_GUARD_LOCAL_RELEASE_REPO too, or unset WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID"
  elif [[ -n $repo ]] && { ! ascii_match "$repo" "$REPO_PATTERN" || [[ ${repo#*/} == . || ${repo#*/} == .. ]]; }; then
    echo "WARDEN_GUARD_LOCAL_RELEASE_REPO must be $REPO_RULE"
  # 9007199254740991 is the largest safe integer, 16 digits; bash's arithmetic holds 18 digits.
  elif [[ -n $id ]] && { ! ascii_match "$id" "$INSTALLATION_PATTERN" || ((id > 9007199254740991)); }; then
    echo "WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID must be $INSTALLATION_RULE"
  fi
}

# Who may create a new Team (#723), as loadConfig reads WARDEN_TEAM_CREATORS (#732): its CLERK_USER_ID, comma-separated,
# with spaces or tabs around each. An empty entry (a leading, trailing or doubled comma) is refused, as there. Stricter
# than loadConfig on one point: its trim() also takes newlines and other blanks around an id (a non-breaking space, a
# vertical tab), which this refuses, failing safe. The rule says so, as a newline (#865) or a non-breaking space (#871)
# a web-UI paste leaves is invisible in the list.
readonly TEAM_CREATOR_ID='[[:blank:]]*user_[A-Za-z0-9_]+[[:blank:]]*'
readonly TEAM_CREATORS_PATTERN="^$TEAM_CREATOR_ID(,$TEAM_CREATOR_ID)*\$"
readonly TEAM_CREATORS_RULE="Clerk user ids (user_ then letters, digits and _), comma-separated, with no empty entry, \
and only ASCII spaces or tabs around an id (no newlines, CRs or other blanks)"

# Prints the problem with WARDEN_TEAM_CREATORS, or nothing when it's unset or empty (an empty list) or
# in the form loadConfig reads (TEAM_CREATORS_RULE): a list the server refuses would stop the revision at its start,
# after the database was migrated. The list itself is never printed.
team_creators_problem() {
  local creators=${WARDEN_TEAM_CREATORS:-}
  if [[ -n $creators ]] && ! ascii_match "$creators" "$TEAM_CREATORS_PATTERN"; then
    echo "WARDEN_TEAM_CREATORS must be $TEAM_CREATORS_RULE"
  fi
}

# Prints the problem with WARDEN_OPERATORS (who reads Feedback, #1712), or nothing when it's unset or empty (nobody)
# or in the Team creators' form, which loadConfig reads it in too. The list itself is never printed.
operators_problem() {
  local operators=${WARDEN_OPERATORS:-}
  if [[ -n $operators ]] && ! ascii_match "$operators" "$TEAM_CREATORS_PATTERN"; then
    echo "WARDEN_OPERATORS must be $TEAM_CREATORS_RULE"
  fi
}

# Each person's Total spending limit (#1710), as loadConfig and judgeSettings read WARDEN_TOTAL_SPENDING_LIMIT_USD:
# digits, with a decimal point and digits or none. Stricter on one point: no blank around it.
readonly DOLLARS_PATTERN='^[0-9]+([.][0-9]+)?$'
readonly DOLLARS_RULE="a dollar amount: digits, with a decimal point and digits or none, such as 0.50 (no \$ or sign)"

# Prints the problem with WARDEN_TOTAL_SPENDING_LIMIT_USD, or nothing when it's unset or empty (the server's default,
# $0.50) or in the form the server reads (DOLLARS_RULE): a value the server refuses would stop the revision at its
# start, after the database was migrated, and every Judge run in the Scan Job.
total_spending_limit_problem() {
  local limit=${WARDEN_TOTAL_SPENDING_LIMIT_USD:-}
  if [[ -n $limit ]] && ! ascii_match "$limit" "$DOLLARS_PATTERN"; then
    echo "WARDEN_TOTAL_SPENDING_LIMIT_USD must be $DOLLARS_RULE"
  fi
}

# <message>: the message, then exit 1.
fail() {
  echo "$PROGRAM: $1" >&2
  exit 1
}

# <line>: printed, and added to the run's summary page when there is one.
say() {
  echo "$1"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then echo "$1" >>"$GITHUB_STEP_SUMMARY"; fi
}

# <secret>: its pinned reference, <secret>:<version>; fails, naming it, for a secret with no pinned version. Called
# in a command substitution, so each caller adds `|| exit 1`: an exit in there ends only the subshell.
pinned() {
  local version
  version=$(secret_version "$1") || return 1
  echo "$1:$version"
}

# <array>: with WARDEN_JUDGE_KEYS set (a repo variable, any non-empty value), appends the Judge's three to the
# caller's array of secrets, each NAME=<pinned reference>: the one place their names on a job or a revision live.
# Unset or empty, appends none. Called directly, never in a command substitution, so a secret with no pinned version
# stops the script; the array's name must not be judge_into or judge_secret, which would shadow it.
judge_secrets() {
  local -n judge_into=$1
  local judge_secret
  [[ -n ${WARDEN_JUDGE_KEYS:-} ]] || return 0
  judge_secret=$(pinned "$OPENROUTER_KEY_SECRET") || exit 1
  judge_into+=("OPENROUTER_API_KEY=$judge_secret")
  judge_secret=$(pinned "$LANGFUSE_PUBLIC_KEY_SECRET") || exit 1
  judge_into+=("LANGFUSE_PUBLIC_KEY=$judge_secret")
  judge_secret=$(pinned "$LANGFUSE_SECRET_KEY_SECRET") || exit 1
  judge_into+=("LANGFUSE_SECRET_KEY=$judge_secret")
}

# <items...>: a gcloud dict flag's value with @ as its delimiter (`gcloud topic escaping`), so a value may hold
# commas. No value here holds an @.
dict() {
  local IFS=@
  echo "^@^$*"
}

# <service>: its description, as JSON.
describe_service() {
  gcloud run services describe "$1" --region="$REGION" --project="$GCP_PROJECT_ID" --format=json
}

# <description>: the service's URLs, one per line: status.url first, then any other the run.googleapis.com/urls
# annotation lists. A missing URL (jq's null) or an empty one is left out, so a service with none prints nothing.
service_urls() {
  jq -r '[.status.url] + (.metadata.annotations["run.googleapis.com/urls"] // "[]" | fromjson) | .[] | strings' \
    <<<"$1" | awk 'NF && !seen[$0]++'
}

# <description>: the revision with all of the service's traffic, or nothing when it's split.
serving_revision() {
  jq -r '[.status.traffic[]? | select(.percent == 100) | .revisionName] | first // empty' <<<"$1"
}

# <tag> <url>: the URL with the tag before its host, as Cloud Run gives a tagged revision: https://<tag>---<host>.
tag_url() { echo "https://$1---${2#https://}"; }

# <url>: waits for <url>/api/health to answer 200, through a cold start; returns 1 when it never does.
wait_for_health() {
  local url=$1/api/health attempt status
  for ((attempt = 1; attempt <= ${HEALTH_ATTEMPTS:-18}; attempt++)); do
    status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$url" || true)
    [[ $status == 200 ]] && return 0
    echo "$PROGRAM: $url answered ${status:-nothing} (try $attempt)" >&2
    sleep "${HEALTH_INTERVAL:-5}"
  done
  echo "$PROGRAM: $url never answered 200" >&2
  return 1
}

# <job> <image> <account> <script> <database> <user> <secrets> [KEY=VALUE...] [--flag...]: the Job runs <image> as
# <account>, `node <script>` on <database> as <user>, with one retry, the secrets <secrets> (a dict), any further plain
# value given and any flag given (each starts with --). Its whole configuration is set afresh from here: the same on a
# release and a rollback, and for the preview Scan Job on each preview. Returns gcloud's status.
update_job() {
  local job=$1 image=$2 account=$3 script=$4 database=$5 user=$6 secrets=$7 env=()
  shift 7
  while (($#)) && [[ $1 != --* ]]; do
    env+=("$1")
    shift
  done
  gcloud run jobs update "$job" \
    --image="$image" \
    --region="$REGION" \
    --service-account="$account@$GCP_PROJECT_ID.iam.gserviceaccount.com" \
    --set-cloudsql-instances="$CLOUD_SQL_CONNECTION" \
    --command=node \
    --args="$script" \
    --max-retries=1 \
    "$@" \
    --set-env-vars="$(dict "PGHOST=/cloudsql/$CLOUD_SQL_CONNECTION" "PGUSER=$user" "PGDATABASE=$database" "${env[@]}")" \
    --set-secrets="$secrets" \
    --project="$GCP_PROJECT_ID"
}

# <image>: the daily Job (ADR 0009) runs that image. The Cloud Scheduler job that starts it is left alone. Guard's step
# in it starts a Judge run as an execution of the live Scan Job for each missed Agent session (#499), so it names that
# Job in WARDEN_SCAN_JOB; it keeps no model or Langfuse key, as the run reads its own. Returns gcloud's status.
update_daily_job() {
  local app_password admin_password
  app_password=$(pinned warden-db-app-password) || exit 1
  admin_password=$(pinned warden-db-admin-password) || exit 1
  update_job "$DAILY_JOB" "$1" "$DAILY_ACCOUNT" server/src/daily-expiry.ts warden warden_app \
    "$(dict "PGPASSWORD=$app_password" "WARDEN_ADMIN_PASSWORD=$admin_password")" \
    "WARDEN_SCAN_JOB=$(scan_job_name "$SCAN_JOB")"
}

# <job>: a Scan Job's resource name, as a revision's WARDEN_SCAN_JOB holds it.
scan_job_name() { echo "projects/$GCP_PROJECT_ID/locations/$REGION/jobs/$1"; }

# <image> [preview <job> <account> <database> <user> <password secret>]: a Scan Job (ADR 0009) runs that image, for up
# to an hour a task. With the image alone, the live one: warden-scan as warden-scan, on warden as warden_app (a release
# and a rollback). With preview, the preview Scan Job (#275) and the names the deploy's names_for gives it. Each
# execution's override holds only a Scan id and a Team; the Job works inside that Team, as the app role, so it gets the
# app password, never the admin password or a Clerk key. It reads the Team's repos as the GitHub app (#168): the
# client id (WARDEN_GITHUB_APP_CLIENT_ID, which each caller requires) and the private key, never the client secret, so
# it can't sign anyone in to GitHub. A Judge run (#482) calls OpenRouter and traces to Langfuse, so with
# WARDEN_JUDGE_KEYS set (a repo variable, any non-empty value) the Job gets their keys too; a preview shares them,
# under the same $15 cap on the OpenRouter key. Unset or empty, as until the owner has made the three secrets
# (gcp-setup.sh's hand-made list), the Job gets none, so a deploy doesn't fail on a missing secret, and a Judge run
# stops on its own config error naming OPENROUTER_API_KEY. WARDEN_TOTAL_SPENDING_LIMIT_USD (#1710), when set, reaches
# the Job as given (each caller passes the repository variable on). Any other arguments stop the script before a gcloud
# call.
# Returns gcloud's status.
update_scan_job() {
  # Read here, not inside the $(...) below, so an unset one stops the script (set -u) rather than only the subshell.
  local client_id=$WARDEN_GITHUB_APP_CLIENT_ID secrets=() secret
  local job=$SCAN_JOB account=$SCAN_ACCOUNT database=warden user=warden_app password_secret=warden-db-app-password
  case $#:${2-} in
    1:) ;;
    7:preview) job=$3 account=$4 database=$5 user=$6 password_secret=$7 ;;
    *) fail "update_scan_job takes an image, alone or with preview and the Job's five names, not: ${*:2}" ;;
  esac
  secret=$(pinned "$password_secret") || exit 1
  secrets+=("PGPASSWORD=$secret")
  secret=$(pinned warden-github-app-private-key) || exit 1
  secrets+=("GITHUB_APP_PRIVATE_KEY=$secret")
  judge_secrets secrets
  # Each person's Total spending limit (#1710), only when set, as given: a Judge run stops at it. Unset or empty, the
  # Job gets none, and the server's default, $0.50, holds.
  local env=("GITHUB_APP_CLIENT_ID=$client_id")
  if [[ -n ${WARDEN_TOTAL_SPENDING_LIMIT_USD:-} ]]; then
    env+=("WARDEN_TOTAL_SPENDING_LIMIT_USD=$WARDEN_TOTAL_SPENDING_LIMIT_USD")
  fi
  update_job "$job" "$1" "$account" server/src/scan-job.ts "$database" "$user" "$(dict "${secrets[@]}")" \
    "${env[@]}" --task-timeout=3600s
}
