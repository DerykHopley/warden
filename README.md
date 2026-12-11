# Warden

Warden is a security and compliance suite for teams that build software with AI coding agents. Its goal: keep that
software safe, and prove it at an audit. The problem: agents read secrets, run commands and add Dependencies faster
than anyone can review them.

How it works: a Team connects its Repos through a read-only GitHub app. A Scan runs Rules and raises Findings, and
the Judge reads Agent sessions for risky behaviour. Patch matches each Product's Dependencies against known
vulnerabilities (CVEs). Vouch turns the Findings into a Verdict on each audit Control. Ask Warden answers questions
about a Finding. A person fixes it, or, for risky agent configuration, merges a Fix PR Warden can open.

![Warden's landing page: "Secure agents. Secure business.", beside an example Agent session in which the Judge flags a secret sent off the machine](docs/images/landing.png)

**Live app:** [warden-4yxtzarx4q-ew.a.run.app](https://warden-4yxtzarx4q-ew.a.run.app). Sign-in is through Clerk, and
you join a Team there by Invitation, so without one you may not get past sign-in.

**Showcase:** [Warden on the Turing College showcase](https://showcase.turingcollege.com/project/8b59cfb1-ffde-4f3a-a28f-4a1ed3d3dea6).

## The three modules

- **Guard · AI agent and repo checks** looks for risky agent configuration and leaked secrets in Repos. Its Judge is
  a language model.
- **Patch · vulnerable Dependencies (CVEs)** names the version that fixes each vulnerability when it's known.
- **Vouch · audit readiness** judges the Controls of a Catalogue, such as VDA ISA 2027.1, so a Lead sees the Gaps
  before the audit.

A Scan raises Findings, one per problem on one Asset. Each Finding names the Rule that raised it, and
[What Warden checks](docs/rules.md) lists every Rule, with an example and whether a Fix PR can fix it.

**Ask Warden**, beside every page, is a LangGraph agent that reads Warden's own records through tools, and never
writes. **Guard Local** is Warden's service on a developer's laptop, for Teams that turn on a Laptop profile.

![The Findings page of the seeded demo Team: 7 open Findings, 2 Critical, with the five to fix first](docs/images/findings.png)

## What Warden catches

- **An AI agent allowed to skip its safety checks**, so it can run any command on a developer's laptop without asking.
- **An API key or access token committed to your code**, where anyone who can read the code can copy it.
- **An AI agent that can read your .env files of secrets**, and could send them anywhere.
- **An AI agent that sent a secret off the machine, or ran a script downloaded from the internet**, spotted in its
  session afterwards.
- **A Dependency with a known security hole**, marked Urgent when attackers are already using it, with the version
  that fixes it when one is known.
- **Gaps before a TISAX audit**: of the VDA ISA Controls Warden's checks cover, which you can already prove and which
  still need work.

The first five lines are each one example of a Rule Warden checks today. The last is Vouch's Verdicts on VDA ISA
Controls, worked out from those Rules' Findings.

## What Warden reads and keeps

In plain words, for anyone deciding whether to trust Warden with their code.

- **What it reads:** from GitHub, only the Repos you choose, through a read-only GitHub app (Contents and Metadata,
  read). During a Scan it reads each Repo's default branch in memory, never on disk.
- **What it can't do:** change your code, or see issues, pull requests, settings or your Organization's members.
- **What it keeps:** no copy of your code, and no GitHub token. A Finding keeps only the file, the line and a masked
  snippet, never a secret's value. Warden also keeps which Repos and Rules each Scan checked, and when it ran.
- **Models:** a Repo Scan runs rules, not an AI model, and sends your code nowhere. Ask Warden sends a model your
  question, your earlier questions and answers in that chat and what Warden keeps about the Finding, through
  OpenRouter, routed only to providers that keep no data (zero data retention). Langfuse, in the EU, gets metadata of
  Warden's model calls (Team id, outcome, module, Rule, tools used, model, tokens, cost, times), never a prompt,
  event, question or answer.
- **Guard Local, only if your Team turns on a Laptop profile:** its login sends Warden the laptop's user name, kept
  only as a pseudonym. Each Device's reports send the agents it watches and the org each is signed in to, Guard
  Local's version and hashes, and from a Company device a count of other Claude settings folders: never a file,
  prompt, path or folder name. Warden keeps each Device's latest report, when it was last seen, and the Findings
  they raise. A Company device's traces go to your company's own Langfuse, never through Warden.
- **Agent sessions, only if you turn on the agent hook or Guard Local:** their events, and a Device's SafeAgents
  checks, are sent at your Team's Privacy tier, redacted on arrival, and stored under a pseudonym. The Judge reads
  them, and any repo text in them, through OpenRouter, routed only to providers that keep no data, or through a model
  your Team runs itself. The events are kept until they're judged, and at most 7 days (15 in backups).
- **Fix PRs:** a separate write app, only if an Admin grants it. It opens a branch and a pull request for a Finding it
  can fix, and nothing reaches your default branch until you merge it.
- **Who sees it:** only people in your Team.
- **Stopping:** uninstall the app on GitHub, and its access ends at once. Findings and their history are kept for the
  life of the Team, as audit evidence; deleting a Team isn't available yet.

The full detail: [what Warden stores](docs/data.md), [what leaves the machine](docs/data.md#what-leaves-the-machine)
and the [threat model](docs/threat-model.md).

## Quick start

With the tools and the Clerk keys [Local setup](docs/local-setup.md) names (its first lines and step 1):

```sh
direnv allow
docker compose up -d --wait
pnpm install
pnpm --filter @warden/server roles
PGUSER=warden_migrate pnpm --filter @warden/server migrate
PGUSER=warden_migrate pnpm --filter @warden/server load-cves
pnpm dev
```

Then open http://localhost:5173. [Local setup](docs/local-setup.md) says what each step does, and how to seed a demo
Team with Findings, a Product and VDA ISA 2027.1's Verdicts.

No Clerk keys? The browser tests (`pnpm e2e`) run the real server with a stand-in for Clerk, on a throwaway
database, with the demo Team seeded: [Checks](docs/checks.md) says how.

## The evals

Both evals have a fixed, labelled case set split into dev and held-out cases, targets set before any model ran, and
a report with every run.

- **The Judge** ([report](docs/eval/report.md), [how it's measured](docs/eval/README.md)): 36 labelled Agent
  sessions, asking whether it flags the right Rules. The hosted default, Claude Haiku 5.5, passes 23/24 dev and
  11/12 held-out cases, flags every High Rule case and no ordinary session, at $0.0002 a session on Anthropic's API
  (through OpenRouter, live, it may differ). Its held-out
  precision, 0.83, is under the 0.85 target; the report shows the cause.
- **Ask Warden** ([report](docs/eval/chat-report.md)): 25 labelled questions about the demo Team's Findings, checked
  by code and by a grader model for made-up facts. Its bar is 5 of 6 held-out cases and no must-not hit. The agent on
  Claude Haiku 5.5 meets it: 6/6 held-out and 16/18 dev in the latest run, with no must-not hit.

## How Warden was built

One app: a Hono server on Node 24 that serves the API under `/api` and the built React dashboard from one origin.

- **Server:** Hono on Node 24, in TypeScript, run directly by Node (no build step).
- **Dashboard:** React, built with Vite.
- **Database:** Postgres 17, on Cloud SQL when live. It must offer the pgvector extension, kept for a later search
  but not used yet ([ADR 0002](docs/adr/0002-one-postgres-with-pgvector.md)).
- **Sign-in:** Clerk.
- **Models:** OpenRouter, routed only to providers that keep no data (zero data retention).
- **Ask Warden:** a LangGraph agent.
- **Traces of Warden's model calls:** Langfuse Cloud, in the EU.
- **Hosting:** Cloud Run, for the app and its Jobs.

| Folder | What |
|---|---|
| `contracts` | zod schemas for the API bodies, shared by the server and the dashboard |
| `server` | the Hono app |
| `dashboard` | the React app |
| `e2e` | the Playwright browser tests |
| `guard-local` | Guard Local, a Rust crate, released apart from the app |

Warden was built by Claude Code agents. Each piece of work is a GitHub issue: a spec, or a ticket with its own
acceptance criteria. An agent builds each ticket test-first, and a separate verifier agent checks it against the
ticket; a small Fix relies on its tests and CI instead. A PR merges only through the merge gate
(`scripts/merge-on-green.sh`), when every CI check on it is green. Each merge to `main` runs the full lane, every test
in every browser, before it deploys ([Releasing](docs/releasing.md)). Claude Code build sessions went through the
SafeAgents proxy into a local Langfuse.

## Docs

The architecture map, the two eval reports and the cohort's feedback are also published as web pages, on
[Warden's site](https://derykhopley.github.io/warden/), built by `scripts/build-pages.mjs` on each change to them on
`main`.

**Using Warden**

- [What Warden checks](docs/rules.md): every Rule, with its title, an example and whether a Fix PR can fix it.
- [Connecting GitHub](docs/connecting-github.md): link the Team's Repos, and grant write access for Fix PRs.
- [Turning on the agent hook](docs/agent-hook.md): send each developer's Claude Code sessions to the Judge.
- [Guard Local](docs/guard-local.md): Warden's service on a developer's laptop.
- [People](docs/people.md): who is in the Team, Invitations, and creating a Team.
- [Vouch](docs/vouch.md): the Verdict for each Control in a Catalogue, and its Gaps.
- [CVE data](docs/cve-data.md): the snapshot of public CVE data Patch matches against.
- [The Judge's eval](docs/eval/README.md): how the Judge is measured, beside its [report](docs/eval/report.md)
  ([on the site](https://derykhopley.github.io/warden/judge-eval.html)).
- [Ask Warden's eval report](docs/eval/chat-report.md): how Ask Warden's answers are checked
  ([on the site](https://derykhopley.github.io/warden/ask-warden-eval.html)).

**Running Warden**

- [Local setup](docs/local-setup.md): run Warden on your machine, and seed a demo Team.
- [Setting up Google Cloud](docs/google-cloud.md): the project Warden runs in, set up once.
- [The image](docs/image.md): the container image and the variables it reads.
- [Releasing](docs/releasing.md): every merge to `main` releases Warden, and how to roll back.
- [Releasing Guard Local](docs/releasing-guard-local.md): Guard Local's binaries, released apart from the app.

**Working on Warden**

- [Checks](docs/checks.md): the fast lane, the browser tests, and running the tests locally.
- [Owner previews](docs/owner-previews.md): a running copy of any commit, to try before it reaches `main`.
- [Architecture map](https://derykhopley.github.io/warden/architecture-map.html): every part, file and API route on
  one zoomable map, with the main flows. Its file is [docs/architecture-map.html](docs/architecture-map.html) (GitHub
  shows HTML as source).

**Also**

- [Cohort feedback](docs/cohort-feedback.md): what the first real users reported on live, and what Warden changed
  for each ([on the site](https://derykhopley.github.io/warden/cohort-feedback.html)).
- [What Warden stores](docs/data.md), and what leaves the machine.
- [Secure defaults](docs/secure-defaults.md) and the [threat model](docs/threat-model.md).
- [Design](docs/design.md): the dashboard's identity, tokens and layout.
- [Architecture decisions](docs/adr/).
- [Glossary](GLOSSARY.md): the words Warden uses.

## License

MIT. See [LICENSE](LICENSE).
