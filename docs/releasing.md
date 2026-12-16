# Releasing

Every merge to `main` releases Warden to the live `warden` service. It needs Google Cloud set up first ([Setting up Google Cloud](google-cloud.md)), with
the repository variables `GCP_PROJECT_ID`, `GCP_DEPLOY_SA`, `GCP_WIF_PROVIDER`, `CLOUD_SQL_CONNECTION` and
`VITE_CLERK_PUBLISHABLE_KEY`. Without any of the five, a release deploys nothing and the run stays green, with a
notice naming each missing variable (a rollback needs the first four). A release also needs
`WARDEN_GITHUB_APP_CLIENT_ID`: without it, the release fails naming it after the image is pushed to Artifact Registry,
before anything is migrated or deployed. A rollback needs it too, for the Scan Job: without it, the rollback fails
naming it before it changes anything. `WARDEN_GITHUB_WRITE_APP_CLIENT_ID` is optional: set, a release switches Fix
PRs on (step 5); unset or empty, the release runs with Fix PRs off. `WARDEN_GUARD_LOCAL_RELEASE_REPO` and
`WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` are optional too: set, a release serves Guard Local's install script
and binaries (step 5, and "[Releasing Guard Local](releasing-guard-local.md)"); unset or empty, those routes answer 503. They go together, both
or neither, the repo as `<owner>/<name>` (no `https://github.com/`, no trailing `/` or `.git`) and the installation a
positive whole number: with one alone, the release fails naming the missing one, and with either in another form,
naming that one. `WARDEN_TEAM_CREATORS` is optional too: Clerk user ids (`user_` then letters, digits and `_`),
comma-separated, spaces around each allowed; set, those people may always create a new Team (step 5); unset or empty,
the list is empty, even when a list was set on the service by hand. In another form (an empty entry, a trailing
comma, an email, an `org_` id), the release fails naming it, without printing the list. `WARDEN_OPERATORS` is
optional too, in the same form: set, those people are the Operators, who read and delete Feedback at `/feedback`
(step 5, "[Feedback](people.md#feedback)"); unset or empty, nobody is, and that page and its API answer 404 to
everyone. In another form, the release fails naming it, without printing the list. `WARDEN_TOTAL_SPENDING_LIMIT_USD`
is optional too: each person's Total spending limit in dollars, such as `0.50` (the [glossary](../GLOSSARY.md)'s
Total spending limit); set, the revision and the Scan Job get it (steps 5 and 7); unset or empty, the server's default, $0.50, holds.
Anything but digits with an optional decimal point and digits (a `$`, a sign, a comma) fails the release, naming it.
`WARDEN_TEAM_CREATION_LIMIT`
and `WARDEN_DISCORD_SERVER_ID` are optional too ("[Creating a Team](people.md#creating-a-team)"): set, the revision gets each (step 5); unset or
empty, only the Team creators list may create a Team. A value in another form fails the release, naming the
variable. Each of these fails after the image is pushed, before anything is migrated or deployed.
`VITE_CLERK_PUBLISHABLE_KEY` must hold a Clerk host (`pk_test_` or `pk_live_`, then the host in base64, as Clerk's
dashboard gives it): otherwise the release fails naming it, without printing the key, at its first job, before the
full lane and the image build (`scripts/release-check.sh`, #785); the deploy checks it again.

**What a release does** (`.github/workflows/release.yml`, then `scripts/cloud-run-deploy.sh <image> release`):

1. **Key check:** with the five repository variables set, the publishable key's form (`scripts/release-check.sh`,
   #785). A malformed key fails the run here, before the full lane and the build.
2. **Full lane:** every test in every browser (`full-lane.yml`, called through `workflow_call`). A red full lane
   releases nothing.
3. **Build** the image, then sign in to Google Cloud through Workload Identity Federation (no key) as
   `warden-deploy`, and push it to the `warden` repository as
   `europe-west1-docker.pkg.dev/<project-id>/warden/warden:<commit>`.
4. **Migrate:** first check that the Scan Job `warden-scan` exists; if it doesn't, the release fails before anything
   changes (rerun `scripts/gcp-setup.sh`). Then deploy the `warden-migrate` job with the image, as `warden-migrate`,
   run `node server/src/migrate.ts`, then the CVE snapshot loader `node server/src/modules/patch/cve-snapshot.ts`, on
   `warden` as `warden_migrate` in one execution, and wait for it. A failed migration or load stops the release
   before any revision exists.
5. **Deploy:** a `warden` revision named `warden-rel-<sha7>-<run>-<attempt>`, as `warden-run`, tagged `candidate`, with **no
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
   preview's revision gets the same, naming `warden-scan-preview` instead (see "[Owner previews](owner-previews.md)"). A revision with no Scan Job starts no Scan when an installation is linked.
   With the optional repository variables `WARDEN_GUARD_LOCAL_RELEASE_REPO` and
   `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` set, it also gets `GUARD_LOCAL_RELEASE_REPO` and
   `GUARD_LOCAL_RELEASE_INSTALLATION_ID` from them, for Guard Local's install and download routes; without them,
   neither, and those routes answer 503. No job gets them. With the optional repository variable
   `WARDEN_TEAM_CREATORS` set, it also gets `WARDEN_TEAM_CREATORS`, as given, for who may always create a new Team
   ("[Creating a Team](people.md#creating-a-team)"); without it, none, and the list is empty. No job gets it.
   With the optional repository variable `WARDEN_OPERATORS` set, it also gets `WARDEN_OPERATORS`, as given, for who
   reads and deletes Feedback ("[Feedback](people.md#feedback)"); without it, none, and nobody is an Operator. No job
   gets it. With the optional repository variable `WARDEN_TOTAL_SPENDING_LIMIT_USD` set, it also gets it, as given,
   for each person's Total spending limit; without it, none, and the default, $0.50, holds. The Scan Job gets it too
   (step 7).
6. **Health gate:** call `/api/health` on the tag's URL (`https://candidate---warden-<project-number>.europe-west1.run.app`)
   for up to about 90 seconds until it answers 200. If it never does, the release fails and the revision gets no
   traffic.
7. **The Scan Job:** `warden-scan` gets the same image and its settings afresh (`node server/src/scan-job.ts`, as
   `warden-scan`, one retry, a task timeout of an hour, the app password and the GitHub app's private key, both
   pinned, and the app's client id as `GITHUB_APP_CLIENT_ID`; never its client secret), before any traffic moves, so
   the revision that takes the traffic never starts a Job still on an older image. If this step fails, the release
   fails with no traffic moved: dispatch it again.
8. **Traffic:** 100% of the service's traffic to that revision, by its name. The same call tags the release it took
   the traffic from `previous` (a tag moves no traffic), which is where a rollback goes by default. So only a
   revision that served is ever tagged `previous`: one whose health gate failed never is. When the revision it took
   the traffic from isn't a release (Google's placeholder before the first release, or after a rollback by hand), the same call removes the
   `previous` tag instead, so a rollback never goes to a stale release.
9. **The daily Job:** `warden-daily-expiry` gets the same image and its settings afresh (`node
   server/src/daily-expiry.ts`, as `warden-daily`, one retry, its two passwords pinned), so both Jobs and the service
   run the same code. The Cloud Scheduler job that starts it isn't changed. If this step fails, the run fails after
   the traffic has moved, naming the Job: dispatch the release again, or set the image by hand (below).

**One at a time, and never backwards.** Only the deploy job (steps 3 to 9) holds the `release` lock; full lanes run
side by side. (GitHub applies a called workflow's `concurrency` with the caller's context, so `full-lane.yml` and the
`fast-lane.yml` it calls give each called run a group of its own, the release run's id: one group for every merge
would queue them.) A running deploy is never cancelled. While one runs, GitHub keeps only the newest waiting behind it: an
older waiting one shows as cancelled. Since full lanes finish in any order, the deploy script first compares this
commit with the serving release's (the `<sha7>` in its `warden-rel-` name, looked up in `main`'s history, which the
workflow checks out whole):

- this commit isn't on `main`: the run fails, before anything changes;
- a release of a newer commit is serving: the run skips, exits green, and says so;
- a release of this same commit is serving (a re-run after step 9 failed): only the two Jobs, `warden-scan` and
  `warden-daily-expiry`, are set (steps 7 and 9);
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

Secrets are pinned as for previews: see "Secrets are pinned" in "[Owner previews](owner-previews.md)". The live service reads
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

With no `revision`, it goes back to the release tagged `previous` (step 8 above). In order, it:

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
