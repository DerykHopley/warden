# Guard Local's changelog

What changed on the laptop in each release of Guard Local, newest first. Each release has a heading
`## <version> (<YYYY-MM-DD>)`, the day it was published; what has landed since the last release sits under
`## <version> (unreleased)` until then. The release workflow's first job (`scripts/tag-version.sh`) refuses a
`guard-local-v<version>` tag whose heading here isn't dated (docs/releasing-guard-local.md).

## 0.3.1 (unreleased)

## 0.3.0 (2026-12-11)

- **Agent events.** `guard-local login` adds Guard Local's hook to Claude Code's user settings, when Warden took this
  laptop's user, and the hook sends an org session's events to Warden on the Device token. `service uninstall` takes
  it out again.
- **SafeAgents.** The service installs SafeAgents from its pin and keeps it running in flag mode. While the laptop is
  linked and SafeAgents answers, Claude Code's model calls go through it, and a call it flags reaches Warden as a
  SafeAgents check; a base URL of the developer's own is left alone.
- **Claude Code's settings folder.** The login routes the settings folder it ran from (`CLAUDE_CONFIG_DIR`, else
  `~/.claude`). `guard-local status` lists the other settings folders it finds, and a Company device reports how many
  there are, never their names.
- **Traces to the company's Langfuse.** On a Company device whose model calls go through SafeAgents, Claude Code's
  traces go to the company's Langfuse through Guard Local's relay on `127.0.0.1:8898`, with the Laptop profile's
  Application key held only in the service's memory. Telemetry of the developer's own, in the shell at login or in
  settings, keeps Guard Local out; a Personal device sends none. `guard-local status` has a `traces:` line, and
  `service uninstall` takes the trace variables out. A laptop linked before this release logs in once for traces.
  SafeAgents checks reach the company's Langfuse too, as a `safeagents.check` span under the tool call it checked and
  a categorical `safeagents.check` score.
- **Status and login.** `guard-local status` shows the kind Warden holds for this Device. Logging in again replaces
  the laptop's earlier Device, and links the person who approves it to this laptop's user. A login with `--team`
  missing, malformed, or naming no Team on Warden now says where the Team id is: "Your Team id is in Warden: on Me
  under Connect your laptop, or on Setup under Laptop profiles."
- **Upgrades.** Running the same install command upgrades in place: the Device token in the OS keyring, the link,
  the Device's kind and its routed settings folder are kept, with no new login, and the service restarts on the new
  binary.
- **A laptop linked before 0.3.0 logs in once for the hook.** An upgrade adds no hook: it goes in only when Warden
  took the laptop's user, which only a login learns. Until `guard-local login` runs once, the laptop sends no Agent
  events. Upgrades between releases that both have the hook keep it.
- **Heartbeat on Cloud Run.** A POST to Warden with no body (the heartbeat) now sends `Content-Length: 0`, so it
  reaches Warden on Cloud Run instead of being refused (#1680).

## 0.2.0 (2026-12-02)

- **Linking a laptop.** `guard-local login` links this laptop to a Warden Team with a device code, and keeps the
  Device token in the OS keyring (the Secret Service on Linux, the login keychain on macOS).
- **Reports.** The service reports the laptop's agents, the org each is signed in to and its own binary's SHA-256,
  and sends a heartbeat.
- **The install script.** Warden serves `install.sh`: `curl -fsSL <warden>/api/guard-local/install.sh | sh` checks
  the archive against `SHA256SUMS`, places the binary in `~/.local/bin` and installs the service; `--uninstall`
  removes it. It downloads over https only.
- Each release publishes `BINARY_SHA256SUMS`, the SHA-256 of the binary for each target.

## 0.1.1 (2026-12-01)

- The first published release: the four targets (Linux x86_64 and aarch64, macOS arm64 and x86_64) with
  `SHA256SUMS`. Both macOS targets build in one job, so one missing runner no longer stops the release (#726).
- `guard-local service install`, `uninstall`, `status` and `run`: Guard Local as this user's systemd user service on
  Linux, or LaunchAgent on macOS, which comes back after a crash and stops cleanly.

## 0.1.0 (2026-12-01)

- Tagged, never published (#726): a macOS build got no runner, so the release stopped before publishing. 0.1.1 is
  the same Guard Local, published.
