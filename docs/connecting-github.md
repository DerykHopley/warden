# Connecting GitHub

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

## Setting up the read-only app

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
   next release passes them to its new revision ("[Releasing](releasing.md)" below).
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

## Granting write access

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
