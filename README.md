# Warden

Warden is a security and compliance suite for teams that build software with AI coding agents. Its goal: keep that
software safe, and prove it at an audit. The problem: agents read secrets, run commands and add Dependencies faster
than anyone can review them.

How it works: a Team connects its Repos through a read-only GitHub app. A Scan runs Rules and raises Findings, and
the Judge reads Agent sessions for risky behaviour. Patch matches each Product's Dependencies against known
vulnerabilities (CVEs). Vouch turns the Findings into a Verdict on each audit Control. Ask Warden answers questions
about a Finding. A person fixes it, or, for risky agent configuration, merges a Fix PR Warden can open.

![Warden's landing page: "Secure agents. Secure business.", beside an example Agent session in which the Judge flags a secret sent off the machine](docs/images/landing.png)

**Live app:** [warden-4yxtzarx4q-ew.a.run.app](https://warden-4yxtzarx4q-ew.a.run.app). Anyone may sign in, with
GitHub, Google, Discord or email (through Clerk), then join a Team by Invitation. Whether you can create your own Team
is the deploy's Team creation limit (`WARDEN_TEAM_CREATION_LIMIT`): with `open` anyone can, under the default `discord`
only members of its Discord server who sign in with Discord, and anyone on its Team creators list.

**Showcase:** [Warden on the Turing College showcase](https://showcase.turingcollege.com/project/8b59cfb1-ffde-4f3a-a28f-4a1ed3d3dea6).

**Capstone reviewers:** [each review criterion, and where Warden covers it](#capstone-review-criteria).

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
  OpenRouter to Anthropic only, under the operator's Anthropic account terms, never to a provider that collects data
  for training. Langfuse, in the EU, gets metadata of
  Warden's model calls (Team id, outcome, module, Rule, tools used, model, tokens, cost, times), never a prompt,
  event, question or answer.
- **Guard Local, only if your Team turns on a Laptop profile:** its login sends Warden the laptop's user name, kept
  only as a pseudonym. Each Device's reports send the agents it watches and the org each is signed in to, Guard
  Local's version and hashes, and from a Company device a count of other Claude settings folders: never a file,
  prompt, path or folder name. Warden keeps each Device's latest report, when it was last seen, and the Findings
  they raise. A Company device's traces go to your company's own Langfuse, never through Warden.
- **Agent sessions, only if you turn on the agent hook or Guard Local:** their events, and a Device's SafeAgents
  checks, are sent at your Team's Privacy tier, redacted on arrival, and stored under a pseudonym. The Judge reads
  them, and any repo text in them, through OpenRouter to Anthropic only, never to a provider that collects data for
  training, or through a model your Team runs itself. The events are kept until they're judged, and at most 7 days (15 in backups).
- **Fix PRs:** a separate write app, only if an Admin grants it. It opens a branch and a pull request for a Finding it
  can fix, and nothing reaches your default branch until you merge it.
- **Who sees it:** only people in your Team.
- **Stopping:** uninstall the app on GitHub, and its access ends at once. Findings and their history are kept for the
  life of the Team, as audit evidence.
- **Deleting a Team:** an Admin can delete their Team on Setup, by typing its name. Warden deletes every row it holds
  for the Team, its Findings and their history included, and its Clerk Organization. You then uninstall Warden's
  GitHub apps and run `guard-local uninstall` on each laptop; Warden lists both steps when it's done.
- **Deleting your account:** anyone can delete their account on Me, by typing "delete my account". Warden deletes your
  sign-in, your Roles, your Devices and your spending total, and keeps your Feedback with no name on it. The history
  a Team keeps as audit evidence stays. If you're the only Admin of a Team, make someone else Admin or delete the Team
  first.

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
- **Models:** OpenRouter, routed to Anthropic only, under the operator's Anthropic account terms, never to a provider
  that collects data for training. With an Anthropic key attached in OpenRouter, the operator's Anthropic spending
  limit is the cap ([What leaves the machine](docs/data.md#what-leaves-the-machine)).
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

## Capstone review criteria

Each criterion of the Turing College capstone review, where Warden covers it, and the evidence in this repo. The last
column names one alternative that was weighed and why it lost, where the record has one.

| # | Criterion | Where Warden covers it | Weighed, and why it lost |
|---|---|---|---|
| 1 | Completeness and functionality of the final project | Live on Cloud Run with all three modules and Ask Warden, plus Guard Local on developers' laptops ([The three modules](#the-three-modules), [What Warden checks](docs/rules.md), [Guard Local](docs/guard-local.md)). Its first real users, a cohort on live, filed 23 reports, and 13 are fixed ([Cohort feedback](docs/cohort-feedback.md)). Every merge to `main` deploys only after the full lane passes, and a rollback workflow goes back a release ([Releasing](docs/releasing.md)). | Running Patch and Vouch as services behind a Warden shell. Reworking both into one codebase gives one dashboard, one Finding format, one chat agent with tools from all three modules, and one deploy ([ADR 0001](docs/adr/0001-rework-patch-and-vouch-into-one-codebase.md)). |
| 2 | User interface and interaction quality | The dashboard follows [Design](docs/design.md): its identity (calm, exact, trustworthy), tokens that `pnpm design-lint` enforces, and every page checked at 390px, a phone's width. Findings leads with the top 5 to fix, and Ask Warden is one panel beside every page. Cohort feedback turned the first day into one numbered path for each Role ([#1275](https://github.com/DerykHopley/warden/issues/1275)). Playwright browser tests run on every PR, against the real server ([Checks](docs/checks.md)). | Five looks were prototyped. B, a dense dark developer console, lost to E, made warmer: "calm and formal enough for an audit, warm enough for a founder at Quick" ([Design, Decisions](docs/design.md#decisions)). |
| 3 | Clear description of the project's purpose, implementation and impact | The opening of this README (the problem, the goal, how it works), [What Warden catches](#what-warden-catches) and [How Warden was built](#how-warden-was-built); the impact on its first real users in [Cohort feedback](docs/cohort-feedback.md). The [Glossary](GLOSSARY.md) defines every word Warden uses. | None recorded. |
| 4 | Effective use and understanding of frameworks and tools | **LangGraph:** Ask Warden is a LangGraph agent with four read tools (Status history, Fix PR, the Pack's Rules, Scan coverage), at most 4 model calls a question ([What leaves the machine](docs/data.md#what-leaves-the-machine)). **OpenRouter:** the Judge's and Ask Warden's calls, each routed per request to Anthropic only, never to a provider that collects data for training. **Claude Code:** agents built Warden ticket by ticket, test-first, with a separate verifier agent and a merge gate on green CI ([How Warden was built](#how-warden-was-built), [CLAUDE.md](CLAUDE.md)). **Langfuse:** metadata-only traces of each model call. | One model call with no tools. On the same cases it failed all four questions only a tool can answer; the agent, on the code that landed, passed three ([Ask Warden's eval, Regression check](docs/eval/chat-report.md#regression-check)). |
| 5 | Best practices in AI engineering and application design | Outside text reaches the Judge as tagged data, never as instructions, and Warden flags steering text itself, whatever the model answers. The Judge can only open Findings, never mark one Fixed or Accepted. Each paid path has its own daily limit per Team ($1 for the Judge, $0.50 for Ask Warden), each person a Total spending limit across every Team ($0.50, never reset), and each a call budget (2 calls per Judge run, 4 per question) ([threat model, Judge](docs/threat-model.md#judge-designed-guard-spec)). Row-level security keeps Teams apart in the database ([ADR 0006](docs/adr/0006-the-database-keeps-teams-apart.md)), and Scans run as Cloud Run Jobs ([ADR 0009](docs/adr/0009-long-work-runs-as-cloud-run-jobs.md)). | A Team filter in the app's code. It kept Teams apart in the spike, but only while every query goes through its helper: code that got around it read every Team ([ADR 0006](docs/adr/0006-the-database-keeps-teams-apart.md)). |
| 6 | Awareness of security, privacy and quality in AI application development | A STRIDE [threat model](docs/threat-model.md) across nine trust boundaries, each threat marked built or designed; [what Warden stores, and what leaves the machine](docs/data.md); and the [secure defaults](docs/secure-defaults.md) accepted at kickoff, each traced to the threat row that meets it. A Repo Scan sends code to no model. Agent events are redacted on arrival and kept at most 7 days live, 15 in any form. Quality: a PR merges only on green CI, and the full lane runs every test in every browser before each deploy ([Releasing](docs/releasing.md)). | A write tool Ask Warden calls after the person confirms: closer to an agent, but a write path open to prompt injection. Ask Warden stays read-only, so injected text can at worst steer an answer ([ADR 0012](docs/adr/0012-ask-warden-reads-and-keeps-each-conversation-private.md)). |
| 7 | Effective use of evals for optimising and ensuring the reliability of core AI functionality | Two evals, each with a fixed, labelled case set split into dev and held-out cases, targets set before any model ran, a regression check between runs, and every run reported. **The Judge** ([report](docs/eval/report.md)): 36 Agent sessions (24 dev, 12 held-out); two changes, each chosen from dev failures only, took the kept local model from 20/24 to 23/24 dev. The hosted default, Claude Haiku 5.5, passes 23/24 dev and 11/12 held-out; its held-out precision, 0.83, is under the 0.85 target, and the report shows the cause. **Ask Warden** ([report](docs/eval/chat-report.md)): 25 questions (19 dev, 6 held-out), checked by code and by a grader model for made-up facts. It meets its bar (5 of 6 held-out, no must-not hit): 6/6 held-out and 16/18 dev in the latest run. | Claude Sonnet 5.5 and Opus 5.5 for the Judge. All three tied on dev (23/24, no High Rule missed), so the cost per session decided: $0.0002 on Haiku 5.5, against $0.0045 on Sonnet and $0.0087 on Opus. Opus also passed only 9/12 held-out ([Judge's eval, Conclusions](docs/eval/report.md#conclusions)). |
| 8 | The project on the Turing College showcase | [Warden on the Turing College showcase](https://showcase.turingcollege.com/project/8b59cfb1-ffde-4f3a-a28f-4a1ed3d3dea6), also linked at the top of this README. | None recorded. |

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
