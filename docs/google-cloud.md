# Setting up Google Cloud

Warden runs on Cloud Run in `europe-west1`, with Cloud SQL for Postgres 17. `scripts/gcp-setup.sh` sets up the
project once. It's safe to run again: it creates only what's missing, and puts each setting back to the value it
sets. When Google's per-minute quota refuses a new service account (429), it waits as long as Google says, or a
minute, and tries again, up to 3 times.

**Before you run it** you need a Google Cloud project with billing, and on your machine:

- the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), signed in, with application-default
  credentials for the Cloud SQL Auth Proxy (`gcloud auth application-default login`). Their quota project must be
  this project, or unset: the proxy's calls are billed there, and another project refuses them. The script checks it
  first; to set it, run `gcloud auth application-default set-quota-project <project-id>`. A
  `GOOGLE_CLOUD_QUOTA_PROJECT` in your environment comes before it for the proxy, and `CSQL_PROXY_QUOTA_PROJECT`
  (the proxy's `--quota-project`) before both, so each must be this project too, or unset;
- the [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy#install), `cloud-sql-proxy`, on
  your `PATH` (`gcloud components install cloud-sql-proxy` installs it);
- Node 24, and the server's dependencies installed (`pnpm install` in this repository): the script runs
  `server/src/roles.ts` itself.

And these, made by hand:

- a Cloud SQL for PostgreSQL 17 instance in `europe-west1`;
- the secrets `warden-db-password` (the instance's `postgres` user's password), `warden-clerk-secret`,
  `warden-clerk-publishable` and `warden-clerk-jwt-key`;
- the GitHub app's secrets `warden-github-app-client-secret` and `warden-github-app-private-key`, as #132's steps
  make them;
- the Judge's three secrets: `warden-openrouter-api-key` (the OpenRouter key, with a spending cap set at OpenRouter; with an Anthropic key attached there (BYOK), the cap is the Anthropic account's spending limit, `docs/data.md`),
  and `warden-langfuse-public-key` and `warden-langfuse-secret-key` (the Langfuse project's keys, from its project
  settings, API keys). Make each in `europe-west1` only, from the keyring so the value is never shown:

  ```sh
  secret-tool lookup service openrouter | gcloud secrets create warden-openrouter-api-key \
    --replication-policy=user-managed --locations=europe-west1 --data-file=- --project=<project-id>
  ```

  and the same for the two Langfuse keys, from the keyring's `langfuse-cloud-public-key` into
  `warden-langfuse-public-key` and `langfuse-cloud-secret-key` into `warden-langfuse-secret-key`. The script grants
  all three to four accounts only: the Scan Jobs' (`warden-scan` and `warden-preview-scan`), for a Judge run, and the
  services' (`warden-run` and `warden-preview-run`), for Ask Warden (#1135). It then prints the `WARDEN_JUDGE_KEYS`
  variable's line. With that repository variable set, each release, rollback and preview pins them on the Scan Jobs,
  and each release and preview on the service's revision too, as `OPENROUTER_API_KEY`, `LANGFUSE_PUBLIC_KEY` and
  `LANGFUSE_SECRET_KEY`. Unset, as until the three exist, a deploy pins none of them: a Judge run stops with a config
  error naming `OPENROUTER_API_KEY`, and Ask Warden answers 503 ("Ask Warden isn't set up on this Warden"). Previews
  share the key and the Langfuse project. **On a Warden set up before #1135, rerun this script before the next
  deploy** with `WARDEN_JUDGE_KEYS` set: Cloud Run checks, as it deploys a revision, that its account may read each
  secret it pins, so that deploy fails until `warden-run` and `warden-preview-run` may read the three;
- optionally, the write app's secrets `warden-github-write-app-client-secret` and
  `warden-github-write-app-private-key` ("[Granting write access](connecting-github.md#granting-write-access)" says how). The script checks them with the rest,
  before it changes anything. With both, it grants them to `warden-run` and `warden-preview-run` and prints the
  `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` variable's line. With neither, it carries on and says Fix PRs stay off until
  both are made and the script is run again. With only one, it stops, naming the missing one.

The `postgres` user's password must be the latest version of `warden-db-password`: the roles step logs in with it.
When they differ, the script says so and prints the `gcloud sql users set-password` command that sets it from the
secret.

**Two sets of identities.** Live (`main`) and owner previews (`preview/*` branches) each get their own service
accounts and their own database roles, with their own passwords. A preview runs on the `warden-preview` service and
the `warden_preview` database, and nothing in it can act as a live account or role, or read a live password.

**What it makes or sets:**

| Step | What |
|---|---|
| APIs | Cloud Run, Cloud SQL Admin, Secret Manager, Artifact Registry, IAM, STS, IAM Credentials and Cloud Scheduler, turned on |
| Artifact Registry | the Docker repositories `warden` (releases) and `warden-preview` (owner previews), in `europe-west1` |
| Cloud SQL | the databases `warden` and `warden_preview`; daily backups, 7 kept; point-in-time recovery with 6 days of logs (Cloud SQL's docs ask for fewer log days than backups); no authorized networks, connectors required, and encrypted connections only (`--ssl-mode=ENCRYPTED_ONLY`) |
| Logging | the `_Default` log bucket keeps 30 days; Data Access audit logs (`DATA_READ`) for Secret Manager only, so each read of a secret is recorded |
| Secrets | `warden-db-app-password`, `warden-db-migrate-password`, `warden-db-admin-password`, `warden-db-preview-app-password` and `warden-db-preview-migrate-password`, the agent hook's pseudonym keys `warden-pseudonym-key` (the live service's) and `warden-preview-pseudonym-key` (the owner previews' own), and the Laptop profiles' secrets keys `warden-profile-secrets-key` (the live service's) and `warden-preview-profile-secrets-key` (the owner previews' own), each a random value piped straight into Secret Manager (never printed or written to a file), stored in `europe-west1` only. A secret that exists is left alone. The pseudonym keys are never rotated: a new key gives every developer a new pseudonym, so their earlier sessions no longer match. The profile secrets keys aren't rotated either: a new key leaves every stored Application key unopenable. It then prints all eighteen secrets' replication (the Judge's three included), and the write app's two when they exist |
| Database roles | run from your machine, as `postgres`, through the Cloud SQL Auth Proxy on a free local port: `server/src/roles.ts` makes the live roles (`warden_migrate`, `warden_app`, `warden_admin`) on `warden`, with their three passwords, then the preview roles (`warden_preview_migrate`, `warden_preview_app`, `warden_preview_admin`) on `warden_preview`, with the app and migrate passwords only: no preview Job runs as it, so `warden_preview_admin` can't log in. Each database lets only its own set connect. The passwords go from Secret Manager into that one process's environment only; the proxy is stopped when the script ends, also on failure. No service account reads the `postgres` password, so **rerun the script after a change to `createRoles`** |
| Service accounts | none has a key. See the table below |
| Workload Identity Federation | the pool `github` and its provider `warden`, which admits only the repository you name, by its numeric id, only a push or a manual dispatch, and only on its `main` and `preview/*` branches. The provider maps each token to its repository id and branch kind (`attribute.deploy`, such as `<repo-id>:main`): only this repository's `main` tokens may act as `warden-deploy`, and only its `preview/*` tokens as `warden-preview-deploy`, so a token from another repository can never match, even through another provider in the pool |
| The services and the job | Cloud Run services `warden` (as `warden-run`, at most 2 instances) and `warden-preview` (as `warden-preview-run`, at most 1 instance), each public with Google's placeholder image, and the Cloud Run job `warden-migrate-preview` (as `warden-preview-migrate`, with Google's placeholder job image). The script makes them because the deploy accounts can't make a service public, and `warden-preview-deploy`'s roles are on the preview service and job themselves. Run again, it puts each one's service account, instance limit and public access back, keeping the image it runs. Sign-in is Clerk's job |
| The daily Job and its trigger | the Cloud Run job `warden-daily-expiry` (as `warden-daily`, with Google's placeholder job image until a release gives it Warden's). The only account bound on the Job is `warden-scheduler` (`roles/run.invoker`, which holds `run.jobs.run`); accounts with `roles/run.developer` on the project, such as `warden-deploy`, and the project's owner can start it too, as Google's [Cloud Run IAM roles](https://docs.cloud.google.com/run/docs/reference/iam/roles) give each of them `run.jobs.run`. Then the Cloud Scheduler job `warden-daily-expiry` in `europe-west1`, which runs it daily at `0 4 * * *` (`Etc/UTC`, after the 03:00 backup) by a `POST` to the Job's `:run` URL with an OAuth token as `warden-scheduler`. Run again, it puts the Job's service account back, keeping its image, and updates the Scheduler job to these values. Cloud Scheduler is free for up to 3 jobs per billing account |
| The Scan Jobs | the Cloud Run job `warden-scan` (as `warden-scan`, with Google's placeholder job image until a release gives it Warden's), which the `warden` service starts once per Scan with the Scan's id and Team as its only override (ADR 0009). `warden-run` gets `roles/run.jobsExecutorWithOverrides` on this Job only: `roles/run.invoker` can't pass an override. Then the owner previews' Scan Job `warden-scan-preview` (as `warden-preview-scan`, the placeholder image until a preview gives it Warden's), which `warden-preview-run` may start with an override and `warden-preview-deploy` may update: the only roles bound on it. No preview account has a role on `warden-scan`. No live account is bound on `warden-scan-preview` either, but `warden-deploy`'s `roles/run.developer` on the project reaches it, as it reaches the daily Job: it can start and update it (`run.jobs.run`, `run.jobs.update`), and the project's owner can too. This is accepted (threat model, R3): `warden-deploy` already updates every live Job, and narrowing its role would mean binding it Job by Job. Run again, it puts each Job's service account back, keeping its image. An existing project gets the Jobs and their accounts by running the script again |

**The service accounts and what each may do:**

| Account | Used by | May |
|---|---|---|
| `warden-run` | the `warden` service | Cloud SQL client; read `warden-db-app-password`, `warden-clerk-secret`, `warden-clerk-jwt-key`, `warden-github-app-client-secret` and `warden-github-app-private-key` (it and `warden-preview-run` are the only accounts that read the GitHub app's client secret, which signs people in); `warden-pseudonym-key` and `warden-profile-secrets-key`, the only account that reads each; when they exist, `warden-github-write-app-client-secret` and `warden-github-write-app-private-key`, for Fix PRs; the Judge's `warden-openrouter-api-key`, `warden-langfuse-public-key` and `warden-langfuse-secret-key`, for Ask Warden (#1135); start `warden-scan` with an override (`roles/run.jobsExecutorWithOverrides` on that Job only) |
| `warden-migrate` | the live migration job | Cloud SQL client; read `warden-db-app-password` and `warden-db-migrate-password`. Not the `postgres` password |
| `warden-daily` | the daily expiry Job `warden-daily-expiry` (the setup script makes it; each release updates its image) | Cloud SQL client; read `warden-db-app-password` and `warden-db-admin-password`. The only account that reads the admin password, so the server can't list Teams |
| `warden-scan` | the Scan Job `warden-scan` (the setup script makes it; each release updates its image) | Cloud SQL client; read `warden-db-app-password` and `warden-github-app-private-key`, to read the Team's repos as the GitHub app; and the Judge's `warden-openrouter-api-key`, `warden-langfuse-public-key` and `warden-langfuse-secret-key`, for a Judge run, which only it, `warden-preview-scan`, `warden-run` and `warden-preview-run` read. Never the admin password: it works inside one Team and lists none. Never the GitHub app's client secret, so it can't sign anyone in to GitHub |
| `warden-deploy` | GitHub Actions on `main` | Cloud Run developer on the project; writer on the `warden` repository; act as `warden-run`, `warden-migrate`, `warden-daily` and `warden-scan`. Reads no secret |
| `warden-preview-run` | the `warden-preview` service | Cloud SQL client; read `warden-db-preview-app-password`, `warden-clerk-secret`, `warden-clerk-jwt-key`, `warden-github-app-client-secret` and `warden-github-app-private-key` (as `warden-run` does: previews share the live read-only GitHub app); `warden-preview-pseudonym-key` and `warden-preview-profile-secrets-key`, the only account that reads each (never the live keys, so a preview's pseudonyms can't be matched against live ones, and a preview can't open a live Laptop profile's Application key); when they exist, the write app's `warden-github-write-app-client-secret` and `warden-github-write-app-private-key` (previews share the live write app too); the Judge's `warden-openrouter-api-key`, `warden-langfuse-public-key` and `warden-langfuse-secret-key`, for Ask Warden (#1135; previews share the live key and Langfuse project); start `warden-scan-preview` with an override (on that Job only) |
| `warden-preview-migrate` | the `warden-migrate-preview` job | Cloud SQL client; read `warden-db-preview-migrate-password` only |
| `warden-preview-scan` | the preview Scan Job `warden-scan-preview` (the setup script makes it; each preview updates its image) | Cloud SQL client; read `warden-db-preview-app-password`, `warden-github-app-private-key` and the Judge's three (as `warden-scan` does; `warden-run` and `warden-preview-run` read them too, for Ask Warden). Never a live password, the admin password or the GitHub app's client secret |
| `warden-preview-deploy` | GitHub Actions on `preview/*` | Cloud Run developer on the `warden-preview` service and the `warden-migrate-preview` and `warden-scan-preview` jobs only, never the project; writer on the `warden-preview` repository only; act as `warden-preview-run`, `warden-preview-migrate` and `warden-preview-scan` only. Reads no secret |
| `warden-scheduler` | Cloud Scheduler | start `warden-daily-expiry` (`roles/run.invoker` on that Job), nothing else; reads no secret. The only account bound on the Job; `roles/run.developer` on the project (`warden-deploy`) and the project's owner also hold `run.jobs.run` |

Previews still share the one Clerk secret key with live for now, and the read-only GitHub app's two secrets (#275):
code on a preview branch can read every installation of that app, as the live service can (`docs/threat-model.md`,
R3).

**Run it.** Below, `<project-id>` is your project, `<instance>` your Cloud SQL instance, and `<owner>/<repo>` the
GitHub repository that deploys (Warden's own: `coherent-bay-515713-r7`, `warden-db` and `DerykHopley/warden`).

1. Sign in, pick the project, and name the repository that may deploy, with its numeric id. The script needs both
   and stops without them:

   ```sh
   gcloud auth login
   gcloud auth application-default login
   gcloud config set project <project-id>
   gcloud components install cloud-sql-proxy
   pnpm install
   export WARDEN_GITHUB_REPO=<owner>/<repo>
   export WARDEN_GITHUB_REPO_ID=$(gh api repos/<owner>/<repo> --jq .id)
   ```

2. Dry run first: it prints every command instead of running it, and needs no credentials. A dry run assumes
   nothing exists yet, so it shows everything a first run would do; the roles step shows `<from warden-db-…>` in
   place of each password. `DRY_RUN=1` is a dry run; unset, empty or `DRY_RUN=0` is a real run; any other value
   (`true`, `yes`) stops the script before it does anything.

   ```sh
   DRY_RUN=1 scripts/gcp-setup.sh <project-id> <instance>
   ```

3. The run:

   ```sh
   scripts/gcp-setup.sh <project-id> <instance>
   ```

   Before changing anything it checks `cloud-sql-proxy`, the server's dependencies, the application-default
   credentials, the instance and the six secrets above, and stops naming any that's missing. It checks the write
   app's two optional secrets too: both or neither, as above, and it stops naming the missing one when only one is
   there. A `gcloud` error
   other than "not found" also stops it, printing the error, and so does a failed roles run, with the roles
   script's own error (which holds no password). Turning on point-in-time recovery restarts the instance once
   (Cloud SQL's docs say so), closing open connections; the script warns first, and skips that flag when it's
   already on.

4. Paste the `gh variable set` lines it prints last. They hold names and ids only, never a secret:
   `GCP_PROJECT_ID`, `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`, `GCP_PREVIEW_DEPLOY_SA` (the preview workflow's
   account), `CLOUD_SQL_CONNECTION`, `VITE_CLERK_PUBLISHABLE_KEY` and `WARDEN_GITHUB_APP_CLIENT_ID` (the GitHub
   app's client id; GitHub refuses a variable name that starts with `GITHUB_`, and the release hands it to the live
   service as `GITHUB_APP_CLIENT_ID`). The publishable key and the client id are public by design; their lines read
   them from your keyring when you paste them. With both write-app secrets in Secret Manager, it also prints
   `WARDEN_GITHUB_WRITE_APP_CLIENT_ID`'s line, the write app's client id, which switches Fix PRs on at the next
   release or preview; without them it prints a note in its place, and Fix PRs stay off. Last comes
   `WARDEN_JUDGE_KEYS`, which switches the Judge's three secrets on for the Scan Jobs (#482) and for the services,
   for Ask Warden (#1135), at the next deploy:

   ```sh
   gh variable set VITE_CLERK_PUBLISHABLE_KEY --body "$(secret-tool lookup service warden-clerk-publishable)" --repo <owner>/<repo>
   gh variable set WARDEN_GITHUB_APP_CLIENT_ID --body "$(secret-tool lookup service warden-github-app-client-id)" --repo <owner>/<repo>
   gh variable set WARDEN_GITHUB_WRITE_APP_CLIENT_ID --body "$(secret-tool lookup service warden-github-write-app-client-id)" --repo <owner>/<repo>
   gh variable set WARDEN_JUDGE_KEYS --body on --repo <owner>/<repo>
   ```

   The script doesn't know who may create a new Team, so it prints no line for `WARDEN_TEAM_CREATORS`. Set it
   yourself to the Clerk user ids of those people (yours, at least), comma-separated. It's optional: unset or empty,
   the list is empty on a release or a preview, and only the Team creation limit decides ("[Creating a Team](people.md#creating-a-team)"). The ids sign nobody in, but this public
   repo's workflow logs show them, like the client ids:

   ```sh
   gh variable set WARDEN_TEAM_CREATORS --body '<user_id>[,<user_id>...]' --repo <owner>/<repo>
   ```

   The same goes for `WARDEN_OPERATORS`, the Clerk user ids of the Operators, who read and delete Feedback
   ("[Feedback](people.md#feedback)"). It's optional too: unset or empty, nobody is an Operator.

   ```sh
   gh variable set WARDEN_OPERATORS --body '<user_id>[,<user_id>...]' --repo <owner>/<repo>
   ```

   `WARDEN_TOTAL_SPENDING_LIMIT_USD`, each person's Total spending limit in dollars (#1710), is optional too: unset or
   empty, it's $0.50. Releases and rollbacks hand it to the revision and the Scan Job. Previews read their own,
   `WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD`, so a preview can run with a lower one.

   ```sh
   gh variable set WARDEN_TOTAL_SPENDING_LIMIT_USD --body 0.50 --repo <owner>/<repo>
   ```

**Why the database keeps a public IP.** A private IP needs a VPC network, private services access and Direct VPC
egress, and Warden has none of them. Instead the instance has no authorized networks, so no address can reach it
directly, and connector enforcement is on, so only the Cloud SQL Auth Proxy and Google's Cloud SQL connectors can
connect, each authorized by IAM. Cloud Run's built-in Cloud SQL connection is the Auth Proxy. The script prints the
instance's IP configuration at the end.

With connectors required, `gcloud sql connect` stops working. To reach the database yourself, run the
[Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/connect-auth-proxy):
`cloud-sql-proxy --port 5433 <project-id>:europe-west1:<instance>`, then `psql -h 127.0.0.1 -p 5433 -U postgres`.
