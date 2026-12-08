# Releasing Guard Local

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
   adds no hook, and a 0.3.0 login does. The fast lane caches the last release's archive under a key made of those
   two pins, so the cache follows the tag: the first run after the move downloads the new archive once, and later
   runs use the cached copy, checked against the same pin.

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
and `WARDEN_GUARD_LOCAL_RELEASE_INSTALLATION_ID` name it (step 5 of "[Releasing](releasing.md)"). Without them, or without the
read-only app's settings, both answer 503.

By hand (`gh workflow run guard-local-release.yml`) and on a PR into `main` or `spec/**` that changes the workflow or
its scripts (`guard-local/scripts/tag-version.sh`, `check-binary.sh`, `macos-smoke.sh`, `archive.sh`, `checksums.sh`,
`release-targets.sh`), it builds and checks everything and uploads the files as the run's artifact, publishing
nothing. One of its jobs runs on macOS, at about ten times a Linux minute's price, so nothing else starts it. The
scripts' tests (`scripts/test/guard-local-*.test.sh`) run in the fast lane.
