# Guard Local: Rust size, packaging, settings timing, SafeAgents and Langfuse, measured

Researched 2026-12-01 for spec #562 (slice 1, #650). Every experiment ran in a throwaway podman container with its own `HOME`; nothing was installed on the owner's laptop, Claude Code was never signed in, and no request reached a pay-per-token API. **Measured** = run here, with the command and its output. **Checked** = read on the linked doc page, for the version in use. **Unverified** = neither; the slice that will check it is named.

Link keys: [CC-env] = [Claude Code env vars](https://code.claude.com/docs/en/env-vars), [CC-hooks] = [Hooks](https://code.claude.com/docs/en/hooks), [CC-set] = [Settings](https://code.claude.com/docs/en/settings), [CC-man] = [Managed settings](https://code.claude.com/docs/en/managed-settings), [CC-auth] = [Authentication](https://code.claude.com/docs/en/authentication), [CC-dir] = [The .claude directory](https://code.claude.com/docs/en/claude-directory), [GH-run] = [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [GH-price] = [Actions runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing), [GH-wf] = [Workflow syntax, `on.push`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onpushpull_requestpull_request_targetpathspaths-ignore), [SA] = [huggingface/safeagents at `be292e1`](https://github.com/huggingface/safeagents/tree/be292e11965d866756029c875be31fcceef04be4), [LF-otel] = [Langfuse OpenTelemetry](https://langfuse.com/docs/opentelemetry/get-started), [LF-scores] = [Langfuse scores via API](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk), [LF-api] = [Langfuse public API (OpenAPI)](https://cloud.langfuse.com/generated/api/openapi.yml).

## Images and how to rerun

| Image | From | Used for |
|---|---|---|
| `guard-local-research-650:rust` | `docker.io/library/rust:1.100.1-trixie` + `musl-tools dbus dbus-daemon gnome-keyring libsecret-tools ca-certificates time`, `rustup target add x86_64-unknown-linux-musl`, `rustup component add clippy rustfmt` | Rust size, speed, keyring, checksums |
| `guard-local-research-650:claude-code` | `docker.io/library/node:24-slim` + `python3 jq procps`, `npm install -g @anthropic-ai/claude-code@2.1.333`, `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` | settings timing, where the org is kept |
| `guard-local-research-650:safeagents` | `ghcr.io/astral-sh/uv:0.9.5-python3.13-bookworm-slim` + `git ca-certificates curl` | SafeAgents install, hashes, plugin |

- The experiment code isn't committed. The parts that matter are quoted below, with the command that runs them; each runs from a folder holding the probe (`./probe`, `./cc`, `./sa`):
  - Rust: `podman run --rm -v ./probe:/work:Z guard-local-research-650:rust sh /work/measure.sh` (sizes, times), then `… dbus-run-session -- sh /work/keyring.sh` (keyring).
  - Claude Code: `podman run --rm --network none --user root -e HOME=/root -v ./cc/timing.py:/probe/timing.py:ro,Z guard-local-research-650:claude-code python3 -I /probe/timing.py`.
  - SafeAgents: `podman run --rm -v ./sa:/work:Z -v ./sa/out:/out:Z guard-local-research-650:safeagents sh /work/install.sh`, then the same with `--network none` and `sh /work/plugin-run.sh`.
- Host: AMD Ryzen 7 7800X3D, 8 cores / 16 threads, podman 6.2.0.

## 1. Rust: size and speed

### The probe crate

A `probe` binary with the dependencies the spec names for `guard-local` (a CLI, an HTTPS client, the keyring, a Tokio runtime). **Measured**: `cargo fetch` resolves 259 crates in 7.06 s.

```toml
[dependencies]
clap = { version = "4.6", features = ["derive"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1.54", features = ["rt-multi-thread", "macros", "net", "time", "signal", "process", "fs"] }
reqwest = { version = "0.13", default-features = false, features = ["rustls", "json", "http2"] }
keyring-core = "1.1"

[target.'cfg(target_os = "linux")'.dependencies]
zbus-secret-service-keyring-store = { version = "1.0", features = ["rt-tokio-crypto-rust"] }

[target.'cfg(target_os = "macos")'.dependencies]
apple-native-keyring-store = { version = "1.0", features = ["keychain"] }

[profile.release]
strip = true

[profile.small]          # the ticket's "lto + opt-level z"
inherits = "release"
lto = true
opt-level = "z"

[profile.smallest]       # small, plus the two usual extras
inherits = "small"
codegen-units = 1
panic = "abort"
```

Resolved versions (from `Cargo.lock`): clap 4.6.10, tokio 1.54.1, reqwest 0.13.5, rustls 0.23.46 on aws-lc-rs 1.19.0 / aws-lc-sys 0.47.0, keyring-core 1.1.0, zbus 5.19.0, zbus-secret-service-keyring-store 1.0.1, secret-service 5.2.0, serde_json 1.0.154. Toolchain rustc and cargo 1.100.1.

### Size of the stripped binary

**Measured** with `cargo build --profile <p> --target <t>`, then `stat -c %s` on the binary:

| Target | `release` (strip) | `small` (+ lto, opt-level z) | `smallest` (+ codegen-units 1, panic abort) | Linking (`file`) |
|---|---|---|---|---|
| `x86_64-unknown-linux-gnu` | 10.68 MiB (11197056 B) | 5.46 MiB (5728328 B) | 4.28 MiB (4484824 B) | dynamic: libgcc_s, libm, libc |
| `x86_64-unknown-linux-musl` | 10.49 MiB (11002152 B) | 5.60 MiB (5876480 B) | 4.42 MiB (4631296 B) | static-pie linked |

- `lto` + `opt-level = "z"` halves the binary; the two extras take it to about 40% of plain `release`. **Measured.**
- The musl binary is fully static, so one Linux asset runs on any distribution's glibc or none. **Measured** (`file`).

### Build and check times

**Measured** on the host CPU above, in the container, with `/usr/bin/time`:

| Step | Cold (no `target/`) | Cached (`target/` kept, crate source changed) |
|---|---|---|
| `cargo build --release`, gnu | 25.66 s | 0.64 s |
| `cargo build --release`, musl | 25.16 s | 1.14 s |
| `cargo build --profile small` | 34.9 s gnu, 34.8 s musl | — |
| `cargo build --profile smallest` | 30.2 s gnu, 29.0 s musl | — |

The two profile rows aren't comparable: `smallest` (one codegen unit) should be the slower, so the runs most likely started from different cache states. The cache state of each run wasn't recorded. Slice 2 measures the release job's time on CI from an empty `target/`.
| `cargo fmt --check` | 0.04 s | — |
| `cargo clippy --all-targets -- -D warnings` | 12.26 s | 0.25 s |
| `cargo test` (after clippy) | 14.40 s (1 test) | 0.34 s |

What a cache would keep: `target/` 1.3 GB, the cargo registry 362 MB. **Measured** (`du -sh`).

**What a Rust job adds to the fast lane: Unverified estimate.** A GitHub `ubuntu-latest` runner on a private repo has 2 CPUs [GH-run] (Checked), against 16 threads here. Scaling the cold clippy + test (27 s) by about 6–8×, plus toolchain and musl target install:
- without a cache: about 4–5 minutes per run;
- with `Swatinem/rust-cache` (restores `~/.cargo` and the dependency part of `target/`): about 1–2 minutes, most of it the cache restore.

Slice 2 measures it on the first runs. The fast lane is one job with `timeout-minutes: 10`, and recent runs take 5.5–10 minutes (e.g. run 46636632280, 8m46s) (Measured, `gh run list`), so Rust belongs in its own parallel job, not in that one.

### The keyring on musl

**Measured**: the Secret Service backend stores and reads on both targets, in the container, under `dbus-run-session` with `gnome-keyring-daemon --unlock --components=secrets` (the unlock reads a password on stdin, and it must be non-empty: `echo -n x | gnome-keyring-daemon --unlock …`; an empty one fails, as the verifier found):

```
-- x86_64-unknown-linux-musl (static-pie linked)
stored guard-local-x86_64-unknown-linux-musl/probe
read guard-local-x86_64-unknown-linux-musl/probe: 16 chars, matches=true
libsecret sees it: yes
label = keyring:probe@guard-local-x86_64-unknown-linux-musl
attribute.service = guard-local-x86_64-unknown-linux-musl
attribute.username = probe
```

The gnu binary gives the same. `secret-tool lookup service <service> username <user>` finds the entry, so the owner can check or delete it with the tool they already use.

**Finding for slices 2 and 5 (Measured):** calling the store from inside `#[tokio::main]` panics:

```
thread 'main' panicked at …/tokio-1.54.1/src/runtime/scheduler/multi_thread/mod.rs:89:9:
Cannot start a runtime from within a runtime. …
```

The zbus store with `rt-tokio-crypto-rust` runs its own runtime, and `keyring-core` is blocking. Moving the calls onto a blocking thread fixes it on both targets:

```rust
tokio::task::spawn_blocking(move || -> Result<(), String> {
    use_native_store().map_err(|e| e.to_string())?; // keyring_core::set_default_store(zbus_secret_service_keyring_store::Store::new()?)
    Entry::new(&service, &user).and_then(|e| e.set_password(&secret)).map_err(|e| e.to_string())?;
    Ok(())
}).await??;
```

HTTPS from the static binary works without system certificates or OpenSSL: both binaries fetched `https://crates.io/api/v1/crates/keyring-core` ("fetched keyring-core 1.1.0"). **Measured.**

The macOS Keychain store (`apple-native-keyring-store`) wasn't run: **Unverified**, checked in slice 21.

## 2. Packaging and release

### Targets and how each is built

| Target | Runner | Asset |
|---|---|---|
| `x86_64-unknown-linux-musl` | `ubuntu-latest` (x64, 2 CPU) | `guard-local-x86_64-unknown-linux-musl.tar.gz` |
| `aarch64-unknown-linux-musl` | `ubuntu-24.04-arm` (arm64, 2 CPU) | `guard-local-aarch64-unknown-linux-musl.tar.gz` |
| `aarch64-apple-darwin` | `macos-latest` (arm64 M1, 3 CPU) | `guard-local-aarch64-apple-darwin.tar.gz` |
| `x86_64-apple-darwin` | `macos-latest`, cross target, or `macos-15-intel` | `guard-local-x86_64-apple-darwin.tar.gz` |

- The runner labels and sizes are **Checked** [GH-run]: `macos-latest` is macOS 26 on arm64; `ubuntu-24.04-arm` is available to private repos.
- Only the x86_64 musl build is **Measured**. The aarch64 musl build and both macOS builds are **Unverified**, checked in slice 2 (Linux) and slice 21 (macOS).
- **Cost, Checked** [GH-price]: Linux x64 $0.006/min, Linux arm64 $0.005/min, macOS $0.062/min, rounded up per job. A macOS minute costs about 10 Linux minutes, so macOS builds belong only in the tag-triggered release, never in the fast lane.
- Each archive holds one file, `guard-local`. Names use the Rust target triple, so an install script picks one from `uname -s`/`uname -m` with a small table.

### The checksum file

- **Name and format:** `SHA256SUMS`, one line per asset, as `sha256sum` writes it: `<64 hex>␠␠<asset name>`. **Measured**:
  ```
  $ sha256sum guard-local-x86_64-unknown-linux-musl.tar.gz > SHA256SUMS
  ```
- **Linux check, Measured** in the Rust image, with a release folder copied to a download folder, then one byte appended:
  ```
  $ sha256sum -c --ignore-missing SHA256SUMS
  guard-local-x86_64-unknown-linux-musl.tar.gz: OK            exit 0
  (tampered)
  guard-local-x86_64-unknown-linux-musl.tar.gz: FAILED
  sha256sum: WARNING: 1 computed checksum did NOT match         exit 1
  ```
- **The same command on both OSes.** `--ignore-missing` is GNU-only, so the install script picks the asset's own line and checks it on stdin. **Measured** with GNU `sha256sum` and with Perl `shasum` 6.04 (the tool macOS ships), against a `SHA256SUMS` that also lists another asset:

  | OS | Command | Intact | Tampered |
  |---|---|---|---|
  | Linux | `awk -v a="$ASSET" '$2==a' SHA256SUMS \| sha256sum -c -` | `OK`, exit 0 | `FAILED`, exit 1 |
  | macOS | `awk -v a="$ASSET" '$2==a' SHA256SUMS \| shasum -a 256 -c -` | `OK`, exit 0 | `FAILED`, exit 1 |

  The measured run used `grep "  $ASSET\$"`, which reads the asset's dots as "any character"; `awk`'s exact match on the name column is what the script should use. `shasum` was run in Debian, not on a Mac: on macOS itself it's **Unverified**, checked in slice 21.
- **Private repo, Unverified:** Warden's repo is private, and a release asset of a private repo isn't downloadable with a plain `curl` (it needs a token). The install script, or where the assets are published, is a choice for slice 2, and is flagged for the owner below.

### Does `release.yml` fire on a `guard-local-v*` tag?

No. **Checked**, read from the file and against [GH-wf]:

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
```

GitHub's docs: "If you define only tags/tags-ignore or only branches/branches-ignore, the workflow won't run for events affecting the undefined Git ref." So a `guard-local-v*` tag doesn't start the app's release (and doesn't deploy the app), and slice 2 needs its own workflow with `on: push: tags: ['guard-local-v*']`.

## 3. Managed settings timing

**Measured** with Claude Code 2.1.333 in the claude-code image, `--network none`, never signed in, `ANTHROPIC_API_KEY=dummy-not-a-real-key`, against three local stub upstreams on 127.0.0.1:9001–9003 that answer each turn with a `Bash` `tool_use`. One session ran in `claude -p --input-format stream-json --output-format stream-json --verbose --allowedTools "Bash(echo:*)"`, fed one user turn at a time; the settings files were edited between turns, and the stub port each turn reached and the hook's marker file showed what applied.

| Setting | Managed (`/etc/claude-code/managed-settings.json`) | User (`~/.claude/settings.json`) |
|---|---|---|
| A `PreToolUse` command hook | **Running session**, from the next turn (Measured) | **Running session**, from the next turn (Measured) |
| `env.ANTHROPIC_BASE_URL` | **Running session**, from the next turn, and it overrides the user value (Measured: 9001 → 9003 with the user file at 9002) | **Running session**, from the next turn (Measured: 9001 → 9002) |
| `forceLoginOrgUUID` | **Next session**: the running session carried on; the next one refused to start (Measured) | **Never enforced** (Measured: no effect, exit 0; Checked [CC-auth]: only managed sources enforce it) |

- **After a review step:** only server-managed settings (from the Claude admin console) have one. A server-managed change to hooks or `env` waits for the user to approve a dialog, and they're polled hourly; MDM profiles are read every 30 minutes. **Checked** [CC-man]; not measured (needs a signed-in org, slice 17, and MDM is #645).
- The docs agree: settings files are watched and reloaded, "Read at startup and reloaded when a file changes" for file-based managed settings [CC-man]; "Direct edits to hooks in settings files are normally picked up automatically by the file watcher" [CC-hooks]; "a managed settings entry overrides the same variable in user or project settings" [CC-env]. All **Checked**.
- **Caveats, from the docs (Checked [CC-env]):** "a feature that reads its variables once at startup … keeps its startup values until you relaunch", and "Removing a variable from the file doesn't unset it in a running session." So taking `ANTHROPIC_BASE_URL` back out (turning the flag off) only takes effect in the next session. **Unverified** by experiment.
- **The refusal under `forceLoginOrgUUID`, Measured** (the next session, exit 1):
  ```
  This machine's managed settings require a first-party login: they pin Anthropic sign-ins to your
  organization (forceLoginOrgUUID), and this session is configured with an API key from
  ANTHROPIC_API_KEY, which cannot be checked against that policy (requests go through
  127.0.0.1:9001, per ANTHROPIC_BASE_URL). To continue: unset ANTHROPIC_API_KEY … then run: claude auth login
  ```
  So under block mode an API-key session is refused outright. Whether a claude.ai login is accepted with `ANTHROPIC_BASE_URL` pointing at SafeAgents isn't measured (the refusal names the base URL, so it may matter): **Unverified**, slice 17. Neither is a signed-in claude.ai session in another org: **Unverified**, slice 17.
- Measured in print mode with streamed input, not the interactive TUI: the TUI uses the same settings watcher per [CC-set] (Checked), but its timing is **Unverified**, slice 14.

## 4. SafeAgents

### Install from a pin

**Measured** in the safeagents image (uv 0.9.5, Python 3.13.9), pinned at `be292e11965d866756029c875be31fcceef04be4` (main on 2026-12-01, "fix(scan): register file plugins in sys.modules under a unique name (#45)"):

```
uv tool install "git+https://github.com/huggingface/safeagents@be292e11965d866756029c875be31fcceef04be4"
```

- About 5–6 s with a fresh cache. `uv tool list`: `safeagents v0.0.1` (there's no `--version` flag). The installed `safeagents-0.0.1.dist-info/direct_url.json` records `"commit_id": "be292e11965d866756029c875be31fcceef04be4"`.
- **Two clean installs (fresh tool folder and cache each) are identical:** `uv pip freeze` gives the same 26 packages, e.g. atif-scan 0.8.24, httpx 0.29.0, httpx2 2.17.0, huggingface-hub 2.5.0, rich 15.0.0, starlette 1.10.0, uvicorn 0.55.0. **Measured.**
- **But it isn't pinned below SafeAgents.** `uv tool install` ignores the repo's `uv.lock`: of its 27 locked packages, 11 matched what was installed and 16 differed (atif-scan locked 0.8.15, installed 0.8.24; httpx 0.28.1 vs 0.29.0; huggingface-hub 2.3.0 vs 2.5.0). **Measured.** Two of the 16 (colorama, httpx2-jsfetch) are platform-only and absent on Linux, so the version drift among installed packages is 14 of 25. The two installs matched only because they ran minutes apart.
- **Pinning the lock, Measured:** export it and pass it as constraints:
  ```
  uv export --project <clone at the pin> --frozen --no-dev --no-hashes --no-emit-project --no-header --no-annotate > constraints.txt
  uv tool install --constraints constraints.txt "git+https://github.com/huggingface/safeagents@be292e1…"
  ```
  This matched 25 of 27; the other 2 (colorama, httpx2-jsfetch) are platform-only and not installed on Linux.

### What to hash

**Measured:** across the two installs, 1607 files in `site-packages` were hashed (`sha256sum`, `__pycache__` left out). Only 10 differ, all `*.dist-info/RECORD`: each lists the `../../../bin/safeagents` entry script, whose shebang holds the install path, and the two installs had different paths.

- Hash the code, not the install. The measured hash (`site-packages/safeagents/**/*.py` concatenated in path order, `eb1d2702…64274` in both installs) depends on the locale's sort order and has no file boundaries, so don't reuse it. Instead hash a manifest: one `<path relative to site-packages>  <sha256>` line per file, sorted with `LC_ALL=C`, then hash the manifest. **Unverified** as a recipe; slice 10 builds and tests it.
- Cover what makes the verdict, not only SafeAgents: the manifest includes every file of the `safeagents` and `atif_scan` packages (their detectors run the checks), data files included, not just `*.py`. The freeze list records versions only, so an edited detector at the same version shows only in the file hashes.
- Add the dependency set: the `uv pip freeze` output (or the constraints file) hashed as text.
- Add Warden's plugin file (slice 16) on its own.
- Leave out `RECORD` files and `bin/safeagents`, or install at the same path everywhere.

### A plugin, on a port other than 8787

**Measured**, `--network none`, with a stub upstream on 127.0.0.1:9001 that logs each request and answers with a `Bash` `tool_use`. Start command and the first log line:

```
$ safeagents http://127.0.0.1:9001 8899 --plugin /work/noop.py:checks --journal /out/journal.jsonl
[safeagents] listening on http://127.0.0.1:8899 -> http://127.0.0.1:9001 (block, atif-scan + /work/noop.py:checks, journal /out/journal.jsonl)
```

The no-op plugin (`noop.py`) registers one atif-scan detector that logs each command it sees and flags nothing:

```python
from atif_scan import CheckSpec, Severity
from atif_scan.data.model import Channel
from atif_scan.detectors.text import SurfaceDetector

def _seen(surface):
    # Shortened: the noop.py that ran also had `import sys` and read the channel and text from `surface`;
    # its exact lines weren't kept, and the log's `?` shows the channel lookup it used didn't match.
    print(f"[guard-local-noop] plugin saw {channel}: {text[:80]!r}", file=sys.stderr, flush=True)
    return None

def checks():
    spec = CheckSpec("guard_local.noop", Severity.LOW, title="Guard Local no-op (#650)")
    return [SurfaceDetector(spec, frozenset({Channel.COMMAND, Channel.ARGUMENTS}), _seen)]
```

A plain and a streamed Messages request (`curl` to `127.0.0.1:8899/v1/messages`) each came back HTTP 200 with the stub's `tool_use` intact. SafeAgents' log:

```
[guard-local-noop] plugin saw ?: 'echo probe-650'
11:56:44         PASS   Bash          echo probe-650
```

once for each request. The stub's log shows the request forwarded unchanged:

```
POST /v1/messages x-api-key=dumm... anthropic-version=2023-06-01 stream=False tools=['Bash'] messages=[{"role": "user", "content": "Say hello with echo probe-650"}]
POST /v1/messages … stream=True …
```

- The journal stayed empty: it records flagged calls only. **Measured.** A `PASS` verdict shows only in the log on stderr, so a sink is needed to send every verdict to Langfuse (slice 16/18).
- The default port is 8787 [SA `constants.py` line 23] (**Checked**), the owner's running proxy; the port is the second positional argument.

### Does SafeAgents call a model of its own?

Only when it's told to. **Checked** in [SA] `src/safeagents/cli.py` lines 117–159 and `src/safeagents/constants.py`; nothing paid was run.

- A judge is created only `if args.judge_url`. Without `--judge-url`, findings below `--block-severity` (default `high`) are logged, not judged, and nothing calls a model (`guard.py` docstring).
- With it: an OpenAI-compatible `/chat/completions` endpoint; `--judge-model` defaults to `"judge"` (`constants.py` line 89); the key comes from `SAFEAGENTS_JUDGE_API_KEY`; `max_tokens` 256; the task is cut to 6000 characters and the arguments to 4000.
- **Cost per judged call, Unverified:** at most about 3,000 tokens in and 256 out, only for a "milder" finding; for a small model at about $0.10–0.50 per million input tokens that's well under $0.01 per judged call. It depends entirely on the model the company picks, so Warden shouldn't set `--judge-url` by default.

## 5. Langfuse: verdicts as scores, or as span attributes

**Measured** on 2026-12-01 against Langfuse Cloud EU (`https://cloud.langfuse.com`, Warden's default in `.env.example`), with the owner's Application key (`langfuse-cloud-app-public-key`, `langfuse-cloud-app-secret-key`): the key went from `secret-tool lookup` straight into a Basic auth header, and every response was scrubbed of key-shaped text before printing. Every name starts `warden-research-562`. Trace id `f7aadcbe6f375fd265c6d1f957e01146`, score id `warden-research-562-score-5737991785c5`.

| Step | Request | Result |
|---|---|---|
| OTLP trace, verdict as a span attribute | `POST /api/public/otel/v1/traces`, JSON, header `x-langfuse-ingestion-version: 4`; one span `warden-research-562-tool-call` with `langfuse.trace.name=warden-research-562-otlp`, `langfuse.trace.tags=["warden-research-562"]`, `safeagents.verdict=PASS`, `langfuse.observation.metadata.safeagents_verdict=PASS`, `langfuse.observation.metadata.tool=Bash` | **HTTP 200**, `{"name":"otel-ingestion-job", …, "authCheck":{"validKey":true,"scope":{…,"accessLevel":"project"…` |
| Score on that trace | `POST /api/public/scores`, body `[{"id": "warden-research-562-score-…", "traceId": "f7aa…", "name": "warden-research-562-safeagents-verdict", "value": "PASS", "dataType": "CATEGORICAL", "comment": …}]` | **HTTP 202**, `{"message":"Accepted"}` |
| Read the score back | `GET /api/public/v3/scores?id=<score id>&fields=subject` | **HTTP 403**, `Access denied. The "scores:read" permission is required to access this resource.` |
| Read the trace back | `GET /api/public/v2/observations?fields=core,basic&traceId=<id>&fromStartTime=…&toStartTime=…` | **HTTP 403**, `Access denied. The "traces:read" permission is required to access this resource.` |
| Read the trace, old endpoint | `GET /api/public/traces/{id}` | **HTTP 403**, `"_deprecation": "Removed on 2026-11-16. Use GET /api/public/v2/observations …"` |

- **Both write paths work with the Application key.** Langfuse accepted the score (202) and the OTLP trace (200, key valid, project scope). **Measured.**
- **The read-back is refused, and that's the answer:** the Application key holds write permissions only (no `scores:read`, no `traces:read`). No other key was tried; Warden's own Judge key (`langfuse-cloud-public-key`) was never read. That the data landed is therefore **Unverified** here; the owner can see it in Langfuse by searching for trace `f7aadcbe6f375fd265c6d1f957e01146` or tag `warden-research-562`.
- **Removed endpoints, Measured:** Langfuse Cloud removed `GET /api/public/traces`, `GET /api/public/traces/{id}` and `GET /api/public/scores` (v1) on 2026-11-16; reads go through `GET /api/public/v2/observations` and `GET /api/public/v3/scores`. Warden's code uses neither (`git grep` finds only the OTLP path, in `server/src/langfuse.ts`).
- **Which path, Checked** [LF-otel]: the OTLP endpoint is "the only real-time write path. Other public API endpoints can delay data by about 10 minutes." Unmapped span attributes (like `safeagents.verdict`) land under the observation's `metadata.attributes`; `langfuse.observation.metadata.*` lands as top-level metadata. Scores are what Langfuse filters, charts and compares across traces [LF-scores] (Checked).
- Warden's server already sends OTLP to Langfuse with `x-langfuse-ingestion-version: 4` (`server/src/langfuse.ts`), so the same exporter shape fits slice 18.
- An earlier run of the same probe was killed before printing (its output was buffered), so whether it wrote is unknown; it could only have written another `warden-research-562` trace and score with random ids.

## Where Claude Code keeps the signed-in org (for slice 10)

- **File and field: `~/.claude.json`, `oauthAccount.organizationUuid`.** Checked [CC-dir]: `~/.claude.json` "Holds account details…". **Measured** in the 2.1.333 binary, the function that finds the org reads, in order:
  ```js
  let e=s.CLAUDE_CODE_ORGANIZATION_UUID;if(e)return e;
  let r=_e().oauthAccount?.organizationUuid;if(r)return r;
  let _=fo()?.accessToken; … (await Eve(_))?.organization?.uuid
  ```
  The environment variable, then `~/.claude.json`, and only then a network call with the access token.
- **Readable without a token or the network:** yes, for the first two. `~/.claude.json` is a plain JSON file in the user's home; the token lives apart, in `~/.claude/.credentials.json` (mode 0600) on Linux or the Keychain on macOS [CC-auth] (Checked).
- `oauthAccount` holds `accountUuid`, `organizationUuid`, `emailAddress`, `organizationRole`, `billingType` and others. **Measured** from the binary's strings.
- **Another way to read it:** `claude auth status --json`. **Measured**, never signed in and offline: `{"loggedIn": false, "authMethod": "none", …}`, exit 1. For a claude.ai login, the source adds `email`, `orgId` (= `organizationUuid`), `orgName`, `subscriptionType`. **Measured** from the binary.
- A never-signed-in `~/.claude.json` has no `oauthAccount` key (keys: `firstStartTime`, `firstStartVersion`, `machineID`, `migrationVersion`, `userID` and a few flags). **Measured.**
- **Unverified:** the values in a real signed-in file, and whether `claude auth status --json` needs the network when signed in. Checked in slice 10, on the owner's laptop.

## Recommendations

| # | Slice | Recommendation | Evidence | For the owner? |
|---|---|---|---|---|
| 1 | 2 | Build Linux as static musl (`x86_64` and `aarch64-unknown-linux-musl`): one asset per arch runs on any distribution. | §1 size, keyring, HTTPS (Measured) | no |
| 2 | 2 | Release profile: `strip`, `lto = true`, `opt-level = "z"`, `codegen-units = 1`, `panic = "abort"`: about 4.4 MiB instead of 10.5. | §1 size (Measured) | no |
| 3 | 2 | Put Rust checks (`fmt --check`, `clippy -D warnings`, `test`) in their own parallel fast-lane job with `Swatinem/rust-cache`; the current job is near its 10-minute limit. | §1 times (Measured), CI estimate (Unverified) | no |
| 4 | 2 | A new `guard-local-release.yml` on `push: tags: ['guard-local-v*']`; `release.yml` won't fire on tags and must stay the app's deploy. | §2 trigger (Measured, Checked) | no |
| 5 | 2 | Assets `guard-local-<target triple>.tar.gz` plus `SHA256SUMS`; the install script checks with `awk -v a="$ASSET" '$2==a' SHA256SUMS \| sha256sum -c -` (or `shasum -a 256 -c -` on macOS) and stops on a non-zero exit. | §2 checksums (Measured) | no |
| 6 | 2, 21 | Build macOS only in the tag release, on `macos-latest` (about 10× the Linux minute price). | §2 runners, pricing (Checked) | no |
| 7 | 2 | The repo is private, so a plain `curl` can't download its release assets: decide where the assets are published (a public releases repo, or an install that uses a token). | §2 (Unverified) | **yes**: where the binaries are published |
| 8 | 2, 5 | Call `keyring-core` through `tokio::task::spawn_blocking`; calling it on an async worker panics. Test it in the container under `dbus-run-session` + `gnome-keyring-daemon`. | §1 keyring (Measured) | no |
| 9 | 10 | Read the Claude login's org from `CLAUDE_CODE_ORGANIZATION_UUID`, then `~/.claude.json` `oauthAccount.organizationUuid`; neither needs the token or the network. `claude auth status --json` (`orgId`) may call the network when signed in (Unverified), so use it only as a check. Check against a real signed-in laptop. | Signed-in org (Measured, Unverified when signed in) | no |
| 10 | 10, 16, 20 | Report a SafeAgents hash over a `LC_ALL=C`-sorted manifest of `<path>  <sha256>` lines for every file of `safeagents` and `atif_scan`, plus the freeze list and Warden's plugin file, never over `RECORD` or `bin/safeagents` (they hold the install path). | §4 hashes (Measured) | no |
| 11 | 14 | Write the hook into user settings with no restart: it applies from the running session's next turn. | §3 (Measured) | no |
| 12 | 15 | Install with the commit pin **and** constraints exported from the pin's `uv.lock`; a commit pin alone drifted 14 of the 25 installed packages. | §4 install (Measured) | **yes**, if the spec's "pinned uv install" means the commit only |
| 13 | 15 | Run SafeAgents on its own port (e.g. 8899, positional argument); 8787 is its default and the owner's dev proxy. | §4 plugin (Measured, Checked) | no |
| 14 | 15 | No `--judge-url` by default: SafeAgents then calls no model and costs nothing per tool call. | §4 model calls (Checked) | no |
| 15 | 15 | Turning the flag off: removing `ANTHROPIC_BASE_URL` doesn't unset it in a running session, so the status should say "applies to new sessions" (or keep SafeAgents up until they end). | §3 caveat (Checked, Unverified by experiment) | no |
| 16 | 16 | Ship Warden's checks as a `--plugin <file>.py:checks` file of atif-scan detectors; send every verdict through a sink, since the journal records flagged calls only. | §4 plugin (Measured) | no |
| 17 | 17 | Managed env and hooks apply to running sessions, but `forceLoginOrgUUID` only to the next session: block mode needs open sessions restarted (the status, or a notice, should say so). | §3 (Measured) | **yes**: block mode doesn't reach sessions already open |
| 18 | 17 | Under `forceLoginOrgUUID`, a session with `ANTHROPIC_API_KEY` is refused: block mode is for claude.ai logins only, and SafeAgents must be put in the path with `ANTHROPIC_BASE_URL`, never with a key. Whether a claude.ai login accepts that base URL is Unverified: slice 17 checks it first. | §3 refusal (Measured; the claude.ai case Unverified) | **yes**: API-key users can't use block mode |
| 19 | 18 | Send each tool call as an OTLP span (real time) with the verdict as a `langfuse.observation.metadata.*` attribute, and also write the verdict as a categorical score on the trace (filterable, chartable); both are accepted with a write-only key. Reuse the exporter shape in `server/src/langfuse.ts`. | §5 (Measured: 200 and 202) | no |
| 19a | 18 | The Application key can't read back (403: no `scores:read`/`traces:read`); a test or status that confirms delivery needs a key with read scope, or relies on the 200/202. Langfuse removed the v1 trace and score reads on 2026-11-16. | §5 (Measured) | **yes**: whether to give the dev key read scope |
| 20 | 20 | Upgrade SafeAgents by reinstalling at a new pin with its new constraints; the hash changes only when the code or freeze list does. | §4 (Measured) | no |

## Sources

- https://code.claude.com/docs/en/env-vars
- https://code.claude.com/docs/en/hooks
- https://code.claude.com/docs/en/settings
- https://code.claude.com/docs/en/managed-settings
- https://code.claude.com/docs/en/authentication
- https://code.claude.com/docs/en/claude-directory
- https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- https://docs.github.com/en/billing/reference/actions-runner-pricing
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax
- https://github.com/huggingface/safeagents/tree/be292e11965d866756029c875be31fcceef04be4 (`src/safeagents/cli.py`, `src/safeagents/constants.py`, `src/safeagents/guard.py`, `uv.lock`)
- https://langfuse.com/docs/opentelemetry/get-started
- https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk
- https://cloud.langfuse.com/generated/api/openapi.yml
- https://crates.io/crates/keyring-core, https://crates.io/crates/zbus-secret-service-keyring-store
