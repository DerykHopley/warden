# Ask Warden reads, never writes, and keeps each conversation private to its person

Ask Warden, the one chat agent ADR 0001 names, starts read-only. It explains what a person is looking at (a Finding,
its fix, its Fix PR, why it's Fixed) from Warden's own record. Where an answer leads to a change, such as opening a
Fix PR, it offers the page's own button, and the person presses it. Its conversations are stored, and only the person
who had one can read it. Decided in the grilling of the chat agent spec (2026-12-04), with the owner.

## Why

- **Nothing a model reads can make Warden change anything.** The prompt holds repo code, Agent events and CVE text,
  any of which can carry injected instructions. With no tool that writes, injected text can at worst steer an
  answer, never open a PR or accept a risk. The page's button already has its route, its Role check and its tests.
- **People ask candid questions** ("is this my fault?"). Warden never ranks people (`docs/data.md`), and a chat an
  Admin could read would turn it into monitoring.
- **Conversations survive a reload,** so they're stored rather than held only in the page: the owner chose
  usefulness over the smaller privacy story of keeping nothing.

## How

- The browser sends the question and the focused Finding's id, never its text. The server reads the Finding, and
  every tool reads, through the person's Team connection (ADR 0006); no tool takes a Team.
- A conversation is keyed by its Team and its person. Only that person reads it, and they can clear it. It's kept
  30 days from its last message, and deleting the Team deletes it at once.

## Considered options

- **A write tool the agent calls after the person confirms:** closer to an agent, but a write path open to prompt
  injection, with its own confirmation step to build and test.
- **Keeping nothing on the server:** the smallest privacy story, but a reload loses the chat.
- **Conversations an Admin can read, for audit:** oversight, at the cost of what people would ask.

## Consequences

- Actions that write (such as #211) need a later decision on how a person approves one.
- `docs/data.md`'s agent checkpoints row records the retention and the reader; the chat's calls join the Judge's in
  "What leaves the machine", on the same per-request routing fields (ZDR when this was decided; since #1731,
  Anthropic only with `data_collection: "deny"`).
