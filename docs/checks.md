# Checks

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

## Guard Local (Rust)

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
