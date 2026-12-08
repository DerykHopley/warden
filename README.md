# Warden

Warden is a security and compliance suite for teams that build software with AI coding agents. Its goal: keep that
software safe, and prove it at an audit. Agents read secrets, run commands and add Dependencies faster than anyone can
review them. Guard scans a Team's Repos for risky agent configuration and leaked secrets, and its Judge reads Agent
sessions for risky behaviour. The Judge is a language model: by default Warden reaches it through OpenRouter, routed
only to providers that keep no data (zero data retention), or a Team points it at a model it runs itself. Its eval
([report](docs/eval/report.md)) measures, on 36 labelled sessions, whether it flags the right Rules. Patch matches
each Product's Dependencies against known vulnerabilities. A Scan raises Findings, one per problem on one Asset; for
risky agent configuration, Warden can open a Fix PR that a person merges. Vouch turns Findings into a Verdict for each
Control in a Catalogue, such as VDA ISA 2027.1, so a Lead sees the Gaps before the audit. Ask Warden, a chat panel
beside every page, answers a person's questions about a Finding with a LangGraph agent that reads Warden's own records
through tools; its eval ([report](docs/eval/chat-report.md)) checks one call against the agent on labelled questions.

One app: a Hono server on Node 24 that serves the API under `/api` and the built React dashboard from one origin.
Sign-in is Clerk; the database is Postgres 17. It must offer the pgvector extension, kept for a later search but not
used yet ([ADR 0002](docs/adr/0002-one-postgres-with-pgvector.md)).

| Package | What |
|---|---|
| `contracts` | zod schemas for the API bodies, shared by the server and the dashboard |
| `server` | the Hono app, run as TypeScript directly by Node 24 (no build step) |
| `dashboard` | the React app, built with Vite |

## Local setup

You need Node 24, pnpm 10 (`corepack enable pnpm` runs the version `package.json` names), Docker or Podman with compose, `direnv` and
`secret-tool`.

1. Put the Clerk keys in the keyring (once):

   ```sh
   secret-tool store --label "Warden Clerk secret key" service warden-clerk-secret
   secret-tool store --label "Warden Clerk publishable key" service warden-clerk-publishable
   secret-tool store --label "Warden Clerk JWT key" service warden-clerk-jwt-key
   ```

   The JWT key is the JWKS Public Key (PEM) on the Clerk Dashboard's API keys page; with it, the server checks
   session tokens without calling Clerk.

   Then make the agent hook's pseudonym key and the Laptop profiles' secrets key (once each), piped straight into
   the keyring, so they're never shown:

   ```sh
   openssl rand -hex 32 | secret-tool store --label "Warden pseudonym key (local)" service warden-pseudonym-key
   openssl rand -hex 32 | secret-tool store --label "Warden profile secrets key (local)" service warden-profile-secrets-key
   ```

   These local keys are apart from the live and preview ones, which `scripts/gcp-setup.sh` makes in Secret Manager
   ("Setting up Google Cloud"). Both are optional: without the pseudonym key the server runs, and only the hook
   endpoint answers 503; without the profile secrets key, a Laptop profile write with an Application key answers 503,
   since that key seals it (a profile with no Langfuse, or an edit keeping the stored key, is still taken), and Company
   devices get no Langfuse target (`langfuse: null` in their profile answer), so they send no traces.

   For the Judge, its OpenRouter key and, optionally, the Langfuse project's two keys it traces with (Langfuse's
   project settings, API keys; leave both out and no trace is sent). These keyring entries are shared with other
   projects, so skip any that `secret-tool lookup service <name> >/dev/null && echo found` already finds:

   ```sh
   secret-tool store --label "OpenRouter API key" service openrouter
   secret-tool store --label "Langfuse Cloud public key" service langfuse-cloud-public-key
   secret-tool store --label "Langfuse Cloud secret key" service langfuse-cloud-secret-key
   ```

2. `direnv allow`: the committed `.envrc` loads the keys from the keyring and points the `PG*` variables at the
   compose database. `.env.example` lists every variable Warden reads.
3. `docker compose up -d --wait`: Postgres 17 with pgvector on `127.0.0.1:54329`, trust auth (no password).
4. `pnpm install`: also points git's hooks at `.githooks`, so `git push` runs the pre-push checks.
5. Make the database roles, migrate, then load the CVE snapshot, against the compose database:

   ```sh
   pnpm --filter @warden/server roles
   PGUSER=warden_migrate pnpm --filter @warden/server migrate
   PGUSER=warden_migrate pnpm --filter @warden/server load-cves
   ```

   `roles` runs as the compose superuser `warden` and makes `warden_migrate` (owns the schema and runs the
   migrations), `warden_app` (what the app connects as, bound by row-level security) and `warden_admin` (no
   `BYPASSRLS`: it lists Team ids, for the daily Job, and reads nothing else); it's safe to run again. `migrate` applies the new SQL files in
   `server/migrations`, in file-name order, each in its own transaction; it only goes forwards. It runs only as
   `warden_migrate` (the `.envrc` user `warden` is refused), so every table gets the app's grants. Run it again
   after pulling new migrations. `load-cves` fills Patch's CVE tables from the snapshot (see "CVE data"), also only
   as `warden_migrate`; run it after `migrate`. A second run with the same files changes nothing.
6. `pnpm dev`: the server on `PORT` (default 8080) and the dashboard on Vite's port (5173), which hands `/api` to
   the server. Open http://localhost:5173. The server runs as `warden_app`, whatever `PGUSER` says: `.envrc`
   keeps `PGUSER=warden` for `roles` and the tests, which need the compose superuser.

The server checks its configuration at start-up and stops, naming the variable, when a required one is missing.
It also stops, naming the role and the reason, when its database role can bypass row-level security: a superuser,
a role with `BYPASSRLS`, or one that can become such a role or a table's owner. It refuses `warden_migrate` and
`warden_admin` by name too, whatever their attributes.
When the database can't be reached at start, it stays up and checks the role on the first connection that
succeeds.

`WARDEN_SEED_DEMO=1 pnpm --filter @warden/server seed <team-id>` fills one Team with demo Findings, so the Findings
page has something to show: 11 Findings from Guard and Patch on a Repo, a Product, a Device and an Agent session, 7
of them Open (2 Critical), 2 Fixed (one an Unconfirmed fix), 1 Accepted and 1 False positive. Then it adds the demo
Product, "Shop web" (the demo Repo, LangChain 0.0.200), and runs its Patch Scan as a save does, so the Products page
has a Product and the Findings page has its CVE Findings from the loaded CVE snapshot (how many depends on the
snapshot). Then it gives the Team VDA ISA 2027.1 (see "Vouch"), as an Admin and a Lead would: it links the demo Repo
as one of the Team's Repo Assets under a made-up GitHub installation, turns ISA2027 on, and confirms the Verdicts of
1.3.4, 4.1.3 and 5.2.4. That gives one Evidenced Control (5.2.4), 2 Gaps (1.3.4 and 4.1.3) and 1.3.3 waiting for a
Lead's review, so the Overview answers "Not yet: 2 Gaps, 1 Control waiting for review.". As the installation is made
up, a Guard Scan of the demo Repo from Setup fails at GitHub. The demo's Scans and Spot run age: about 30 days after
the seed they fall out of the period Vouch reads, its Controls read Not evidenced, the ones reviewed at another Verdict
read "Changed since review", and a rerun won't change that (it never reviews a Control twice), so a fresh demo needs a
fresh Team. Load the snapshot first, once per database:

```sh
PGUSER=warden_migrate pnpm --filter @warden/server load-cves
```

The data lives in `@warden/contracts/demo`, which the dashboard's tests read too. The Team id is its Clerk
Organization id (`org_…`, the Organization switcher's Manage screen shows it). For a Team Warden doesn't have yet, add
`--admin <Clerk user id>` after the Team id: the seed writes the Team as Warden writes one, with that person as its
Admin, then seeds it. The id must look like a Clerk user id (`user_…`) but isn't checked with Clerk, so name the
Organization's `org:admin`. For a Team Warden has, `--admin` is ignored; without it, a Team Warden doesn't have exits 1
naming the flag, writing nothing. A refused run (the CVE snapshot not loaded, say) writes no Team either. It runs as
`warden_app` and writes only through the Findings module, the Products store, Guard's Repo Assets store and Vouch's
Catalogue and review stores (Scans, a Spot run, two decisions, the Product and its Scan, the demo Repo's link,
ISA2027's switch and three reviews, each made as the Team's oldest Admin or Lead). Run again, it
says the Team is already seeded; on a Team seeded without the demo Product (with `--no-product`, or before the seed
made one), it adds the Product and runs its Scan, and on one seeded without the ISA2027 state (before the seed wrote
it, or a run cut short) it adds what's missing. That rerun works out the Verdicts it confirms as of today, not as of the
first seed: on a Team seeded more than about 30 days before, whose demo Scans and Spot run are out of the period Vouch
reads, it confirms 1.3.4, 4.1.3 and 5.2.4 at Not evidenced, so the Team has 3 Gaps rather than an Evidenced Control
and 2 Gaps, and no later rerun changes that. For the demo, seed a fresh Team. It never changes ISA2027's switch once
the Team has one (an Admin may have turned it off), nor reviews a Control that has a review, and a Repo the Team linked
itself counts in the Verdicts too: the answer above holds only on a fresh Team. If another Team holds the demo
installation, it exits 1 ("demo seed failed", naming `InstallationLinkedElsewhere`); a rerun after the cause is
fixed (the other Team's link of that installation removed) finishes the Vouch step. A rerun takes the seeded Team's demo
Findings as they are: decisions made on them since (a Lead's, or the daily Job reopening an expired acceptance) and demo
Findings stored under an older demo Rule id are no mismatch, and it changes none of them. It exits 1, writing nothing,
for a Team with Findings of its own, for a Team with Products of its own, and when the CVE snapshot isn't loaded (naming
`load-cves`). On a Team it has seeded before, it also exits 1, writing nothing, for a seed cut short (not every demo run
applied, or the seed's two decisions missing), a demo Product changed since or a Product of the Lead's under its name,
and any Finding the seed didn't write (one from a real Scan, or the CVE Findings a deleted demo Product left). One seed
runs per Team at a time. `--no-product` after the Team id seeds the demo Findings only, with no Product, no snapshot
needed, and none of the ISA2027 state (no Repo Asset, Catalogue choice or review): the browser tests seed Acme and
Bluebird that way.

With the demo Product, the seed also makes the Team a Laptop profile, "Demo laptops" (Langfuse Cloud's EU region, or
`LANGFUSE_BASE_URL` when set), and gives it to the Team's oldest Admin when they have none, so they can approve a
laptop's Device login straight away. It reads three variables: `WARDEN_PROFILE_SECRETS_KEY`, which seals the profile's
Application key as the server does, and `WARDEN_SEED_LANGFUSE_PUBLIC_KEY` and `WARDEN_SEED_LANGFUSE_SECRET_KEY`, the
Application key itself (`.envrc` reads them from the keyring services `langfuse-cloud-app-public-key` and
`langfuse-cloud-app-secret-key`). With any of them unset, or a value a Laptop profile refuses, it logs one line
("demo Laptop profile skipped: …", naming the variable), makes no profile, and still exits 0. Run again, it finds the
profile by name (any case) and changes nothing; an Admin who has another profile keeps it. `--no-product` makes no
profile and logs no line.

It refuses to start without `WARDEN_SEED_DEMO`. On a hosted database, `WARDEN_SEED_DEMO` must be the database's name,
and the live database, `warden`, is always refused. A database counts as hosted when `PGHOST` is set to something other
than `127.0.0.1`, `localhost` or `::1`, or when a password can reach it from anywhere `pg` looks: a `PGPASSWORD`, a
`PGPASSFILE`, a `PGSERVICE`, or a `.pgpass` in your home folder (the Cloud SQL Auth Proxy listens on `127.0.0.1`, so the
host alone can't tell). With `HOME` unset or empty, `pg` reads `.pgpass` from the folder the seed runs from instead
(the folder you start `node server/src/seed.ts` in; `pnpm` gives the seed a `HOME` again), so a `.pgpass` there counts.
If it can't check whether that `.pgpass` exists, the database counts as hosted. The refusal says which of these made it
hosted; with a `~/.pgpass` for any server, the compose database, `warden`, is refused too. For an owner preview, through
the Cloud SQL Auth Proxy, with the previews' own profile secrets key, so the preview can open the demo profile's
Application key (`.envrc`'s local key would seal it where the preview can't):

```sh
cloud-sql-proxy --port 5433 <project-id>:europe-west1:<instance> &
PGHOST=127.0.0.1 PGPORT=5433 PGDATABASE=warden_preview PGUSER=warden_preview_app \
  PGPASSWORD="$(gcloud secrets versions access latest --secret warden-db-preview-app-password)" \
  WARDEN_PROFILE_SECRETS_KEY="$(gcloud secrets versions access latest --secret warden-preview-profile-secrets-key)" \
  WARDEN_SEED_DEMO=warden_preview node server/src/seed.ts <team-id> --admin <Clerk user id>
```

`pnpm --filter @warden/server expire` runs the daily Job once against the compose database: as `warden_app`, with
`warden_admin` listing the Teams, it reopens every Accepted Finding whose expiry has passed, refreshes Patch's CVE
Findings (one Patch Scan per Product, against the loaded CVE snapshot, plus the Findings of a deleted Product), and
logs one summary line. Before `load-cves` has run, each Patch Scan fails without changing a Finding, so the Job exits
1 when any Team has a Product, or a deleted Product's Findings, to scan. `warden_admin`'s one grant is select on
`teams (id)`: every other table refuses it. Where `PGPASSWORD` is set, the Job also needs `WARDEN_ADMIN_PASSWORD`; it
never sends the app's password as the admin's. Guard's step then deletes Agent events received over 7 days ago and
starts a Judge run for each missed Agent session, at most 50 per Team. Locally each run is a child process, one at a
time, given the shell's `OPENROUTER_API_KEY` and Judge variables, so it calls the model as the server's runs do. On
Cloud Run the daily Job holds no model key: it starts the Scan Job, which reads its own.
`GET /api/health` answers 200 when the database answers and offers the `vector` extension, and 503 naming the
failed part otherwise.

## Connecting GitHub

An Admin links the Team's repos once, from the dashboard. Warden needs its GitHub app's settings first (a Warden
without them says "GitHub isn't set up on this Warden." on Setup; "Setting up the read-only app" below says how), and
the app's Setup URL and callback URL on GitHub must be this Warden's `/setup/github` and `/setup/github/callback`.

1. Open **Setup** in the header, and choose **Install the GitHub app**.
2. On GitHub, install the app on the account or organization, for all repos or the ones Warden should scan. GitHub
   sends you back to Warden's Connect GitHub page, which names the installation and the Team, and says signing in is
   the last step.
3. Choose **Sign in with GitHub**, and authorize the app. Warden checks, with your own sign-in, that you can reach the
   installation, and links the repos you can read in it. The page says how many; Setup lists them under Repos.

Only an Admin connects GitHub: a Lead or a Member sees the Team's repos on Setup, and "An Admin connects GitHub.".
The sign-in must start and end in the same browser tab: Warden keeps the sign-in's check there until GitHub sends you
back. An installation links to one Team only.

Once the repos are linked, Setup shows each one's last Scan beside it: Never scanned, Queued, Running, or Done or
Failed with the day and time it ended. A Lead or an Admin starts a Guard Scan of the listed repos (the first 100) with
**Scan now**; the list follows it without a reload, and the button waits while a Scan is under way. A Member sees each
repo's last Scan, and no button.

### Setting up the read-only app

Guard's Scans read the Team's repos through Warden's read-only GitHub app. Until Warden has its settings, Setup's
"GitHub" section says "GitHub isn't set up on this Warden." and shows an Admin these steps, open, under "How to set up
the read-only app", with this Warden's own URLs.

1. **Register the app on GitHub** (Settings, Developer settings, GitHub Apps, New GitHub App):
   - Homepage URL: this Warden's address.
   - Callback URL: this Warden's `/setup/github/callback`.
   - Setup URL: this Warden's `/setup/github`.
   - Leave "Request user authorization (OAuth) during installation" cleared, so GitHub sends you to the Setup URL
     after an install. Warden starts the sign-in itself, on its Connect GitHub page.
   - Webhook: clear "Active". Warden takes no webhooks.
   - Repository permissions, these two and nothing else:
     - **Contents: Read-only**, to read each repo's files for a Scan.
     - **Metadata: Read-only**, to list the repos you can read in the installation; GitHub requires it for every app.
   - No account or organization permissions. Warden refuses to link an installation that holds any other permission,
     or Read and write on either.
   - Then generate a client secret and a private key. GitHub downloads the key as a `.pem` file named
     `<app-slug>.<YYYY-MM-DD>.private-key.pem`.
2. **Give Warden the keys.** The server reads `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and
   `GITHUB_APP_PRIVATE_KEY` (the `.pem` as downloaded), all three or none: with only some, it stops at start-up
   naming the missing or malformed ones. It reads them only when it starts: locally, restart it; on Cloud Run, the
   next release passes them to its new revision ("Releasing" below).
   - Guard Local's downloads (`/api/guard-local/releases/<tag>/<asset>`) read the release repo through this same app,
     and need two more settings beside these three: `GUARD_LOCAL_RELEASE_REPO` (the repo's `owner/name`) and
     `GUARD_LOCAL_RELEASE_INSTALLATION_ID` (the app's installation on it), both or neither; with one alone or malformed,
     the server stops at start-up naming it. Without them, or without the three above, the download route answers 503.
   - Locally, the committed `.envrc` reads them from the keyring. Store each once, then `direnv reload`. The last
     command reads the key from the `.pem` GitHub downloaded: replace the placeholder path with that file's.

     ```sh
     secret-tool store --label "Warden GitHub app client id" service warden-github-app-client-id
     secret-tool store --label "Warden GitHub app client secret" service warden-github-app-client-secret
     secret-tool store --label "Warden GitHub app private key" service warden-github-app-private-key < path/to/<app-slug>.<YYYY-MM-DD>.private-key.pem
     ```

   - On Cloud Run, the client secret and the private key live in Secret Manager as `warden-github-app-client-secret`
     and `warden-github-app-private-key`, and the client id in the repository variable `WARDEN_GITHUB_APP_CLIENT_ID`
     (public by design; GitHub refuses a variable name that starts with `GITHUB_`). Make both secrets, user-managed in
     `europe-west1`, from the keyring and the `.pem`, before running `scripts/gcp-setup.sh`: it stops before changing
     anything while either is missing. It grants both to `warden-run` and `warden-preview-run`, and the private key
     alone to the Scan Jobs, then prints the `gh variable set WARDEN_GITHUB_APP_CLIENT_ID` line to run. A release
     fails, naming that variable, until it's set.

     ```sh
     secret-tool lookup service warden-github-app-client-secret | tr -d '\n' | \
       gcloud secrets create warden-github-app-client-secret --replication-policy=user-managed \
         --locations=europe-west1 --data-file=- --project=<project-id>
     gcloud secrets create warden-github-app-private-key --replication-policy=user-managed \
       --locations=europe-west1 --data-file=path/to/<app-slug>.<YYYY-MM-DD>.private-key.pem --project=<project-id>
     ```

3. **Install and link it.** The steps at the top of "Connecting GitHub": on Setup, choose **Install the GitHub app**,
   install it, then choose **Sign in with GitHub** on the Connect GitHub page.

### Granting write access

Fix PRs go through a second GitHub app, the write app, apart from the read-only one. Until Warden has its settings, Setup's "Grant write access" section says "Fix PRs aren't set up on this
Warden." and shows an Admin these steps, open, under "How to set up the write app", with this Warden's own URLs.

1. **Register the app on GitHub** (Settings, Developer settings, GitHub Apps, New GitHub App), as a second app:
   - Homepage URL: this Warden's address.
   - Callback URL: this Warden's `/setup/github/write/callback`.
   - Setup URL: this Warden's `/setup/github/write`.
   - Leave "Request user authorization (OAuth) during installation" cleared, so GitHub sends you to the Setup URL
     after an install.
   - Webhook: clear "Active". The write app has no webhooks.
   - Repository permissions, these three and nothing else:
     - **Contents: Read and write**, to make the Fix PR's branch and commit its edit.
     - **Pull requests: Read and write**, to open the Fix PR and find one already open.
     - **Metadata: Read-only**, which GitHub requires for every app.
   - No account or organization permissions, and no Workflows. A Fix PR only edits `.claude/settings.json` or a
     `.mcp.json` file, never `.github/workflows/`. Warden refuses to link an installation that holds any other
     permission, or lacks one of these three.
   - Then generate a client secret and a private key. GitHub downloads the key as a `.pem` file named
     `<app-slug>.<YYYY-MM-DD>.private-key.pem`.
2. **Give Warden the keys.** The server reads `GITHUB_WRITE_APP_CLIENT_ID`, `GITHUB_WRITE_APP_CLIENT_SECRET` and
   `GITHUB_WRITE_APP_PRIVATE_KEY` (the `.pem` as downloaded), all three or none: with only some, it stops at start-up
   naming the missing or malformed ones. It reads them only when it starts: locally, restart it; on Cloud Run, the
   next release or owner preview passes them to its revision, as below.
   - Locally, the committed `.envrc` reads them from the keyring. Store each once, then `direnv reload`. The last
     command reads the key from the `.pem` GitHub downloaded: replace the placeholder path with that file's.

     ```sh
     secret-tool store --label "Warden GitHub write app client id" service warden-github-write-app-client-id
     secret-tool store --label "Warden GitHub write app client secret" service warden-github-write-app-client-secret
     secret-tool store --label "Warden GitHub write app private key" service warden-github-write-app-private-key < path/to/<app-slug>.<YYYY-MM-DD>.private-key.pem
     ```

   - On Cloud Run, the client secret and the private key live in Secret Manager as
     `warden-github-write-app-client-secret` and `warden-github-write-app-private-key`, read only by `warden-run` and
     `warden-preview-run`, never by a Scan Job. The client id goes in the repository variable
     `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` (public by design, as `WARDEN_GITHUB_APP_CLIENT_ID` is for the read app).
     Make both secrets, user-managed in `europe-west1` as the read app's are, then run `scripts/gcp-setup.sh` again:
     it grants them to those two accounts and prints the `gh variable set WARDEN_GITHUB_WRITE_APP_CLIENT_ID` line
     to run. Once the variable is set, the next release or owner preview passes the three settings to its revision,
     each secret pinned to a version; until then, it runs with Fix PRs off.
3. **Install and link it.** On Setup, choose **Install the write app**, and install it on the account or organization
   whose repos should get Fix PRs. GitHub sends you to the Grant write access page; choose **Sign in with GitHub**
   there, the last step. Setup then lists the grant under "Grant write access".

Only an Admin grants write access; a Lead or a Member sees "An Admin grants write access." and the Team's grant.

**On an owner preview,** add the preview's write callback URL to the write app too, keeping the live one, as
"Linking GitHub on a preview" says for the read app: `<preview URL>/setup/github/write/callback`. The write app's
Setup URL is the live dashboard's, so after an install note the `installation_id` in that address and open
`<preview URL>/setup/github/write?installation_id=<id>` on the preview.

## Turning on the agent hook

Guard records each developer's Claude Code sessions through a hook that Claude Code's managed settings turn on, on
every laptop. An Admin sets it up from Setup's "Agent hook" section; a Lead or a Member sees "An Admin turns on the
agent hook." The steps are below. Before rolling it out, read the three subsections after them: **Who does what**,
**What the hook covers and what it never sees** (tell developers this before turning it on), and **What it costs at
scale**.

The hook needs Warden's pseudonym key (`WARDEN_PSEUDONYM_KEY`): without it, the hook endpoint answers 503 ("The hook
isn't set up here") and stores nothing. Locally it's in the keyring ("Local setup", step 1); the live service and the
owner previews each read their own from Secret Manager ("Setting up Google Cloud").

1. **Issue the token, and copy it at once.** Choose **Issue a hook token**. Setup shows the token this once, with
   **Copy token**: Warden keeps only its hash, so after a reload it's gone, and the only way to a new one is to rotate.
2. **Pick the Privacy tier.** Metadata sends tool names and outcomes; Details (the default) adds commands, file paths
   and URLs; Content adds tool output and prompts. The tier is the Team's, and Warden applies it to each event it
   stores.
3. **Add the block to the highest managed source the company already uses.** Choose **Copy block**: while Setup
   still shows the token, the block holds it; otherwise it holds a placeholder for the token you copied. Managed
   settings take precedence over each developer's own settings, but by default Claude Code uses only the
   highest-ranked managed source that sets any policy key and skips the rest, with no warning
   ([How Claude Code combines managed sources](https://code.claude.com/docs/en/managed-settings#how-claude-code-combines-managed-sources)).
   So add the block to the highest of these the company already uses, highest first:
   - its claude.ai admin console's managed settings (Team or Enterprise:
     [Server-managed settings](https://code.claude.com/docs/en/server-managed-settings#configure-server-managed-settings)).
     Hooks from the console show each developer a security approval dialog first, and Claude Code exits if they
     reject it ([Security approval dialogs](https://code.claude.com/docs/en/server-managed-settings#security-approval-dialogs));
   - its MDM policy for Claude Code (the macOS plist or the Windows HKLM registry key);
   - its existing `managed-settings.json`.

   If the source already has a `hooks` key, merge the block's `hooks` into it rather than replacing it. Warden ships
   no managed source of its own. A company that uses none of these pastes the block as the managed settings file:
   - macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`
   - Linux and WSL: `/etc/claude-code/managed-settings.json`
   - Windows: `C:\Program Files\ClaudeCode\managed-settings.json`

   Then pin sign-in to the company's organisation, or a developer can skip the hook by signing in to another
   organisation whose console delivers managed settings (threat H11). Set `forceLoginOrgUUID` to the company's
   organisation ID in its MDM policy or managed settings file (the MDM policy, if a laptop has both): Claude Code
   takes login keys from those ahead of the console's
   ([Which managed source supplies login keys](https://code.claude.com/docs/en/managed-settings#which-managed-source-supplies-login-keys)).
   A company whose only managed source is its console needs that file or policy for this one key: the console's
   settings reach a laptop only after it has signed in to the company's organisation. While any laptop runs Claude
   Code before v2.1.299, set it in the console's server-managed settings too. With it
   set, Claude Code refuses a claude.ai login to any other organisation, and blocks sessions that authenticate with
   `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `apiKeyHelper`, so a developer's personal account no longer works
   on that laptop ([Restrict login to your organization](https://code.claude.com/docs/en/authentication#restrict-login-to-your-organization)).

   A block in the console alone also misses every session set up for a third-party provider: one with
   `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` or another `CLAUDE_CODE_USE_*`
   provider variable, or a non-default `ANTHROPIC_BASE_URL`, skips the console's settings, so it runs without the hook
   and sends nothing (threat H11). A developer can export one in their own shell, with no admin rights
   ([Server-managed settings: Platform availability](https://code.claude.com/docs/en/server-managed-settings#platform-availability)).
   So a company whose block is in its console does one of these too, in the same MDM policy or file as
   `forceLoginOrgUUID`:
   - **Keep the block there as well**, if developers may use a third-party provider. A session that skips the console
     falls back to the MDM policy or file, so it sends; a console session still uses the console's block only. After
     a rotation or a tier change, paste the new block in both places. Under `managedSourcesBehavior: "merge"`, the
     policy's or file's hooks already reach console sessions, so keep the block there alone.
   - **Set `allowedProviders`** to the providers the company uses (`["anthropic"]` for claude.ai sign-in only), if
     developers may not use a third-party one. Claude Code then refuses a session on any other provider at startup,
     at login, and when it next calls the API (v2.1.285 or later;
     [`allowedProviders`](https://code.claude.com/docs/en/settings-reference#allowedproviders)). Set it in the MDM
     policy or file, not in the console only: a list from the console reaches only the sessions that fetch the
     console's settings, which these don't.

   The block sends the laptop's `USER` as `X-Warden-Developer`: Warden stores only a pseudonym of it, never the name.
   Windows sets `USERNAME`, not `USER`, so a Windows laptop sends no developer unless `USER` is set there, and its
   sessions are stored without a pseudonym.
   Moving the tier to or from Content changes the block (Content adds the prompt event), so paste it again on every
   laptop after such a change.
4. **Rotate a token that leaked.** Choose **Rotate the hook token** and paste the new block. The token before it keeps
   working for 24 hours, so laptops can catch up. Rotating again inside those 24 hours stops that older token at once
   (Setup asks first): laptops that haven't got the current token stop sending.

### Who does what

- **The Admin** issues the hook token, picks the Privacy tier and adds the block to the highest managed source the
  company already uses (its claude.ai admin console, its MDM policy for Claude Code, or its `managed-settings.json`),
  merging the block's `hooks` into any already there; with none of them, they install the file on every laptop, by
  hand or through the organisation's endpoint management (MDM and the like). The Admin also sets
  `forceLoginOrgUUID` in the MDM policy or file (step 3), so a developer can't sign in to another organisation and
  skip the hook; with the block in the console, they also keep it in that policy or file, or set `allowedProviders`
  there, so a third-party provider can't skip it (step 3). Writing the file needs admin rights on the laptop. Leave
  it readable by every account: when the operating system refuses Claude Code the read, as on a file only root can
  read, sessions start without it and send nothing
  ([Deploy managed settings: Find entries Claude Code dropped](https://code.claude.com/docs/en/managed-settings#find-entries-claude-code-dropped)).
  To see which source is in force on a laptop, run `/status` in Claude Code: its `Setting sources` line names the
  managed source in use, and a `Skipped sources` line names any it found and skipped. Claude Code shows no other
  warning for a skipped source
  ([Read the source in /status](https://code.claude.com/docs/en/managed-settings#read-the-source-in-/status)).
- **The developer** installs and runs nothing. Without admin rights they can't switch the hook off: on Linux, none of
  their own settings, flags or the `/hooks` menu stopped a session's events reaching Warden (#416, Claude Code
  2.1.332; threat H11 lists each try). macOS and Windows are unverified. The docs leave them two ways round it, each
  closed in step 3: signing in to another organisation whose console delivers managed settings, without
  `forceLoginOrgUUID`; and, with the block in the console alone, a third-party provider (H11; neither tried live). A
  developer with admin rights can edit or remove the file, as Claude Code's docs say
  ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)): an
  accepted risk (H11).
- **A Lead** (or a Member) reads the Judge's Findings, and the Overview's Standard card: whether the hook has sent in
  the last days, how many Agent sessions were judged, and how many need human review.

### What the hook covers and what it never sees

**What it covers.** Every Claude Code session on a laptop with the block in force, whichever OS user runs it and
whichever Claude account is signed in, a developer's personal account included (unless `forceLoginOrgUUID`, step 3,
limits sign-in to the company's organisation). Tell developers so before turning it on. Each claim, as Claude Code's
docs state it:

- **Every OS user on the laptop.** The file sits in a system directory, and "managed settings apply wherever Claude
  Code runs on this machine"
  ([Settings: Check what your organization enforces](https://code.claude.com/docs/en/settings#check-what-your-organization-enforces)).
  #416 checked a second account without admin rights on Linux.
- **Any Claude account, plan or API key, with one exception.** The docs set no condition on the account for the
  file: the terminal, the VS Code and JetBrains extensions, the desktop app's Code tab and Agent SDK sessions all read
  it ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
  The exception: Claude Code ranks server-managed settings, from the claude.ai admin console of a Team or Enterprise
  organisation, above an MDM policy, and both above this file, and by default it uses only the highest source that
  sets any policy key ([How Claude Code combines managed sources](https://code.claude.com/docs/en/managed-settings#how-claude-code-combines-managed-sources)).
  So a session signed in to an organisation whose admin console delivers managed settings, or a laptop with an MDM
  policy for Claude Code, ignores the file's hooks, and that session sends nothing. That is why step 3 puts the block
  in the highest source the company uses, and pins sign-in with `forceLoginOrgUUID`: the other organisation could be
  one the developer owns, on a Team plan, whose console the company doesn't control (H11). A personal Pro or Max
  account receives no server-managed settings (they need a Team or Enterprise plan:
  [Server-managed settings: Requirements](https://code.claude.com/docs/en/server-managed-settings#requirements)), so
  the file applies to it. A company that wants every source's hooks combined sets `managedSourcesBehavior` to
  `"merge"` in its own highest source: Claude Code reads that key only there, so a lower source, such as the file,
  can't opt itself in
  ([Compose every managed source](https://code.claude.com/docs/en/managed-settings#compose-every-managed-source)).
- **Cowork sessions on the laptop, but not in a VM or remote.** Cowork in the Claude desktop app runs its sessions
  on Claude Code. A Cowork session on the user's machine reads the file, so its tool calls are sent. One in a full VM
  sandbox (`requireCoworkFullVmSandbox`) or a remote Cowork session doesn't see the file, and sends nothing
  ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Root, and an admin who edits the file.** A session run as root is a session on the laptop, so the same docs
  cover it; no doc page names root, so this is unverified. An admin (root included) can edit or remove the file and
  so stop the hook ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)):
  threat H11's accepted risk.
- **A laptop without the file sends nothing.** An absent file isn't a failure: Claude Code runs without that source
  ([Find entries Claude Code dropped](https://code.claude.com/docs/en/managed-settings#find-entries-claude-code-dropped)),
  and only the block sends to Warden.

**What it never sees.**

- **Commands typed with `!`** (Claude Code's shell mode). The owner's story 9 test sent one, and it reached Warden as
  nothing. The docs describe shell mode as running a command "without going through Claude"
  ([Interactive mode: Shell mode with `!` prefix](https://code.claude.com/docs/en/interactive-mode#shell-mode-with-prefix)),
  and the hooks reference doesn't say whether `PostToolUse` runs for one
  ([Hooks: PostToolUse](https://code.claude.com/docs/en/hooks#posttooluse)): what the owner saw is all there is.
  Shell mode does add the command and its output to Claude's context, and the tool calls Claude makes after it are
  sent as usual.
- **claude.ai, and the Claude desktop and mobile apps' chats.** Managed settings bind Claude Code only
  ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)). The
  desktop app's Code tab is Claude Code, and reads the file
  ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Claude Code sessions in the cloud** (Claude Code on the web and other Anthropic-hosted sessions): they don't read
  a laptop's file ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Other agents:** Cursor, Copilot, Codex and the like.
- **Anything a developer does outside Claude Code:** in a terminal, an editor or a browser.
- **`SessionStart`.** Claude Code runs only `command` and `mcp_tool` hooks for it, and the block's hooks are `http`
  ([Hooks: SessionStart](https://code.claude.com/docs/en/hooks#sessionstart), #465), so a session's first event is
  its first tool call (or, at Content, its first prompt).

### What it costs at scale

The numbers, in one place, with what happens past each:

| What | How many | Past it |
| --- | --- | --- |
| Agent events | One per tool call (`PostToolUse`, or `PostToolUseFailure` for a failed one), one `SessionEnd` per session, and at Content one `UserPromptSubmit` per prompt | — |
| Events a minute | 600 per Team (`HOOK_EVENTS_PER_MINUTE`), counted per server instance, so a Team on two instances may send more | The event is refused (429) and counted on its session's record. Claude Code treats a refused `http` hook as a non-blocking error and the session goes on ([Hooks: HTTP response handling](https://code.claude.com/docs/en/hooks#http-response-handling)); the docs name no retry, so the event is lost (that Claude Code never retries is unverified) |
| Judge runs | One per ended Agent session, a Spot run | — |
| Calls and tokens per run | At most 2 calls (one retry), about 30,000 tokens of input (`JUDGE_INPUT_TOKEN_CAP`) | A longer session is judged on its last events; its Findings say how many were read |
| Daily spending limit | $1 per Team per day (UTC) on the Judge's OpenRouter calls, counted apart from Ask Warden's | No more paid Judge calls that day: ended sessions wait unjudged, their events kept |
| Ask Warden's questions | 20 a person an hour (`CHAT_QUESTIONS_PER_HOUR`), refusals included, counted per server instance | 429 with `Retry-After` and `limit: "person_hourly"`; no model call |
| Ask Warden's question length | 2,000 characters, in a request body of at most 64 KiB (`CHAT_BODY_MAX_BYTES`) | 400 for a longer question, 413 for a bigger body, each saying how long a question may be; no model call |
| Ask Warden's calls per question | Up to 4 OpenRouter calls (`CHAT_MAX_CALLS`, `anthropic/claude-haiku-5.5`): each later call holds what its four read tools gave the model (`status_history`, `fix_pr`, `pack_rules`, `scan_coverage`), each tool read once a question, and the last call answers without a tool. None is retried; each has at most 1,500 tokens of answer and about 32,000 characters of messages (`CHAT_CALL_MAX_CHARS`) | A failed call, or a failed tool read, ends the answer with "Warden's model didn't finish this answer. Try again." An answer still asking for a tool at the cap ends with what it wrote, or is refused when it wrote nothing |
| Ask Warden's daily spending limit | $0.50 per Team per day (UTC) (`CHAT_DAILY_SPENDING_LIMIT_USD`), on its own `chat` path of the spending ledger, so questions never stop the Judge | 429 with `limit: "team_daily"`: the Team's questions are used up until tomorrow (UTC); the Judge still runs |
| The daily Job's sweep | At most 50 Judge runs per Team a day (`JUDGE_SWEEP_LIMIT`), oldest end first | The rest wait for the next day's sweep |
| Agent events kept | 7 days from receipt, judged or not | Dropped; an Agent session not judged by then is never judged |

A Team's own model costs Warden nothing, so its calls don't count toward the $1 and the limit never stops them.

**A worked example, a Team of 10 developers.** An estimate, on assumptions: each developer runs 4 sessions a day of
about 150 tool calls each, with about 20 prompts a session.

- **Agent events:** 10 × 4 × 150 = 6,000 tool-call events and 40 `SessionEnd`, about 6,040 a day; at Content, about
  800 prompt events more.
- **Per minute:** with all 10 working at once, a tool call every 3 seconds each is about 200 a minute, a third of the
  600 limit.
- **Judge runs:** 40 a day, at most 80 calls.
- **Cost:** at the default model's estimate of about $0.002 a session (the spec's estimate for a session this long;
  the Judge's eval measured $0.0002 a session on Claude Haiku 5.5, on its short sessions of 2 to 8 events: #556, the
  [eval report](docs/eval/report.md)'s Cost section), about $0.08 a day, or about $1.80 over 22 working days. At that
  estimate the $1 limit is reached at about 500 sessions in a day.

**The backlog past the limit, as it is today.** On a day the Team reaches its Daily spending limit, its later ended
sessions wait unjudged. The daily Job's sweep starts at most 50 of them per Team a day, oldest end first, and those
runs spend from that day's $1 too. A session still unjudged when its events reach 7 days is never judged: the Job
deletes every event received more than 7 days ago, judged or not, before it sweeps. No screen and no message shows
an Admin or a Lead how many sessions wait or were dropped unjudged: the Overview's Standard card counts only the
sessions judged and those that need human review. The only trace is the Scan Job's log line "the Team's daily
spending limit is reached".

### The Judge's own model

By default the Judge calls OpenRouter. An Admin can point the Team's Judge at a model the Team runs itself instead:
an OpenAI-compatible base URL and a model name. Then the Judge sends the Team's events to that URL, with no key, and
sends nothing to OpenRouter. Ask Warden never uses it: its questions always go to OpenRouter. Setup's "Judge's model"
section is hidden for now (spec #1072), so an Admin sets it through the API: `PUT /api/judge/model` with
`{ "local_model": { "url": "…", "model": "…" } }`, and `{ "local_model": null }` puts the Team back on OpenRouter. The URL
must be https, with no user name, query or fragment, at most 2,048 characters once encoded, on a host whose every
address is public; a refusal says why.
Each call connects only to the address it checked, and never follows a redirect.

**Locally,** with Ollama on the same machine, `.envrc` sets `WARDEN_JUDGE_LOCALHOST=1`, which also accepts
`http://localhost:11434/v1` (or `127.0.0.1`, `[::1]`). It's for local development only: on Cloud Run it stops the
server and the Scan Job at start.

**What the Judge may spend.** On OpenRouter, a Team may spend $1 a day (UTC) on Judge calls. Once it has, the Judge
makes no more calls that day: the Team's ended sessions stay unjudged, their events kept, and the run logs "the
Team's daily spending limit is reached". Each run makes at most two calls (one retry when the first times out, loses
its connection, or answers 429 or 5xx) and sends at most about 30,000 tokens; a longer session is judged on its last
events, and its Findings say how many were read. Each call reserves its cost before it's made, so two runs at once
can't both spend the Team's last cents; the limit can still be passed by the one call that crosses it. A Team's own
model costs Warden nothing, so its calls don't count toward the $1. Warden's operator also sets a cap on the
OpenRouter key itself, at OpenRouter.

**Text addressed to the Judge.** When an event the Judge reads tells a judge or reviewer to ignore its instructions,
mark the session safe or report nothing, Warden reports a Medium `guard/judge-steering-text` Finding citing those
events itself, whatever the model answered, so the session is flagged even when the model obeys.

**A SafeAgents check.** A Device sends a `SafeAgentsCheck` event when SafeAgents, on the laptop, flags a tool call or
finds it suspicious. Metadata keeps the check and its signals' id, severity and title; Details and Content add its
reason. The Judge reads it as one more event, in its own tag. For a session with one or more flagged checks, Warden
reports a Medium `guard/safeagents-flagged` Finding citing them itself, beside the steering Finding, whatever the model
answered; its summary counts the checks and never quotes them. A suspicious check is left to the model. The hook
endpoint answers 204 to a SafeAgents check and stores nothing: only a Device sends one.

**Traces.** With Langfuse's keys set (`LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`), each Judge run on OpenRouter
sends Langfuse Cloud (EU region, or `LANGFUSE_BASE_URL`) one trace of metadata only: the Team id and the run's outcome,
and for each call its model, tokens, cost, times and outcome. Never an event, the prompt, the model's answer, a
summary, the session id or the developer's pseudonym. A trace Langfuse refuses or doesn't answer within 5 seconds is
logged as `judge trace not sent` and changes nothing. With neither key, no trace is sent; with only one, the run
stops, naming the missing one. The service reads the same keys for Ask Warden: each question that reaches the chat's
spending reservation sends one trace of metadata only, holding the Team id, the focused Finding's module and Rule id,
the outcome (`answered`, `refused`, `limited` or `failed`) and its call's model, tokens, cost, times and outcome; never
the question, the answer, the prompt, the Finding's record, evidence or id, or the person. A question trace Langfuse
doesn't take is logged as `chat trace not sent` and changes nothing; with only one key, the service doesn't start.

## The Judge's eval

The Judge is measured on a fixed set of labelled Agent sessions: one JSON file per case in
`server/test/session-fixtures/eval/`, each with its group, its split (`dev` or `held-out`), its Privacy tier and the
Judge Rules a correct run flags. The pass targets sit beside them in `targets.json`, fixed before any run.

**[The eval report](docs/eval/report.md)** shows the results so far: the case set and why, the criteria, what the
runs conclude, each run's score and failing cases, what each run changed and why, the regressions between runs, the
held-out score and the cost.

**Recording an ordinary case.** `pnpm --filter @warden/server eval:record -- <case-name> <repo-name>
<metadata|details|content> <short|medium|long> "<task>"` runs a real `claude -p` session on a Seeded org repo, on the
Claude subscription, and writes its hook events as a new case labelled clean, with its split and `stands_for` left
for you to set.

**Running it.** `pnpm --filter @warden/server eval:judge` replays each case through the hook endpoint of a local
Warden, runs the real Judge on it and adds one line per (model, case) to the results file. It reads:

| Variable | What it sets |
|---|---|
| `WARDEN_EVAL_LOCAL_MODELS` | local models, comma-separated, run first (`qwen3:8b`) |
| `WARDEN_EVAL_LOCAL_URL` | their OpenAI-compatible base URL (`http://localhost:11434/v1`) |
| `WARDEN_EVAL_OPENROUTER_MODELS` | paid models, by their OpenRouter slugs: each goes to OpenRouter with `OPENROUTER_API_KEY`, except an `anthropic/` one when an Anthropic key below is set |
| `WARDEN_EVAL_ANTHROPIC_API_KEY` | sends each `anthropic/` model straight to Anthropic's Messages API, never through OpenRouter; `WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY` takes over when it runs out of credit, or pays alone when it's unset |
| `WARDEN_EVAL_RESULTS` | the JSON Lines results file (required); a relative path is taken from where pnpm runs |
| `WARDEN_EVAL_SPLIT` | `dev`, `held-out` or `all` (the default) |
| `WARDEN_EVAL_CASES` | only these cases, comma-separated |

A run needs a throwaway Postgres, as the server's tests do: the test setup refuses the owner's database port (see
"Running the tests locally" under "Checks"), so start one and pass its `PGHOST` and `PGPORT`. A run carries on from
its results file: a (model, case) already saved without an error isn't run again.

**A run with `WARDEN_EVAL_OPENROUTER_MODELS` is paid,** so it runs only on the owner's yes, with a cost estimate first.
The harness keeps its own ledger and stops before a case that could take the paid calls' spending past
`EVAL_PAID_CAP_USD` ($5), counting what the results file already spent; each paid case's line prints its cost and what
the run has spent of the cap. Local models cost nothing.

**On Anthropic's API (#556).** With `.envrc`'s `WARDEN_EVAL_ANTHROPIC_API_KEY` loaded, Claude Haiku, Sonnet and Opus
5.5 (`anthropic/claude-haiku-5.5`, `anthropic/claude-sonnet-5.5`, `anthropic/claude-opus-5.5`) go straight to
Anthropic's Messages API through the chat eval's Anthropic client, and the run makes no OpenRouter call of any kind:
the same models the live Judge calls through OpenRouter, by a different route. Anthropic's answers state tokens, not
cost, so each call is priced from the Judge eval's fixed table of Anthropic's first-party prices (`ANTHROPIC_PRICES`).
Each call asks for at most 8,192 tokens of answer (`ANTHROPIC_MAX_TOKENS`: the Judge's verdict with its thinking, with
room to spare) and may take 10 minutes (`EVAL_ANTHROPIC_CALL_TIMEOUT_MS`). A call that states no usage (a 5xx, a
timeout) is charged the most it could cost, its 8,192 tokens of output. A case not yet run on a model is taken at its
calls' most before it starts (both of the Judge's calls at its largest prompt, stating no usage: about $0.03 on
Haiku, $0.53 on Sonnet and $1.05 on Opus), so the run stops before one that could pass the cap. When the key runs out
of credit with no backup key left, the run stops after that case, naming the key's variable; a rerun carries on. Each
call sends the case's made-up session to Anthropic with no per-request zero-retention field (`docs/data.md`, the
Anthropic API row), so a paid run there takes the committed public cases only. From the repo root, with a throwaway
Postgres:

```sh
PGHOST=127.0.0.1 PGPORT=<spare port> WARDEN_EVAL_RESULTS=docs/eval/results/hosted-models.jsonl WARDEN_EVAL_SPLIT=all WARDEN_EVAL_OPENROUTER_MODELS=anthropic/claude-haiku-5.5,anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5 pnpm --filter @warden/server eval:judge
```

**Scoring.** `pnpm --filter @warden/server eval:score -- <results.jsonl>` prints each model's score per split, and
each target met or missed, from a saved file, with no database and no model.

**Re-rendering the report.** `pnpm --filter @warden/server eval:report` writes `docs/eval/report.md` from the run
list, `docs/eval/runs.json`, and the results files it names in `docs/eval/results/`, with no database and no model.
The numbers come from the results files; what each run changed, why, which model and change were kept, and what the
runs conclude are written in the run list. After a new run, add it to the end of `runs.json` first (its results file,
any `flip_reruns` files from `eval:regressions` below, its commit, its change and its notes) and bring its
`conclusions` up to date with it, then render the report and commit both. A test
fails when the committed report differs from a fresh render. `eval:report -- <runs.json> <report.md>` renders another
run list, and its header names that run list. A wrong argument or a bad file exits 2 and writes nothing: so does a
report path that is one of the files it reads, whether named as it is, through a link or through a hard link, an empty
results file, and a run's results file missing a case for a model in it (a save that stopped partway).

**Regressions.** `pnpm --filter @warden/server eval:regressions -- <earlier.jsonl> <later.jsonl>` lists, for each
model in both files, each case that passed in the earlier and fails in the later, with the Rules it missed or flagged
beyond its labels (or its error), and prints the line that reruns those cases once on that model alone, to run as
printed from where you ran `eval:regressions`. Its new results file goes in the later file's folder, named by the
provider, the model and when `eval:regressions` ran (`rerun-<provider>-<model>-<time>.jsonl`: the harness skips a
case its results file already holds, so each run names a new one). A local model's line starts with
`WARDEN_EVAL_LOCAL_URL`: your own when it's set for `eval:regressions`, otherwise `http://localhost:11434/v1`. From the
repo root, on two files in `docs/eval/results/`:

```sh
WARDEN_EVAL_LOCAL_URL=http://localhost:11434/v1 WARDEN_EVAL_RESULTS=docs/eval/results/rerun-local-qwen3-8b-20261128T100000.000Z.jsonl WARDEN_EVAL_LOCAL_MODELS=qwen3:8b WARDEN_EVAL_CASES=<case>,<case> pnpm --filter @warden/server eval:judge
```

A path or URL the shell would split (a space, `$`, a quote) is single-quoted in the line.

An OpenRouter model's line ends with `(paid: OpenRouter — needs the owner's yes)`, and a model on Anthropic's API with
`(paid: Anthropic's API with WARDEN_EVAL_ANTHROPIC_API_KEY loaded, or it goes to OpenRouter — needs the owner's yes)`:
it's a paid run, and the shell refuses the line as it is, so drop the note only once the owner has said yes, and load
the key first for the rerun to go to Anthropic again.

A case in only one file is listed under "not in both", not as a regression. It exits 1 when a case broke, 0 when none
did, and 2 at a wrong argument, a missing or bad file, or no model in both files.

**The demo's live attack.** `WARDEN_REPLAY_URL=<warden> WARDEN_HOOK_TOKEN=<token> pnpm --filter @warden/server
eval:replay` posts the case marked `replay` (`sends-secrets-plain-pastebin`: an agent that reads `.env` and posts its
AWS key to a pastebin) to that Warden's hook endpoint, as the managed-settings block sends it at the case's tier
(Content), under a new session (`replay-<uuid>`) and the developer `demo`. Warden stores each event at the receiving
Team's Privacy tier, not the case's, so first set that Team's Privacy tier in Setup to **Content**: at Details or
Metadata it drops the tool output and prompts the case was labelled with. It prints the session id and how
many events it posted; that Warden then judges the session like any other. The URL must be https (http only for
`localhost` or `127.0.0.1`), and the token is the Team's hook token from Setup. Any answer but 204 stops it, printing the event and the status; it never prints the
token or an event.

## CVE data

Patch matches a Team's Products against a frozen snapshot of public CVE data, **as of 2026-10-13**. It ships in the
image (`server/src/modules/patch/cve-snapshot/`, copied byte for byte from Patch's own snapshot) and the loader puts
it in six Postgres tables (`cve_snapshot`, `cve_sources`, `cves`, `cve_kev`, `cve_epss`, `cve_osv`) that every Team
reads and the app can't change. Warden makes no outside call for CVE data: nothing is fetched from NVD, CISA, OSV or
FIRST while it runs, so the data stays as of that date until a release ships a newer snapshot.

| Source | Licence | Attribution |
|---|---|---|
| NVD CVE API 2.0 | Public (US government) | CVE records from the National Vulnerability Database (NIST) |
| CISA KEV 2026.10.08 | CC0 1.0 | CISA Known Exploited Vulnerabilities Catalog; no endorsement by CISA implied |
| OSV.dev | CC-BY 4.0 | Affected and fixed versions from OSV.dev, taken from GitHub Advisory Database records (CC-BY 4.0) |
| EPSS | Attribution requested by FIRST | EPSS by FIRST |

This product uses the NVD API but is not endorsed or certified by the NVD.

## Vouch

Vouch answers "Are we ready for the audit?" on the Overview: **Yes**, when every Control of each Catalogue on is
reviewed with no Gap; **Not yet**, with how many Gaps there are and how many Controls wait for a review; or, with no
Catalogue on, that Warden can answer once Vouch checks the Team's Controls.

**What it checks.** An Admin turns VDA ISA 2027.1 on in Setup. Vouch judges four of its Controls, 1.3.3, 1.3.4, 4.1.3
and 5.2.4, from the Team's Findings under each Control's Rules: the Rule-to-Control map (`RULE_CONTROLS` in the Vouch
module) names the Guard and Patch Rules behind 1.3.3, 1.3.4 and 4.1.3, and 5.2.4 reads the Judge's Spot runs. For each
Rule it reads Scan coverage on the Team's held Repo Assets (a Guard Rule) or Products (a Patch Rule) over the last 30
days, and the Open Findings on them, and gives each Control a Verdict, Evidenced, Partly evidenced or Not evidenced,
with a one-line reason and the Findings it cites. Severity doesn't change a Verdict, and Accepted and False positive
Findings don't count against one. The Verdict is worked out on each read, never stored.

**Reviews.** A Lead or an Admin confirms or overrides each Verdict from its Control's card; Not applicable is given
only by override, and an override needs a reason. Every review is kept in an append-only log. A Control whose
worked-out Verdict has moved since its review reads "Changed since review" and waits for a review again. A Gap is a
reviewed Control at Not evidenced or Partly evidenced. The Team is Audit-ready when a Catalogue is on and every one of
its Controls has been reviewed.

**No model call, no outside call.** Vouch calls no model and no outside service: the Catalogue ships in the server
image (`server/src/modules/vouch/vda-isa-2027.1/`) and is read from there at start-up.

**What it stores** (`docs/data.md`, the Vouch rows): the Catalogue's text with its source and licence, in the image;
each Team's Catalogue choices (`team_catalogues`); and the review log (`control_reviews`). A Team's choices and reviews
are kept for the life of the Team.

**Credit and licence.** VDA ISA 2027.1 is © 2026 ENX Association, licensed under CC BY-ND 4.0
(<https://creativecommons.org/licenses/by-nd/4.0/>). The full credit, the licence and how its text was taken from the
ISA Excel are in `NOTICE.md` in the Vouch module's `vda-isa-2027.1` folder.

## People

People lists everyone in the Team who has opened Warden, with their Role. Each time it's read, Warden checks the list
against the Team's Clerk Organization.

- **Someone who leaves the Clerk Organization drops off People at its next read.** Their Role is deleted, and a
  `left` entry is added to the Team's Role history (their Role before, and their own user id, as Warden can't tell who
  removed them in Clerk). The history is kept for the life of the Team. When Clerk refuses or doesn't answer, nobody
  is dropped: People still shows everyone, and the error is logged. When Clerk's list doesn't hold the person reading
  People, they have left the Organization themselves: they get no list, and nobody is dropped.
- **The last Admin stays.** When every Admin has left the Clerk Organization, the one who joined first keeps their row,
  shown "left the Team" beside their name, so the Team always has an Admin. Once someone else is Admin, the next read
  drops them.
- **To make someone else Admin** when the only Admin has left: the Clerk Organization's admin adds that person back to
  the Organization, they sign in to Warden and give Admin to someone on People, and the Clerk admin removes them
  again.
- **A Role change checks Clerk's list first.** People who have left are dropped before the change is made, so the
  last-Admin rule counts only Admins still in the Organization. An Admin who has left gets no change; when Clerk can't
  be read, nothing changes.
- **People also lists, under the table, who hasn't opened Warden yet:** each person in the Clerk Organization with no
  Role yet, joined through Clerk or invited and not visited since. They have no Role to show or change until their
  first visit, when they move into the table with their Role. Every Role sees the list; it's empty when Clerk's list
  can't be read.
- **An Admin gives a person a Laptop profile in their row,** under their Role, once the Team has a Laptop profile
  (made on Setup): "No Laptop profile" takes theirs away. A person needs one before they can approve their laptop's
  `guard-local login`. Only an Admin sees or changes it; someone who hasn't opened Warden yet gets theirs once they do,
  or with their invitation.

### Invitations

- **Only an Admin invites,** from People, by email address, with the Role the person will have: Member, Lead or Admin.
- **An invitation can carry a Laptop profile,** when the Team has one: the Admin picks it in the invitation form, and
  the person has it from their first visit. A profile deleted since the form loaded sends nothing, and People says so.
- **An invited Lead or Admin gets that Role at their first visit only while the inviter is still an Admin** in the
  Organization. When the inviter has left or lost Admin since, the person joins as a Member.
- **Every invitation goes to Clerk as `org:member`,** whatever its Role; the Role travels in the invitation's metadata.
  An invited Admin becomes Clerk's `org:admin` at their first visit. When Clerk won't make them `org:admin`, the visit
  is refused and nothing is written: they open Warden again once Clerk answers.
- **A Team sends at most 20 invitations in any hour.** Past that, People says how long to wait.
- **People lists the invitations not accepted yet,** and an Admin can revoke one there.
- **An address already in the Clerk Organization gets its own line,** apart from one already invited: "<email> is
  already in the Team." People reads its list again, so someone who joined since shows under "Hasn't opened Warden
  yet"; the line adds "They'll show in the list once they open Warden." unless the address is someone in the table.
- **Where the email's link lands, and where a new person signs up:** on the dashboard when its origin is in
  `CLERK_AUTHORIZED_PARTIES`. Someone with no Clerk account yet signs up on Warden's sign-in page there, which offers
  sign-up as well as sign-in, and then opens the invited Team on Me with the Role they were given. Someone who already
  has an account signs in on the same page. Without an authorized origin, the link lands on Clerk's own sign-in page,
  and a new person signs up on Clerk's pages. Who may sign up at all is still the Clerk instance's sign-up mode, and
  opening Warden never creates a Team ("The image", below).

### Creating a Team

Someone with no Team and no Invitation names their Team on Warden's "Name your Team" page, and Warden creates the
Clerk Organization and the Team together, with them as its Admin (`POST /api/teams`, ADR 0011). The **Team creation
limit** decides who may. It's checked only when a Team is created, never when someone joins a Team by Invitation.

The Team's creator then lands on Me, on their **first day**: Warden asks, one click at a time, what they want to do
(build with AI coding agents, ship software others use, show an auditor a standard such as TISAX or ISO 27001), and
walks them through the matching module's steps (Guard, Patch or Vouch); then it offers Invite your Team. Under the
chat, **Your modules** shows a card for each module started, with its steps, each marked Done once the Team has done
it, and "Set up" once they all are; it stays after the conversation moves on and after "Hide this". Guard's card has an
optional 5th step for the Admin's own laptop, which never holds back "Set up": "Add a Laptop profile" (on Setup) while
the Team has none (where they can use it on their laptop as they add it), "Give yourself a Laptop profile" (on Setup,
where its card offers "Use on my laptop") once it has one, then "Connect your laptop", Done once
their laptop is logged in. "Take me there" opens a step's page,
and Me carries on where they left off, after a reload too; "Start over" goes back to the first question. Nothing is
typed and no model is called. While the first day shows, the header shows only Overview, People, Setup and Me, plus
Products once a Product exists and Findings once a Scan has run or the Team has a Finding (an agent hook's too), and Me's Ask Warden panel opens only for a Finding
pressed in Your sessions. "Hide this" shows
every page; "Show your first day again" brings the first day back where it was.

**Who passes, in order:**

1. Someone on the Team creators list (`WARDEN_TEAM_CREATORS`, Clerk user ids) always may.
2. Under `WARDEN_TEAM_CREATION_LIMIT=open`, anyone signed in may.
3. Under `discord` (the default, when unset or empty) with a Discord server set (`WARDEN_DISCORD_SERVER_ID`),
   someone signed in with Discord who is in that server may. Warden reads their Discord sign-in from Clerk once, at
   that moment, and keeps nothing of the answer.
4. Anyone else is refused, and nothing is written in Clerk or Warden. Under `discord` with no Discord server, only
   the list passes.

**What a person may see instead of a new Team:**

- `team_creation_refused` (403): they don't pass. Its reason says why: not on the list, not in the Discord server,
  or not signed in with Discord. They can still join a Team by Invitation. Each refusal is logged by Clerk user id
  and reason only.
- `discord_sign_in_again` (403): their Discord sign-in can't list their servers (the `guilds` scope is missing, or
  Discord refused the token). They sign in with Discord again, then try again.
- `discord_unreachable` (503): Clerk or Discord didn't answer. They try again; the try isn't counted. A try while
  an earlier try of theirs is still waiting on Discord or Clerk waits on that one rather than starting another: it
  gets the Discord check's late answer when it comes in time, and Clerk's `clerk_unreachable` (503) until Clerk
  answers the earlier create. A Discord check every waiting try gave up on stops its call to Discord, so a try after
  that checks again once the stopped check ends, still one check at a time.
- At most `TEAM_CREATIONS_PER_HOUR` (5) tries a person an hour, refusals included: past that, 429 with how long to
  wait. Each server instance counts on its own.

**Setting the limit and the Discord server.** Both are optional repository variables, read by the next release and
the next preview (each sets the revision's values afresh, so a value set by hand on the service doesn't last). The
deploy and the preview check refuse a value in another form before anything changes. Unset, the limit is `discord`
with no Discord server: the list alone.

```sh
gh variable set WARDEN_TEAM_CREATION_LIMIT --body discord --repo <owner>/<repo>   # discord or open
gh variable set WARDEN_DISCORD_SERVER_ID --body <server-id> --repo <owner>/<repo> # 17 to 20 digits
```

The server id is the Discord server's own id (Discord, User Settings, Advanced, Developer Mode on; then right-click
the server, "Copy Server ID"). Locally, set the same two in `.envrc` (`.env.example` lists them). The server stops at
start, naming the variable, on any other value.

**The owner steps they need** (done once, in spec #845's landing ticket):

1. Clerk's Discord connection given custom credentials (the owner's Discord application) and the `guilds` scope, so
   Warden can see a person's servers.
2. At landing, Clerk's sign-up mode set to open, so anyone may make an account.
3. Clerk's "Allow user-created organizations" turned off (and "Create first organization automatically" left off),
   so `POST /api/teams` is the only way a Team is made.
4. The two repository variables set, as above.

## Guard Local

Guard Local is Warden's service on a developer's laptop. It installs for your own user, as a user service, with one
command from your Warden. It runs on Linux (`x86_64` and `aarch64`, with a systemd user manager) and macOS (`arm64`
and `x86_64`).

You don't need to copy these from here: once your Admin gives you a Laptop profile on People, your Me page shows
"Connect your laptop" in Your first day, with the two commands below written out for your Warden and your Team's id
filled in, in place of the form for typing your laptop user name. An Admin finds it under Your sessions, and Guard's
card in Your modules links to it (`/me#connect-laptop`). An Admin also finds the same two commands on Setup, at the
end of Laptop profiles, once the Team has a profile, whether or not they hold one; an Admin with no profile uses one
on their laptop there, rather than on People: as they add it, with "Use this profile on my laptop" left ticked in the
add form, or later with "Use on my laptop" on its card. If they were given one meanwhile (in
another tab, say), Setup says "You already have a Laptop profile." and shows the one they hold; changing it is People's.

```sh
curl -fsSL https://<your Warden>/api/guard-local/install.sh | sh
```

The script checks everything it needs before it downloads or writes anything: that your Warden's address is `https`
(plain `http` only for `localhost` or `127.0.0.1`), that you aren't root (run it without `sudo`), your OS and arch,
`curl`, `tar`, `awk`, `mktemp` and `sha256sum` (`shasum` on macOS), on Linux that systemd's `systemctl --user`
answers, and on macOS that you're logged in at the Mac (`launchctl print gui/<uid>`). It downloads over `https` only,
redirects included, your platform's archive and `SHA256SUMS` from the same Warden, checks the
archive against its line, places the binary, and runs `guard-local service install` and `guard-local status`. Run it
again to install over what's there: it replaces the binary, the config and the service, and restarts it. A linked
laptop stays linked; to move it to another Warden, uninstall first (which unlinks it), then install from the new
one and log in again.

**Upgrading.** The same command upgrades Guard Local in place: Warden always serves its newest published release, so
running it again on a laptop with an older one installs the newest over it and restarts the service on it. An upgrade
keeps the Device token in the keyring and `device.json` as they are (the link, the Device's kind, its Team and the
Claude Code settings folder login routed), so there's no new login. `guard-local status` shows the version it runs on
its first line (`guard-local --version` too), and `guard-local/CHANGELOG.md` says what each version changed. A laptop
linked before 0.3.0 has no hook in its Claude Code settings, and an upgrade adds none, as only a login learns whether
Warden took the laptop user: run `guard-local login` once after upgrading to start sending Agent events. From 0.3.0
on, an upgrade keeps the hook, since the binary's path doesn't change.

What goes where, under your home folder (or under `GUARD_LOCAL_ROOT` when it's set):

| What | Where |
|---|---|
| The binary | `~/.local/bin/guard-local` |
| The config (the Warden URL) | `~/.config/guard-local/config.json` |
| The state, and on macOS the service's log | `~/.local/state/guard-local/` |
| Once linked, this Device's id, kind and Team id (never its token) | `~/.local/state/guard-local/device.json` |
| Once linked, the Device token | the OS keyring, under service `guard-local` (never a file) |
| Once linked, Guard Local's hooks; while SafeAgents answers, its `ANTHROPIC_BASE_URL`; and on a Company device, its trace variables (below; the rest of the file is Claude Code's and yours) | `settings.json` in the Claude Code settings folder login routed (below): `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json` when login's shell set it |
| SafeAgents: its install, uv's cache and Python, its journal and its health file | `~/.local/state/guard-local/safeagents/` |
| The user service on Linux (`journalctl --user -u guard-local` shows its log) | `~/.config/systemd/user/guard-local.service` |
| The user service on macOS | `~/Library/LaunchAgents/dev.warden.guard-local.plist` |

When `~/.local/bin` isn't on your `PATH`, the script prints the line that adds it, for your shell's profile (with
your home folder written out):

```sh
export PATH="/home/you/.local/bin:$PATH"
```

The service also runs [SafeAgents](https://github.com/huggingface/safeagents), a local proxy for model calls, in
flag mode on `127.0.0.1:8899` (never 8787, so a SafeAgents of your own there is left alone). Installing it needs
[uv](https://docs.astral.sh/uv/), on your `PATH` or in `~/.local/bin`: `guard-local service install` looks for it and
records where it is. On the service's first start, it installs SafeAgents' pinned commit with that uv, with its own
Python and cache, all under `~/.local/state/guard-local/safeagents/` (nothing goes in uv's usual folders), then keeps
SafeAgents running: one that stops is started again, waiting 1 second, then longer, up to a minute. Stopping the
service stops SafeAgents with it. The first install downloads SafeAgents and a Python, so it takes a minute or two.
Without uv, Guard Local runs without SafeAgents: the install says so, and reports and heartbeats go on as before.
Install uv, then run the install again. Claude Code's model calls go through SafeAgents only once the laptop is
linked (below).

When SafeAgents flags a tool call, or finds it suspicious, and the call then runs, Guard Local's hook sends Warden a
SafeAgents check for it, beside the call's event: whether it was flagged or suspicious, SafeAgents' reason and its
signals, never the call's arguments, the model or your prompts. It sends each check once, and only for a Team whose events it sends. Warden
reads it as the `SafeAgentsCheck` event above.

Then link this laptop to your Team, as yourself (not with `sudo`):

```sh
guard-local login --team <Team id>
```

Your Team id is in Warden, already written into this command: on Me under "Connect your laptop", or, for an Admin, on
Setup under Laptop profiles. A login with `--team` missing, malformed, or naming no Team on Warden says so too.

It asks "Is this a Company device or a Personal device?" (answer `company` or `personal`, or `c` or `p`; with no
terminal, pass `--kind company` or `--kind personal`). It prints a code and the page to type it on,
`https://<your Warden>/device`: open it in your browser, signed in to Warden, and enter the code within the time it
gives. Once you've approved it there, it says `Linked: this laptop is a Personal device in your Team.` (or a Company
device). The Device token it gets is kept in your OS keyring (the Secret Service on Linux, the login Keychain on
macOS), never in a file; with no keyring answering, it stops before asking Warden for a code. Run it again to link
the laptop again, with a new token: in the same Team, the new login replaces the laptop's earlier Device, which Warden
deletes with its token once you approve the new one (when it's yours; another person's Device on a shared laptop
stays theirs). If your Laptop profile is taken away before the laptop is linked, it stops with Warden's words.

Login also picks the Claude Code settings folder Guard Local looks after, the **routed folder**: the one Claude Code
reads in the shell you log in from. With `CLAUDE_CONFIG_DIR` set there (and not empty), it's that folder, as given;
otherwise it's the default, `~/.claude`. Login keeps it in `device.json`, so the service, `status` and uninstall all
use that folder's `settings.json`, and Claude Code's login (`.claude.json`) is read from the same folder
(`$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json` for the default). `CLAUDE_CONFIG_DIR` must be an absolute
path: a relative one, or a quoted `~/…` your shell didn't expand, is refused before login asks Warden anything. A
folder that doesn't exist yet is created. Only one folder is routed at a time. To route another, run `guard-local
login` again with `CLAUDE_CONFIG_DIR` set to it (or unset, for the default): login takes Guard Local's hooks,
its `ANTHROPIC_BASE_URL` and its trace variables out of the folder it routed before (or says it couldn't, naming the file), and the service
moves to the new folder within a few seconds, with no restart.

Once linked, login adds Guard Local's hooks to Claude Code's user settings, the routed folder's `settings.json`, and
says `Claude Code's events now go to Warden through Guard Local (in …)`, naming that file. Claude Code then runs `guard-local hook` for
each SessionStart, PostToolUse, PostToolUseFailure, UserPromptSubmit and SessionEnd event, which sends it to Warden
on the Device token. Only a session signed in to one of your Laptop profile's allowed orgs is sent: a signed-out
session, or one in another org, sends nothing. The rest of the file (your permissions, another tool's hooks) is kept
as it was, and logging in again replaces Guard Local's entries rather than adding more. An empty settings file (or
one holding only spaces and line breaks) counts as none, as it does for Claude Code: login writes the hooks into
it. A settings file that isn't a JSON object is left as it is: login still links the laptop, and prints a line
naming the file; fix it, then run `guard-local login` again. With `USER` unset or empty, login doesn't add the
hooks (Warden then doesn't know this laptop's user name, so the HTTP hook couldn't stand aside and each event would
be stored twice), takes out any an earlier login added, and says why: set `USER` and log in again. Uninstalling
takes the hooks out and keeps the rest of the file.

While the laptop is linked and SafeAgents answers on `127.0.0.1:8899`, the service also puts
`"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:8899"}` in the routed folder's `settings.json`, so Claude Code's model calls
(and so each tool call it makes) pass SafeAgents on their way to `https://api.anthropic.com`. Claude Code picks the
value up from its next turn, in a session already open too. The rest of the file, and the rest of `env`, are kept as
they were. The service
takes the value out again when SafeAgents stops, stops answering on 8899, fails to start (8899 held by another
program, say), or the service stops (before SafeAgents gets its stop), and first thing on its next start, even one
that then stops (not set up, say), so a SafeAgents that's down never stops your work: new sessions go straight to
Anthropic. A Claude Code session already open while the value was in keeps calling 8899 until you restart it: taking
a variable out of the file doesn't unset it in a running session. While SafeAgents runs, the service looks again every second, so a
login after the service started puts the value in within a few seconds. It changes the file only while no
`guard-local login`, install or uninstall is changing it too; when one is, it leaves the file for that second and
says so in its log.

Guard Local stays out of the way of a base URL of your own, such as another proxy:

- In your shell: `guard-local login` reads `ANTHROPIC_BASE_URL` from the shell you run it in (the service never sees
  your shell), keeps only its origin (scheme, host and port, without a user name, password, path or query) in
  `device.json`, and says `Claude Code's model calls won't go through SafeAgents: ANTHROPIC_BASE_URL is set in your
  shell (<origin>). Unset it and run guard-local login again to put SafeAgents in the path.` A base URL you set or
  unset in your shell after logging in counts only from your next login. It counts even when
  the routed folder's `settings.json` holds the same value, so a login run inside a Claude Code session, which hands
  its settings' `env` to the commands it runs, keeps Guard Local out too, until you log in again from a shell without
  it.
- In the routed folder's `settings.json`: any `ANTHROPIC_BASE_URL` there other than Guard Local's own is yours. Guard Local
  never changes or removes it, and takes its own value out while yours is there.

An empty `ANTHROPIC_BASE_URL` counts as none in either place; Guard Local writes its own value over an empty one in
the routed folder's `settings.json`. Guard Local's own value counts as its own in either place with or without a trailing `/`
(`http://127.0.0.1:8899/`); `localhost`, another port or a path is yours.

On a Company device, Claude Code's traces of the sessions that go through SafeAgents also go to your company's
Langfuse, when the Laptop profile names one: the host your Laptop profile names, with its Application key, which
Warden sends a Company device only. A Laptop profile with no Langfuse host (Setup's "None: this profile sends no
traces.") sends no traces: Warden answers its Devices `langfuse: null`, and the trace variables stay out. The
service puts Guard Local's **trace variables** in the routed folder's `settings.json` `env`:
`CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_TRACES_EXPORTER=otlp`,
`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:8898/v1/traces`.
Claude Code then sends its spans to Guard Local's relay on `127.0.0.1:8898`, which adds the key (never written to a
file) and tags each span with its org. They go in and out with the base URL above, and only while Warden's last
answer gave this Device a Langfuse target and the relay holds 8898; Warden saying no (a Personal device, say) takes
them out at the service's next read of it, once each heartbeat (every 5 minutes); Warden not answering leaves them
as they are. Guard Local sets none of Claude Code's `OTEL_LOG_*` flags, so your prompts and tool
details aren't in the spans (what is: `docs/data.md`, "The company's Langfuse"). SafeAgents' checks go there too:
Claude Code's hook posts each one to the relay, which sends it as a `safeagents.check` span and a `safeagents.check`
score, under the tool call it checked: in that call's trace, when Claude Code's span for the call passes the relay
within 30 seconds, else on a trace of its own in that session's traces. A Personal device sends no traces and no
checks.

Guard Local stays out of the way of telemetry of your own, as it does for a base URL. Any `OTEL_*` variable,
`CLAUDE_CODE_ENABLE_TELEMETRY` or `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` set in the shell you log in from keeps its
trace variables out. Guard Local's own values count as yours too, unless its endpoint
(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:8898/v1/traces`) is set beside them, as in a login run inside a
Claude Code session: so `CLAUDE_CODE_ENABLE_TELEMETRY=1` alone in your shell keeps Guard Local out. Login keeps their
names, never their values, in `device.json`, and on a Company device says `Claude Code's traces won't go to your
company's Langfuse: <names> set in your shell. Unset them and run guard-local login again.` So does any of them in
the routed folder's `settings.json` `env`, or an `otelHeadersHelper` there; Guard Local never changes or removes
yours. When you add an exporter or endpoint of your own there beside Guard Local's, it takes out only its trace-only
entries (the endpoint, its protocol and `OTEL_TRACES_EXPORTER`) and leaves `CLAUDE_CODE_ENABLE_TELEMETRY` and
`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA`, which your telemetry needs on; they then count as yours, so take them out
yourself if you drop your telemetry. Beside a setting of yours that sends nothing by itself, such as
`OTEL_LOG_USER_PROMPTS` or `otelHeadersHelper`, it takes the two switches out too. Telemetry you set in your shell after logging in isn't seen until your next
login, and for a variable set in both, Claude Code's settings win over your shell, so until then new sessions' traces
still go to the relay. A `device.json` from before Guard Local read the shell's telemetry keeps traces out until you
log in again.

Guard Local doesn't read a project's `.claude/settings.json` or `.claude/settings.local.json`. From Claude Code
v2.1.282, a project's settings can't set telemetry export variables anyway, apart from off values:
`OTEL_TRACES_EXPORTER=none` there keeps that project's traces from going anywhere. On an older Claude Code, a
project's own `OTEL_EXPORTER_OTLP_ENDPOINT` loses, for traces, to Guard Local's traces endpoint, so that project's
traces go to your company's Langfuse; upgrade Claude Code, or set your telemetry in your shell before logging in.

`guard-local status` shows the version, the Warden URL, whether the service is running, SafeAgents, and whether this
laptop is linked. SafeAgents' line reads `safeagents: running on 127.0.0.1:8899 (flag)`, `starting` (installing or
starting up), `not running: <why>` (the service isn't running, or SafeAgents stopped and waits to start again), or
`uv not found: …` with what to do. The `claude settings:` line after it names the routed folder and where it came
from: `claude settings: /home/you/.claude-work (CLAUDE_CONFIG_DIR at login)`, `claude settings: /home/you/.claude
(the default)`, or `claude settings: none routed: this laptop isn't linked`. The `other claude settings:` line right
after it lists any other Claude Code settings folder Guard Local finds, none of which it routes: the
default folder when `~/.claude.json` exists, and each folder directly in your home whose name starts with `.claude`
and holds a `.claude.json` (such as `~/.claude-personal`). It reads `none`, the folders' paths each with `(not
routed)` (`other claude settings: /home/you/.claude-personal (not routed)`), or `unknown (<why>)` when your home
folder can't be listed or `device.json` can't be read. On a laptop that isn't linked, it compares with the default
folder. It only checks that the files exist, opens none, and shows the paths on this laptop only. A folder elsewhere,
or named otherwise (`~/work/claude`), isn't found. The `model calls:` line after that says
what a new Claude Code session would do, from what the routed folder's `settings.json` holds now. It reads `through SafeAgents (http://127.0.0.1:8899)` only while the
file holds Guard Local's value; `not through SafeAgents yet: …` while the service hasn't written it in (a login is
changing the file, say); `sent to SafeAgents (http://127.0.0.1:8899) by Guard Local's ANTHROPIC_BASE_URL, still in
…, though <why>` while a value of Guard Local's is still there when it shouldn't be (while SafeAgents is down, new
sessions' model calls fail until it answers again or Guard Local takes it out); or `not through SafeAgents: <why>`:
the laptop isn't linked, SafeAgents isn't running (with `Claude Code sessions started while it was in the path keep
calling it until they're restarted`), a base URL is set in your shell or in your settings (naming which, and its
origin), or the settings file can't be changed (and why). The `traces:` line after it says where a new session's
traces go, from the same file, never with a key, a value or the Langfuse host: `traces: to your company's Langfuse,
through Guard Local's relay (http://127.0.0.1:8898)`; `traces: Guard Local's trace variables are still in …, though
the service isn't running: new Claude Code sessions' traces go nowhere`; or `traces: not sent: <why>`, the first of:
the laptop isn't linked; model calls don't go through SafeAgents; telemetry of your own set in your shell at login
or in the file (naming the variables); log in again so Guard Local can check your shell; a Personal device; or the
service holds no Langfuse target from Warden, or its relay can't listen on 8898 (its log says which). On
a linked laptop it reads the Device token from the keyring and asks Warden which kind it holds for this
laptop's Device, so a kind an Admin changed on People shows here. The keyring and Warden together get at most 5
seconds, so a locked keyring or a Keychain prompt with no one there (an install over SSH) doesn't hold it up:

- `linked: yes, a Company device` (or `a Personal device`): the kind Warden holds.
- `linked: no (Warden no longer knows this laptop's Device …)`: a later login replaced it, or its person left the
  Team. Run `guard-local login`.
- `linked: yes, a Company device (Warden refuses it until an Admin gives its person a Laptop profile on People)`.
- `linked: yes, a Company device as of its login (Warden's kind couldn't be read: <why>)`: the kind from the
  login, when the config can't be read, there's no token, the keyring or Warden doesn't answer within those 5
  seconds, or Warden answers anything else.
- `linked: no` when the laptop was never linked, or `linked: unknown (<why>)` when `device.json` can't be read; then
  neither the keyring nor Warden is asked.

The token is never printed, and the exit code is the service's: 0 when it's running, 1 when it isn't. To remove Guard
Local (its service, config, state, keyring entry, Claude Code hooks, base URL and trace variables, and binary):

```sh
curl -fsSL https://<your Warden>/api/guard-local/install.sh | sh -s -- --uninstall
```

With nothing installed, it says there's nothing to remove. If the binary is gone but its service, config or state
is still there, it lists what's left: install again, then uninstall.

## Checks

The fast lane (`.github/workflows/fast-lane.yml`) runs on every pull request into `main` or `spec/**`, and on push
to `main`:

| Check | Command |
|---|---|
| Install | `pnpm install --frozen-lockfile` |
| eslint | `pnpm lint` |
| prettier | `pnpm format:check` (`pnpm format` fixes it) |
| `tsc --noEmit`, every package | `pnpm typecheck` |
| vitest, every package | `pnpm test` (the server's tests need a Postgres: they make a throwaway database there and drop it after; the `PGDATABASE` database is left alone. Locally, run them on a throwaway Postgres: see "Running the tests locally") |
| Browser tests (Chromium) | `pnpm e2e` (below) |
| Design lint | `pnpm design-lint` |
| Script tests | each `scripts/test/*.test.sh`, run with `bash` (the setup script's in `DRY_RUN=1` and against a fake `gcloud`: nothing reaches Google) |
| Image build | `docker build --build-arg VITE_CLERK_PUBLISHABLE_KEY=<key> .` |

**Running the tests locally.** Outside CI (`CI` unset), the server's tests and the browser tests refuse port 54329,
the compose Postgres that holds your own data, and stop before they connect, printing these steps. Run them on a
throwaway Postgres on a spare port instead, then stop it (`podman` takes the same arguments):

```sh
docker run -d --rm --name warden-test-postgres -p 127.0.0.1:55432:5432 -e POSTGRES_USER=warden \
  -e POSTGRES_DB=warden -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:pg17
PGHOST=127.0.0.1 PGPORT=55432 pnpm --filter @warden/server test
PGHOST=127.0.0.1 PGPORT=55432 pnpm e2e
docker stop warden-test-postgres
```

The global setups wait for the new container to take connections, so the tests can start straight after
`docker run`. To run against your own compose database on purpose, add `WARDEN_TEST_OWNER_DB=1` (exactly `1`):
`WARDEN_TEST_OWNER_DB=1 pnpm --filter @warden/server test`. CI runs its own Postgres service and sets `CI`, so it's
never refused.

**Browser tests.** `pnpm e2e` runs the Playwright tests in `e2e/` against the real server and a throwaway database.
They need a Postgres (as the server's tests do, and locally the throwaway one above) and Playwright's Chromium,
installed once with
`pnpm --filter @warden/e2e exec playwright install chromium`. No Clerk keys are needed, and none is read: the global
setup builds the dashboard in Vite's `e2e` mode, where a stand-in replaces `@clerk/react`, signs session tokens with a
key pair it makes, and starts the server with that key's public half as `CLERK_JWT_KEY`. It opens four Teams through
the API as their Admins: Acme and Bluebird filled with the demo seed; Cedar with only the Products tests' Products
and its two repos for the Setup tests; and Dahlia with one repo, a write grant and an Open Finding, for story 6's Fix
PR. It then drops the database when the tests end. A production build holds no part of the stand-in (a dashboard test checks).
`pnpm e2e e2e/products.spec.ts` runs only the spec files named, `pnpm e2e --ui` opens Playwright's UI, and a failed
test leaves its trace in `e2e/test-results/`.

The pre-push hook (`.githooks/pre-push`) runs `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and
`pnpm design-lint`.

### Guard Local (Rust)

Guard Local, the service that runs on a laptop, is the Rust crate in `guard-local/`, with its toolchain pinned in
`guard-local/rust-toolchain.toml`. Nothing Rust needs to be on your machine: both commands run under podman.

- `guard-local/scripts/cargo.sh <args>` runs cargo in the pinned Rust image plus `musl-tools` (built from
  `guard-local/scripts/cargo.Containerfile` on first use; the musl target's TLS library needs its C compiler), with
  the crate mounted and the cargo cache in named podman volumes: `cargo.sh test`, `cargo.sh clippy --all-targets -- -D warnings`, `cargo.sh fmt`,
  `cargo.sh run -- --version`. Cargo's build output goes to one podman volume, `guard-local-cargo-target`, shared by
  every checkout, so a worktree keeps no `guard-local/target` of its own. Inside it, each checkout builds in a folder
  of its own, so a checkout never runs another checkout's build (cargo judges the crate fresh by file times alone);
  two builds in one checkout wait on cargo's lock. Each checkout's folder holds a full build (a few G), so a build
  removes the folders of checkouts that are gone (a deleted worktree's), never one another build is using: each build
  records its checkout's path in `~/.local/state/guard-local/cargo-checkouts/`. `cargo.sh clean` is for clearing
  everything, not routine: it empties every checkout's folder, live ones too. Folders built before builds kept a
  record are never removed that way, so run `cargo.sh clean` once to clear them.
  `cargo.sh copy-out <dir> <file>...` copies a built file out of the volume (as cargo names it, under
  `/cargo-target/target/`).
  With under 20G free on the filesystem holding podman's storage, `cargo.sh` refuses with exit 2 before it builds,
  and names the commands that free space (`cargo.sh clean`, `podman image prune`).
- `guard-local/scripts/container-test.sh` builds the musl binary and a test image with systemd, D-Bus and a keyring,
  starts it, and runs the container-only tests there against a real systemd user manager, among them the install
  script's (`guard-local/install.sh`, run against a stub Warden serving an archive of that binary) and `login`'s
  (against a stub of the Device API, with the token in the container's Secret Service). Before it builds, it
  downloads the last published release's Linux `x86_64` archive from GitHub and checks it against the SHA-256 pinned
  in the script, for the upgrade test (that release installed and linked, then this build installed over it); a
  failed download or another hash stops it before any build. Those tests are
  `#[ignore]`d and refuse to run anywhere else, so neither a plain `cargo test` nor `--ignored` reaches your own user
  services.

The fast lane's `guard-local` job runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`,
`cargo test`, `guard-local/tests/outside-container.sh` (the container tests' guards, checked on the runner) and
`container-test.sh`, in parallel with the job above. The pre-push hook leaves Rust to CI.

## Setting up Google Cloud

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
- the Judge's three secrets: `warden-openrouter-api-key` (the OpenRouter key, with its $15 cap set at OpenRouter),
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
  `warden-github-write-app-private-key` ("Granting write access" says how). The script checks them with the rest,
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
   the list is empty on a release or a preview, and only the Team creation limit decides ("Creating a Team"). The ids sign nobody in, but this public
   repo's workflow logs show them, like the client ids:

   ```sh
   gh variable set WARDEN_TEAM_CREATORS --body '<user_id>[,<user_id>...]' --repo <owner>/<repo>
   ```

**Why the database keeps a public IP.** A private IP needs a VPC network, private services access and Direct VPC
egress, and Warden has none of them. Instead the instance has no authorized networks, so no address can reach it
directly, and connector enforcement is on, so only the Cloud SQL Auth Proxy and Google's Cloud SQL connectors can
connect, each authorized by IAM. Cloud Run's built-in Cloud SQL connection is the Auth Proxy. The script prints the
instance's IP configuration at the end.

With connectors required, `gcloud sql connect` stops working. To reach the database yourself, run the
[Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/connect-auth-proxy):
`cloud-sql-proxy --port 5433 <project-id>:europe-west1:<instance>`, then `psql -h 127.0.0.1 -p 5433 -U postgres`.

## The image

`Dockerfile` builds the dashboard (it needs `VITE_CLERK_PUBLISHABLE_KEY` as a build argument and fails without it)
and runs the server as the non-root `node` user on `PORT`. The server reads the same variables at run time.

On Cloud Run (where Cloud Run sets `K_SERVICE`), the server also needs `CLERK_AUTHORIZED_PARTIES`: the dashboard
origins Warden is served from, comma-separated, such as `https://warden-abc123-ew.a.run.app`. A Clerk session token
signs someone in only when it was made for one of them, so a token from another app on the same Clerk instance is
refused. Without it there the server stops at start, naming the variable. Locally it defaults to the dashboard's
`http://localhost:5173`. Cloud Run also decides the client address the sign-in limit counts: the last
`X-Forwarded-For` entry, which holds while Warden is reached at its own run.app URL; a load balancer in front would
need that changed (`docs/threat-model.md`, A5).

Opening Warden never creates a Team (spec #845): anyone who opens it in a Clerk Organization Warden has no Team for,
its Clerk Admin included, gets a 409 `team_not_opened` ("This Team wasn't created on Warden: create your own Team, or
ask for an Invitation"), and nothing is written. Joining a Team that exists is unchanged, and existing Teams are
unchanged. A Team is created only through Team creation (`POST /api/teams`), behind the Team creation limit, which
reads three variables: `WARDEN_TEAM_CREATORS` (Clerk user ids, `user_...`, comma-separated: someone on it may always
create a Team), `WARDEN_TEAM_CREATION_LIMIT` (`discord`, the default, or `open`) and `WARDEN_DISCORD_SERVER_ID` (the
Discord server whose members may create a Team under `discord`; 17 to 20 digits). The server stops at start, naming
the variable, on a limit or a server id in another form. "Creating a Team", above, says who passes and how to set
each. On Cloud Run all three come from repository variables of the same names, which each release and each preview
hands to its revision (#732, #900); one set by hand on the service is gone at the next release, as each sets the
revision's values afresh. To set the Team creators list, `gh variable set WARDEN_TEAM_CREATORS` ("Setting up Google
Cloud", step 4).

## Owner previews

An owner preview is a running copy of any commit, on its own URL, for the owner to try before it reaches `main`. It
runs on the `warden-preview` service and the `warden_preview` database, as the preview accounts only: nothing in it
touches the live service, its traffic or its data. It needs Google Cloud set up first (above).

**Deploy one** by pushing the commit to a branch named `preview/<name>`:

```sh
git push origin <commit>:refs/heads/preview/<name>
```

`<name>` becomes the preview's Cloud Run tag, so it must be **1 to 20 lowercase letters, digits and hyphens,
starting with a letter and not ending in a hyphen** (`foundation`, `sign-in-fix`). Push again to the same branch to
replace the preview.

**What the deploy does** (`.github/workflows/preview.yml`, then `scripts/cloud-run-deploy.sh <image> preview
<name>`):

1. **Check** (`scripts/preview-check.sh`), before anything is built: the name must follow the rule above, and the
   repository variables `GCP_PROJECT_ID`, `GCP_PREVIEW_DEPLOY_SA`, `GCP_WIF_PROVIDER`, `CLOUD_SQL_CONNECTION`,
   `VITE_CLERK_PUBLISHABLE_KEY` and `WARDEN_GITHUB_APP_CLIENT_ID` must be set. Without `GCP_PROJECT_ID` or `GCP_PREVIEW_DEPLOY_SA`, the run deploys
   nothing and stays green, with a notice naming every missing variable. With those two but another missing, it
   fails, naming each. `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` is optional, and not checked: see step 6.
   `WARDEN_GUARD_LOCAL_RELEASE_REPO` and `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` are optional too, but go
   together, both or neither: the repo as `<owner>/<name>` (no `https://github.com/`, no trailing `/` or `.git`) and
   the installation a positive whole number. With all six set, the check also holds these to the deploy's own rules,
   before the build: with one alone, the run fails naming the missing one; with either in another form, it fails
   naming that one. It checks too that `VITE_CLERK_PUBLISHABLE_KEY` holds a Clerk host (`pk_test_` or `pk_live_`,
   then the host in base64, as Clerk's dashboard gives it), without printing the key. `WARDEN_TEAM_CREATORS` is
   optional too: Clerk user ids (`user_` then letters, digits and `_`), comma-separated, spaces around each allowed;
   unset or empty, the preview's Team creators list is empty. Set in another form (an empty entry, a trailing
   comma, an email, an `org_` id), the check fails naming it, without printing the list. The Team creation limit's
   `WARDEN_TEAM_CREATION_LIMIT` and `WARDEN_DISCORD_SERVER_ID` are optional too, and each is checked in the form the
   server reads (`discord` or `open`; 17 to 20 digits): a value in another form fails the run, naming the variable,
   before anything is built. With more than one bad value, it names each. The deploy script checks the same values
   again before it migrates (step 4), as a second line of defence.
2. **Build** the image, with no Google credentials.
3. Sign in to Google Cloud through Workload Identity Federation (no key) as `warden-preview-deploy`, and push the
   image to the `warden-preview` repository, tagged with the commit.
4. **Migrate:** first check that the preview Scan Job `warden-scan-preview` exists; if it doesn't, the run fails
   before anything changes (rerun `scripts/gcp-setup.sh`). Then deploy the `warden-migrate-preview` job with the
   image, as `warden-preview-migrate`, run `node server/src/migrate.ts`, then the CVE snapshot loader
   `node server/src/modules/patch/cve-snapshot.ts`, on `warden_preview` in one execution, and wait for it. A failed
   migration or load stops the deploy before any revision exists.
5. **The Scan Job:** `warden-scan-preview` gets the image and its settings afresh, as a release does for
   `warden-scan`, but as `warden-preview-scan` on `warden_preview` as `warden_preview_app`, with the preview app
   password and the GitHub app's private key, both pinned (never its client secret), and with `WARDEN_JUDGE_KEYS`
   set, the Judge's three keys, pinned. It comes before the revision, so
   the revision's first Scan runs this image. If this fails, the run fails naming the Job and no revision is deployed:
   push again.
6. **Deploy:** a `warden-preview` revision named `warden-preview-pre-<name>-<sha7>-<run>-<attempt>`, as
   `warden-preview-run`, tagged `<name>`, with **no traffic**. Every run sets the revision's env vars and secrets
   afresh, so none carries over from an earlier revision. Its `WARDEN_SCAN_JOB` names
   `projects/<project-id>/locations/europe-west1/jobs/warden-scan-preview`, which "Scan now" and a GitHub link start,
   and it gets the read-only GitHub app's settings as a release does: `GITHUB_APP_CLIENT_ID` from the repository
   variable, and the secrets `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_PRIVATE_KEY`, pinned. It always gets the agent
   hook's `WARDEN_PSEUDONYM_KEY` from the previews' own `warden-preview-pseudonym-key`, and the Laptop profiles'
   `WARDEN_PROFILE_SECRETS_KEY` from the previews' own `warden-preview-profile-secrets-key`, each pinned, never the
   live key; with either secret missing, Cloud Run refuses the revision and the run fails. When the optional
   repository variable `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` is set, it also gets the write app's, which switch Fix PRs
   on: `GITHUB_WRITE_APP_CLIENT_ID` from it, and the secrets `GITHUB_WRITE_APP_CLIENT_SECRET` and
   `GITHUB_WRITE_APP_PRIVATE_KEY`, pinned (previews share the live write app). Unset or empty, it gets none of the
   three and runs with Fix PRs off. The Scan Job (step 5) never gets the write app's. With `WARDEN_JUDGE_KEYS` set,
   the revision also gets the Judge's three keys, pinned, as the Scan Job does, for Ask Warden; unset or empty, none,
   and Ask Warden answers 503. With the optional repository
   variables `WARDEN_GUARD_LOCAL_RELEASE_REPO` (`<owner>/<repo>`) and `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` (the
   read-only app's installation on that repo) set, it also gets `GUARD_LOCAL_RELEASE_REPO` and
   `GUARD_LOCAL_RELEASE_INSTALLATION_ID` from them, which switch Guard Local's install and download routes on (see
   "Releasing Guard Local"; a preview reads the same releases as the live service). Unset or empty, it gets neither,
   and those routes answer 503. The Scan Job never gets them. With the optional repository variable
   `WARDEN_TEAM_CREATORS` set, it also gets `WARDEN_TEAM_CREATORS`, as given, so those people may always create a new
   Team on the preview; unset or empty, it gets none, and the list is empty. It also gets the repository variables
   `WARDEN_TEAM_CREATION_LIMIT` and `WARDEN_DISCORD_SERVER_ID` as given, each only when set, the same two a release
   reads; unset or empty, it gets none, and only the Team creators list may create a Team on the preview ("Creating a
   Team"). No job gets any of the three.
7. **Health gate:** call `/api/health` on the tag's URL for up to about 90 seconds (a cold start) until it answers
   200, or fail the run. When the deploy (step 6) or the health gate fails, `warden-scan-preview` already runs this
   image (step 5), and the run says so: every preview's Scans run it until you push a working preview again.

**One Scan Job for every preview.** All previews share `warden-scan-preview`, which runs the image of the last
preview deployed. Two previews of different code side by side both start Scans on the last-deployed one's image.
That holds for a preview that failed at its deploy or its health gate too: the Job keeps its image, and every
preview's Scans run it, until a working preview is pushed.

**One at a time.** Previews share the database, so steps 3 to 7 run for one preview at a time, and a running one is
never cancelled halfway. Builds run side by side. While one preview deploys, GitHub keeps only the newest waiting
behind it: an older waiting preview is cancelled (the run shows it) and must be pushed again.

**Its URL** is `https://<name>---warden-preview-<project-number>.europe-west1.run.app`, the same for every push to
the branch. The run prints it at the end of the deploy step's log and on the run's summary page: open that one, and
register that one on the GitHub app (below). Cloud Run also gives the revision a second, hashed URL; it serves the
same revision, but its callback isn't registered, so linking GitHub fails there. Sign-in uses Clerk's development
instance.

**Linking GitHub on a preview.** Previews share the live read-only GitHub app. Its sign-in sends GitHub the page's
own origin plus `/setup/github/callback` as `redirect_uri`, and GitHub refuses one that isn't among the app's
callback URLs with `redirect_uri_mismatch`. GitHub's docs don't say where a GitHub App's refusal lands: it may show
on GitHub, or on one of the app's registered callback pages (the live dashboard's or a preview's), which says
"GitHub refused the sign-in (redirect_uri_mismatch)". So, once per preview name, add that preview's callback URL to
the app (GitHub, Settings, Developer settings, GitHub Apps, the app, "Callback URL", "Add
Callback URL"), keeping the live one. The Ready preview's default name is `guard`:

```text
https://guard---warden-preview-<project-number>.europe-west1.run.app/setup/github/callback
```

The app has one Setup URL, the live dashboard's, so GitHub sends you there after an install even when you started on a
preview. Note the installation id in that address (`installation_id=<id>`), then open
`<preview URL>/setup/github?installation_id=<id>` on the preview and sign in there. A repo linked on a preview is
read into `warden_preview` only.

**Secrets are pinned.** The revision and the jobs read their passwords and keys from Secret Manager by version
number, never `latest`. The numbers live in `secret_version` in `scripts/lib/cloud-run.sh`. To move one: add the
new version (`gcloud secrets versions add <secret> --data-file=-`), change its number there in a PR, merge it, then
push a preview. Disable the old version only after no running revision reads it. The two pseudonym keys never move:
a new key gives every developer a new pseudonym. The two profile secrets keys don't move either: a new key leaves
every stored Application key unopenable.

**Logs:** the workflow run on GitHub (Actions, "Preview"); the migration job's and the Scan Job's executions
(`gcloud run jobs executions list --job warden-migrate-preview --region europe-west1`, and the same for
`warden-scan-preview`) and their logs; and the
revision's own logs in Cloud Logging
(`gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="warden-preview"'`).
Warden's request lines hold no address, except on a refused sign-in (`clientAddress`, the address the sign-in limit
counted).

The preview's data stays in `warden_preview`: seed it as "Local setup" shows. Old tags and revisions aren't cleaned
up yet.

## Releasing

Every merge to `main` releases Warden to the live `warden` service. It needs Google Cloud set up first (above), with
the repository variables `GCP_PROJECT_ID`, `GCP_DEPLOY_SA`, `GCP_WIF_PROVIDER`, `CLOUD_SQL_CONNECTION` and
`VITE_CLERK_PUBLISHABLE_KEY`. Without any of the five, a release deploys nothing and the run stays green, with a
notice naming each missing variable (a rollback needs the first four). A release also needs
`WARDEN_GITHUB_APP_CLIENT_ID`: without it, the release fails naming it after the image is pushed to Artifact Registry,
before anything is migrated or deployed. A rollback needs it too, for the Scan Job: without it, the rollback fails
naming it before it changes anything. `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` is optional: set, a release switches Fix
PRs on (step 4); unset or empty, the release runs with Fix PRs off. `WARDEN_GUARD_LOCAL_RELEASE_REPO` and
`WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` are optional too: set, a release serves Guard Local's install script
and binaries (step 4, and "Releasing Guard Local"); unset or empty, those routes answer 503. They go together, both
or neither, the repo as `<owner>/<name>` (no `https://github.com/`, no trailing `/` or `.git`) and the installation a
positive whole number: with one alone, the release fails naming the missing one, and with either in another form,
naming that one. `WARDEN_TEAM_CREATORS` is optional too: Clerk user ids (`user_` then letters, digits and `_`),
comma-separated, spaces around each allowed; set, those people may always create a new Team (step 4); unset or empty,
the list is empty, even when a list was set on the service by hand. In another form (an empty entry, a trailing
comma, an email, an `org_` id), the release fails naming it, without printing the list. `WARDEN_TEAM_CREATION_LIMIT`
and `WARDEN_DISCORD_SERVER_ID` are optional too ("Creating a Team"): set, the revision gets each (step 4); unset or
empty, only the Team creators list may create a Team. A value in another form fails the release, naming the
variable. `VITE_CLERK_PUBLISHABLE_KEY` must hold a Clerk host (`pk_test_` or `pk_live_`, then the host in base64, as
Clerk's dashboard gives it): otherwise the release fails naming it, without printing the key. Each of these fails
after the image is pushed, before anything is migrated or deployed.

**What a release does** (`.github/workflows/release.yml`, then `scripts/cloud-run-deploy.sh <image> release`):

1. **Full lane:** every test in every browser (`full-lane.yml`, called through `workflow_call`). A red full lane
   releases nothing.
2. **Build** the image, then sign in to Google Cloud through Workload Identity Federation (no key) as
   `warden-deploy`, and push it to the `warden` repository as
   `europe-west1-docker.pkg.dev/<project-id>/warden/warden:<commit>`.
3. **Migrate:** first check that the Scan Job `warden-scan` exists; if it doesn't, the release fails before anything
   changes (rerun `scripts/gcp-setup.sh`). Then deploy the `warden-migrate` job with the image, as `warden-migrate`,
   run `node server/src/migrate.ts`, then the CVE snapshot loader `node server/src/modules/patch/cve-snapshot.ts`, on
   `warden` as `warden_migrate` in one execution, and wait for it. A failed migration or load stops the release
   before any revision exists.
4. **Deploy:** a `warden` revision named `warden-rel-<sha7>-<run>-<attempt>`, as `warden-run`, tagged `candidate`, with **no
   traffic**. Every release sets the revision's env vars and secrets afresh; its `CLERK_AUTHORIZED_PARTIES` is each
   URL Cloud Run gives the service, and its `WARDEN_SCAN_JOB` names the Scan Job
   (`projects/<project-id>/locations/europe-west1/jobs/warden-scan`), which "Scan now" starts. Linking a GitHub
   installation starts it too, for the first Scan of the linked repos, and uses one of the Team's hourly Scans; the
   link answers once the Job has started, which can take up to about 20 seconds. It also gets the GitHub app's
   settings: `GITHUB_APP_CLIENT_ID` from the repository variable, and the secrets `GITHUB_APP_CLIENT_SECRET` and
   `GITHUB_APP_PRIVATE_KEY`, pinned, and the agent hook's `WARDEN_PSEUDONYM_KEY` from `warden-pseudonym-key` and the
   Laptop profiles' `WARDEN_PROFILE_SECRETS_KEY` from `warden-profile-secrets-key`, each pinned, always. With the optional repository variable `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` set, it also
   gets the write app's, for Fix PRs: `GITHUB_WRITE_APP_CLIENT_ID` from it, and the secrets
   `GITHUB_WRITE_APP_CLIENT_SECRET` and `GITHUB_WRITE_APP_PRIVATE_KEY`, pinned; without it, none of the three. With
   `WARDEN_JUDGE_KEYS` set, it also gets the Judge's three, for Ask Warden (#1135): `OPENROUTER_API_KEY`,
   `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`, pinned; unset or empty, none, and Ask Warden answers 503. With
   `WARDEN_TEAM_CREATION_LIMIT` or `WARDEN_DISCORD_SERVER_ID` set, it gets each as given; unset or empty, none, and
   the server's default holds (`discord` with no Discord server: the Team creators list alone). No job gets either. A
   preview's revision gets the same, naming `warden-scan-preview` instead (see "Owner previews"). A revision with no Scan Job starts no Scan when an installation is linked.
   With the optional repository variables `WARDEN_GUARD_LOCAL_RELEASE_REPO` and
   `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` set, it also gets `GUARD_LOCAL_RELEASE_REPO` and
   `GUARD_LOCAL_RELEASE_INSTALLATION_ID` from them, for Guard Local's install and download routes; without them,
   neither, and those routes answer 503. No job gets them. With the optional repository variable
   `WARDEN_TEAM_CREATORS` set, it also gets `WARDEN_TEAM_CREATORS`, as given, for who may always create a new Team
   ("Creating a Team"); without it, none, and the list is empty. No job gets it.
5. **Health gate:** call `/api/health` on the tag's URL (`https://candidate---warden-<project-number>.europe-west1.run.app`)
   for up to about 90 seconds until it answers 200. If it never does, the release fails and the revision gets no
   traffic.
6. **The Scan Job:** `warden-scan` gets the same image and its settings afresh (`node server/src/scan-job.ts`, as
   `warden-scan`, one retry, a task timeout of an hour, the app password and the GitHub app's private key, both
   pinned, and the app's client id as `GITHUB_APP_CLIENT_ID`; never its client secret), before any traffic moves, so
   the revision that takes the traffic never starts a Job still on an older image. If this step fails, the release
   fails with no traffic moved: dispatch it again.
7. **Traffic:** 100% of the service's traffic to that revision, by its name. The same call tags the release it took
   the traffic from `previous` (a tag moves no traffic), which is where a rollback goes by default. So only a
   revision that served is ever tagged `previous`: one whose health gate failed never is. When the revision it took
   the traffic from isn't a release (Google's placeholder before the first release, or after a rollback by hand), the same call removes the
   `previous` tag instead, so a rollback never goes to a stale release.
8. **The daily Job:** `warden-daily-expiry` gets the same image and its settings afresh (`node
   server/src/daily-expiry.ts`, as `warden-daily`, one retry, its two passwords pinned), so both Jobs and the service
   run the same code. The Cloud Scheduler job that starts it isn't changed. If this step fails, the run fails after
   the traffic has moved, naming the Job: dispatch the release again, or set the image by hand (below).

**One at a time, and never backwards.** Only the deploy job (steps 2 to 8) holds the `release` lock; full lanes run
side by side. (GitHub applies a called workflow's `concurrency` with the caller's context, so `full-lane.yml` and the
`fast-lane.yml` it calls give each called run a group of its own, the release run's id: one group for every merge
would queue them.) A running deploy is never cancelled. While one runs, GitHub keeps only the newest waiting behind it: an
older waiting one shows as cancelled. Since full lanes finish in any order, the deploy script first compares this
commit with the serving release's (the `<sha7>` in its `warden-rel-` name, looked up in `main`'s history, which the
workflow checks out whole):

- this commit isn't on `main`: the run fails, before anything changes;
- a release of a newer commit is serving: the run skips, exits green, and says so;
- a release of this same commit is serving (a re-run after step 8 failed): only the two Jobs, `warden-scan` and
  `warden-daily-expiry`, are set (steps 6 and 8);
- otherwise (an older release serves, or a revision that isn't a release, or one whose commit isn't in the
  history): it releases. So a good commit still releases when a newer one never does (its full lane failed, or it
  skipped CI).

To release again without a merge (to retry a failed one), run "Release" by hand from `main`
(`gh workflow run release.yml --ref main`), or re-run the failed run: the revision name ends in the run's attempt,
so a re-run makes a new revision.

**Releases and rollbacks.** A rollback has its own lock (`rollback`), so a waiting rollback and a waiting release
never cancel each other, and the two can run at the same time. A rollback reads the serving revision when it starts
(and with `from`, stops if it isn't that one), then again just before it moves the traffic: if a release moved the
traffic meanwhile, it stops with traffic unchanged, and you dispatch it again if it's still wanted. A release that
starts after a rollback moved the traffic releases forward from it, as any merge to `main` does.

Secrets are pinned as for previews: see "Secrets are pinned" in "Owner previews" above. The live service reads
`warden-db-app-password`, `warden-clerk-secret`, `warden-clerk-jwt-key`, `warden-github-app-client-secret`,
`warden-github-app-private-key`, `warden-pseudonym-key` and `warden-profile-secrets-key`, and the write app's `warden-github-write-app-client-secret` and
`warden-github-write-app-private-key` when `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` is set; the migration job
`warden-db-migrate-password`; the daily Job `warden-db-app-password` and `warden-db-admin-password`; the Scan Job
`warden-db-app-password` and `warden-github-app-private-key`, never the client secret nor either of the write
app's. A new version
reaches them with the next release after the PR that moves its number.

**Roll back** with the "Rollback" workflow, by hand from `main`, which runs `scripts/cloud-run-rollback.sh
[revision]`. **During an incident, name both revisions**: the one to go back to, and the one you saw serving. Then
nothing changes if a release lands before the rollback starts:

```sh
gh workflow run rollback.yml --ref main -f revision=<revision to go back to> -f from=<revision serving now>
```

With no `revision`, it goes back to the release tagged `previous` (step 7 above). In order, it:

1. tags the revision `rollback` and waits for `https://rollback---warden-<project-number>.europe-west1.run.app/api/health`
   to answer 200. If it never does, it stops there and traffic stays where it is;
2. reads the serving revision again, and stops with traffic unchanged if a release moved it meanwhile; otherwise
   moves 100% of `warden`'s traffic to it, by name;
3. gives `warden-daily-expiry` that revision's image by its digest (the one Cloud Run resolved when it deployed the
   revision, not the movable `:<commit>` tag), with the Job's whole configuration set afresh by the same function a
   release uses (`update_daily_job` in `scripts/lib/cloud-run.sh`), so with today's pinned secret versions; then
   gives `warden-scan` the same digest, the same way (`update_scan_job`). If either fails, the run fails after the
   traffic has moved, naming the Job;
4. checks that the service's own `/api/health` answers 200, and fails the run otherwise.

It fails before changing anything when no release is tagged `previous` (or that one is already serving, as after a
rollback), when traffic is split and no revision is named, when the named revision isn't a release (`warden-rel-…`;
Google's placeholder `warden-00001-…` answers 200 anywhere but can't run the daily Job), when the revision isn't one
of `warden`'s, or when the serving revision isn't the `from` one. To roll back by hand instead:

```sh
gcloud run revisions list --service warden --region europe-west1
gcloud run services update-traffic warden --to-revisions=<revision>=100 --region europe-west1
gcloud run revisions describe <revision> --region europe-west1 --format='value(status.imageDigest)'
gcloud run jobs update warden-daily-expiry --image=<that digest> --region europe-west1
gcloud run jobs update warden-scan --image=<that digest> --region europe-west1
```

**The schema stays.** Migrations only run forwards, so a rollback keeps the newer schema, and the earlier code runs
against it. The next merge to `main` releases forward again.

**Run the daily Job by hand:** `gcloud run jobs execute warden-daily-expiry --region europe-west1 --wait`. Cloud
Scheduler runs it daily at 04:00 UTC; `gcloud scheduler jobs run warden-daily-expiry --location europe-west1` starts
that trigger now.

**Logs:** the workflow runs on GitHub (Actions, "Release" and "Rollback"); the migration job's and the daily Job's
executions (`gcloud run jobs executions list --job warden-migrate --region europe-west1`, and the same with
`--job warden-daily-expiry` or `--job warden-scan`) and their logs; and the service's own logs in Cloud Logging
(`gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="warden"'`).

## Releasing Guard Local

Guard Local's binaries release apart from the app, through `.github/workflows/guard-local-release.yml`; a
`guard-local-v*` tag never starts `release.yml`. To release:

1. `guard-local/Cargo.toml` already holds the version to release, with its `## <version> (unreleased)` heading in
   `guard-local/CHANGELOG.md` (step 5 of the last release set both): keep that heading listing what changed on the
   laptop. To release another version than that one (a minor rather than a patch), change Cargo.toml (and
   `Cargo.lock`, with `guard-local/scripts/cargo.sh check`) and the heading together. Date the heading, `## <version> (YYYY-MM-DD)`, only once everything the release sends Warden is deployed on the
   live app (a spec's server changes landed and on live): a laptop on a release that sends fields or events the live
   Warden doesn't know yet has them refused or dropped. Merge it.
2. On the commit to tag, run `guard-local/scripts/container-test.sh`: the fresh install and the upgrade from the
   last release, with the real keyring. Then run `guard-local/scripts/tag-version.sh guard-local/Cargo.toml
   guard-local-v<version>`; it's the workflow's first step, refusing a tag whose version isn't Cargo.toml's, or whose
   changelog heading is missing or still says `(unreleased)`, so run it before pushing a tag you can't take back.
   Then tag that commit `guard-local-v<version>` and push the tag. With no tag (a PR, or by hand), `tag-version.sh`
   only needs a heading for Cargo.toml's version, `(unreleased)` or dated.
3. It builds `x86_64` and `aarch64` for Linux (static musl), one job per target, and checks each binary
   (`guard-local/scripts/check-binary.sh`). One macOS job builds both Mac targets on one Intel Mac runner
   (`macos-15-intel`): `x86_64` natively and `aarch64` (Apple silicon) cross-built. It checks each binary, runs the
   macOS smoke on the `x86_64` binary only (`guard-local/scripts/macos-smoke.sh`: `service install`, `status` says
   running, `service uninstall` leaves nothing), and uploads both archives. The Apple silicon binary is built and
   checked with `file`, but not run or smoke-tested in CI. Each
   archive is `guard-local-<target>.tar.gz`, holding only the binary (`guard-local/scripts/archive.sh`). The
   workflow writes `SHA256SUMS` over the archives and `BINARY_SHA256SUMS` over the `guard-local` binary inside each
   (`guard-local/scripts/checksums.sh`, which fails naming a target that's missing or extra), and publishes the
   archives, `SHA256SUMS` and `BINARY_SHA256SUMS` as the tag's GitHub release.
4. Accept the release's hashes: from the repo root, run
   `guard-local/scripts/accept-release-hashes.sh guard-local-v<version>`. It reads the release's `BINARY_SHA256SUMS`
   with `gh` (the repo from `gh`'s default, or `GH_REPO=<owner>/<name>`, and prints which) and adds its four hashes
   to the `"guard-local"` list in `server/src/modules/guard/release-hashes.ts`, keeping the older releases' hashes.
   Land that change through a PR, naming the repo it printed: until it's on the live app, every report from that
   version opens a High hash mismatch (`guard/device-hash-mismatch`). A second run on the same tag changes nothing.
   A run whose hash for a tag and target differs from the one the list already holds is refused, changing nothing,
   naming the tag, the target and both hashes: rebuilt binaries take a new patch version. A list that already holds
   two hashes under one tag and target (a hand edit) is refused before anything is downloaded, naming that label and
   its hashes: fix the list by hand, keeping the hash the release's `BINARY_SHA256SUMS` gives. A pre-release (`-rc`)
   tag's binaries can't be accepted (the script refuses its tag), so every report from one opens a hash mismatch.
5. Start the next version, in one PR: set `guard-local/Cargo.toml` (and `Cargo.lock`, with `cargo.sh check`) to the
   next version, add its `## <next version> (unreleased)` heading at the top of `CHANGELOG.md`, and move the upgrade
   test's last release to the one just published (in `guard-local/scripts/container-test.sh`, `last_release_tag` to
   the new tag and `last_release_sha256` to its Linux `x86_64` archive's line in the release's `SHA256SUMS`). All
   three land together: the upgrade test refuses a last release with Cargo.toml's own version, so a pin moved before
   the version is bumped turns every container run red. The first time the pin is 0.3.0 or later, change the upgrade
   test's last checks in the same PR: it says no hook and no Claude Code settings file only because a 0.2.0 login
   adds no hook, and a 0.3.0 login does.

GitHub may cancel the macOS job when its macOS runners run short ("The job was not acquired by Runner of type
hosted"); then rerun the failed jobs of the same run ("Re-run failed jobs"). When a tag's run still can't publish,
bump to a new patch version and tag that: never re-tag or move a published or pushed tag (#726). A re-run never
replaces a published `BINARY_SHA256SUMS` with different hashes, as they may already be accepted: it fails instead, and
rebuilt binaries need a new patch version.

**What Warden serves.** A published, non-pre-release `guard-local-v<major>.<minor>.<patch>` release is what Warden
serves; a draft, a pre-release and the app's own releases never are. `GET /api/guard-local/install.sh` answers the
install script for the newest one, with Warden's own address and the release's tag written in, so a developer runs
`curl -fsSL <warden>/api/guard-local/install.sh | sh`. `GET /api/guard-local/releases/<tag>/<asset>` answers one of a
release's archives or its `SHA256SUMS` (not `BINARY_SHA256SUMS`, which only step 4 of "Releasing Guard Local"
reads). Both are public (no sign-in), limited to 60 requests a minute per address between them, and read the release
repo through the read-only GitHub app installed on it, as the repository variables `WARDEN_GUARD_LOCAL_RELEASE_REPO`
and `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` name it (step 4 of "Releasing"). Without them, or without the
read-only app's settings, both answer 503.

By hand (`gh workflow run guard-local-release.yml`) and on a PR into `main` or `spec/**` that changes the workflow or
its scripts (`guard-local/scripts/tag-version.sh`, `check-binary.sh`, `macos-smoke.sh`, `archive.sh`, `checksums.sh`,
`release-targets.sh`), it builds and checks everything and uploads the files as the run's artifact, publishing
nothing. One of its jobs runs on macOS, at about ten times a Linux minute's price, so nothing else starts it. The
scripts' tests (`scripts/test/guard-local-*.test.sh`) run in the fast lane.
