# Local setup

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
   ("[Setting up Google Cloud](google-cloud.md)"). Both are optional: without the pseudonym key the server runs, and only the hook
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
   after pulling new migrations. `load-cves` fills Patch's CVE tables from the snapshot (see "[CVE data](cve-data.md)"), also only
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
snapshot). Then it gives the Team VDA ISA 2027.1 (see "[Vouch](vouch.md)"), as an Admin and a Lead would: it links the demo Repo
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
