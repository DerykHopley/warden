# Guard Local runs on the laptop, for Teams that opt in

A Team that turns on a Laptop profile gets Guard Local, a service on each developer's laptop. Guard Local runs
SafeAgents in the path of the agent's model calls, so a tool call can be flagged or blocked before it runs, sends
the agent's events to Warden, and reports its Device as a Scan. This replaces ADR 0007's "nothing installed on the
laptop" for those Teams; a Team without a Laptop profile keeps ADR 0007's managed hook unchanged. Guard Local is
written in Rust, an exception to ADR 0004, so it also proves Warden's Device API works for a client that can't
share its TypeScript types. Decided in the grilling of #558 (2026-11-30).

## Why

- **Blocking needs to be in the path.** A hook reports after the fact; a local proxy checks each tool call first.
  Keeping it on the laptop, not in the cloud, keeps the developer's Anthropic login and session content off any
  server, so the Privacy tier and "judge, then drop" (ADR 0007) still hold.
- **It closes the hook's gaps:** SessionStart (#465), no pseudonym from Windows, and no link between a developer and
  their own sessions. A device-code login gives each Device its own token, tied to one person.
- **The Device is an Asset already.** Reporting installed agents and the signed-in Claude org gives Guard Findings
  about the laptop itself, reconciled like any other Scan (ADR 0005).

## How

- **Opt-in, per profile.** A Team may have several Laptop profiles (say, staff and contractors); each person has one.
  It sets the agents covered, flag or block, the allowed Anthropic orgs, Standing acceptances, the Langfuse target
  (the company's own, with an Application-scope key) and notifications.
- **Only org sessions are recorded.** A login outside the allowed orgs opens a High Finding on any Device; a Standing
  acceptance may accept it on Personal devices. Block writes Claude Code's `forceLoginOrgUUID` into managed
  settings, so it needs the managed (root) install.
- **SafeAgents stays upstream** (`huggingface/safeagents`, Apache-2.0), pinned and installed with `uv`; Warden's own
  checks go in as a plugin. Its verdicts reach Warden as Agent events, and the Judge decides on Findings.
- **Tampering is detected:** each report carries hashes of Guard Local, SafeAgents and the plugin; a mismatch with
  a release is a High Finding. The managed install prevents it on Company devices.
- **The Device API** is versioned (`/v1`) OpenAPI generated from the zod schemas in `@warden/contracts`; Guard
  Local's Rust types are generated from it, and CI fails on drift.
- **Shipped** as GitHub Release binaries for Linux and macOS with checksums, installed with `curl … | sh`. Windows,
  notarisation and package managers come later.

## Considered options

- **Stay hook-only (ADR 0007):** no blocking, and the gaps above stay open.
- **SafeAgents and Langfuse in the cloud:** nothing to install, but every prompt and every login passes through a
  server, every model call gets slower, and an outage stops every agent.
- **Everything on the laptop, Langfuse included:** a local Langfuse uses about 2.7 GB of memory (measured
  2026-11-30), and a Lead can't see across the Team.
- **Guard Local in TypeScript:** one language, but a Node runtime on every laptop; Rust gives one small binary and
  tests the API from outside the TypeScript codebase.

## Consequences

- Warden now ships and supports software on developers' laptops: releases, upgrades and a fresh-install check are
  part of done, and the Device API is an interface other software relies on.
- `docs/data.md` and the threat model gain the Device: its token, its reports, and what Guard Local never sends
  (personal sessions, other accounts' names, non-org agents on a Personal device).
- Rust joins the toolchain and CI, for Guard Local only.
