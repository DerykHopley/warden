# Warden

Warden is a security and compliance suite for teams that build software with AI coding agents. Its goal: keep that
software safe, and prove it at an audit. Agents read secrets, run commands and add Dependencies faster than anyone can
review them. Guard scans a Team's Repos for risky agent configuration and leaked secrets, and its Judge reads Agent
sessions for risky behaviour. The Judge is a language model: by default Warden reaches it through OpenRouter, routed
only to providers that keep no data (zero data retention), or a Team points it at a model it runs itself. Its eval
([report](docs/eval/report.md)) measures, on 36 labelled sessions, whether it flags the right Rules. Patch matches
each Product's Dependencies against known vulnerabilities. A Scan raises Findings, one per problem on one Asset; for
risky agent configuration, Warden can open a Fix PR that a person merges. Vouch turns Findings into a Verdict for each
Control in a Catalogue, such as VDA ISA 2027.1, so a Lead sees the Gaps before the audit. Ask Warden, a chat panel
beside every page, answers a person's questions about a Finding with a LangGraph agent that reads Warden's own records
through tools; its eval ([report](docs/eval/chat-report.md)) checks one call against the agent on labelled questions.

One app: a Hono server on Node 24 that serves the API under `/api` and the built React dashboard from one origin.
Sign-in is Clerk; the database is Postgres 17. It must offer the pgvector extension, kept for a later search but not
used yet ([ADR 0002](docs/adr/0002-one-postgres-with-pgvector.md)).

| Package | What |
|---|---|
| `contracts` | zod schemas for the API bodies, shared by the server and the dashboard |
| `server` | the Hono app, run as TypeScript directly by Node 24 (no build step) |
| `dashboard` | the React app, built with Vite |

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

Then open http://localhost:5173. [Local setup](docs/local-setup.md) says what each step does.

## Docs

The architecture map, the two eval reports and the cohort's feedback are also published as web pages, on
[Warden's site](https://derykhopley.github.io/warden/).

**Using Warden**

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
- [Warden's site](https://derykhopley.github.io/warden/): the map, the eval reports and the cohort's feedback as
  web pages, built by
  `scripts/build-pages.mjs` on each change to them on `main`.

**Also**

- [Cohort feedback](docs/cohort-feedback.md): what the first real users reported on live, and what Warden changed
  for each ([on the site](https://derykhopley.github.io/warden/cohort-feedback.html)).
- [What Warden stores](docs/data.md), and what leaves the machine.
- [Secure defaults](docs/secure-defaults.md) and the [threat model](docs/threat-model.md).
- [Design](docs/design.md): the dashboard's identity, tokens and layout.
- [Architecture decisions](docs/adr/).
- [Glossary](GLOSSARY.md): the words Warden uses.
