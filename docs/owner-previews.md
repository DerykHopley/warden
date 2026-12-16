# Owner previews

An owner preview is a running copy of any commit, on its own URL, for the owner to try before it reaches `main`. It
runs on the `warden-preview` service and the `warden_preview` database, as the preview accounts only: nothing in it
touches the live service, its traffic or its data. It needs Google Cloud set up first ([Setting up Google Cloud](google-cloud.md)).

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
   comma, an email, an `org_` id), the check fails naming it, without printing the list. `WARDEN_OPERATORS` is
   optional too, in the same form and checked the same way; unset or empty, nobody is an Operator on the preview.
   `WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD` is optional too, a dollar amount such as `0.50`, checked as
   `WARDEN_TOTAL_SPENDING_LIMIT_USD` (digits, with a decimal point and digits or none); in another form the check
   fails naming it.
   The Team creation limit's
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
   "[Releasing Guard Local](releasing-guard-local.md)"; a preview reads the same releases as the live service). Unset or empty, it gets neither,
   and those routes answer 503. The Scan Job never gets them. With the optional repository variable
   `WARDEN_TEAM_CREATORS` set, it also gets `WARDEN_TEAM_CREATORS`, as given, so those people may always create a new
   Team on the preview; unset or empty, it gets none, and the list is empty. It also gets the repository variables
   `WARDEN_TEAM_CREATION_LIMIT` and `WARDEN_DISCORD_SERVER_ID` as given, each only when set, the same two a release
   reads; unset or empty, it gets none, and only the Team creators list may create a Team on the preview ("[Creating a
   Team](people.md#creating-a-team)"). With the optional repository variable `WARDEN_OPERATORS` set, it also gets
   `WARDEN_OPERATORS`, as given, so those people read and delete Feedback on the preview ("[Feedback](people.md#feedback)");
   unset or empty, it gets none. No job gets any of the four. With the optional repository variable
   `WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD` set, the preview's own, never the live one's, the revision and
   `warden-scan-preview` both get it as `WARDEN_TOTAL_SPENDING_LIMIT_USD`, each person's Total spending limit on the
   preview (#1710); unset or empty, neither gets it, and the default, $0.50, holds. Set it low to reach the limit
   without spending: `0` refuses every paid call at once, and `0.0001` lets one Ask Warden answer or Judge run through
   and refuses the next ("[Reaching the Total spending limit on a preview](#reaching-the-total-spending-limit-on-a-preview)").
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

The preview's data stays in `warden_preview`: seed it as "[Local setup](local-setup.md)" shows. Old tags and revisions aren't cleaned
up yet.

## Reaching the Total spending limit on a preview

The Total spending limit (#1710) is per person, across every Team, and never reset, so a preview reaches it with a
low value rather than real spending. The preview has its own repository variable, so the live service keeps its own.

1. Set the preview's limit: `gh variable set WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD --body 0 --repo <owner>/<repo>`
   (`0` refuses every paid call; `0.0001` lets one through, then refuses the next).
2. Push the `preview/<name>` branch again, or rerun its workflow: the value reaches a revision only at its deploy.
3. On the preview, ask Ask Warden about a Finding: the answer reads "Thank you for trying Warden. If you found this
   useful let us know." with a Feedback button that opens the Feedback form.
4. End an Agent session (or start a Scan that judges one): Me's Your sessions and the Session section read
   "Not judged: explore limit reached" for it.
5. Afterwards, `gh variable delete WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD --repo <owner>/<repo>` puts the next preview
   back on $0.50. What a person spent on the preview stays in `warden_preview`'s `person_spending`.
