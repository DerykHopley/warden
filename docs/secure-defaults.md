# Secure defaults

Accepted at kickoff on 2026-11-23, from rig's secure-defaults list. Each accepted default becomes an acceptance
criterion, with a `Check:`. The walking skeleton takes the defaults the first deploy needs (marked **skeleton**).
Each of the others goes to the first ticket that brings its trait in.

| Trait | Why Warden has it | Default | Answer |
|---|---|---|---|
| Public URL | Cloud Run web app | Security headers on every response: CSP, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` (**skeleton**). The CSP's `img-src` allows `data:` images, because Clerk's sign-in shows a `data:` SVG; an image can't run script (#73) | yes |
| | | Rate limits on sign-in and on every paid or slow path. The repo is public (since 2026-12-01, below), so anyone can read the code and find the live and preview URLs. Sign-up is open once spec #845 lands (ADR 0011): the Clerk instance's sign-up mode, set to open by the owner at landing, so anyone may make an account at the live or a preview URL. They sign in with GitHub, Google or Discord (Warden's own buttons, the list fixed in the dashboard's code, #1721) or with email, all through Clerk: Clerk links a provider's sign-in to an existing person only through an email address verified in Clerk, never an unverified one, so a provider account can't take over someone else's sign-in, and Warden reads none of the GitHub or Google tokens Clerk keeps. A new sign-in method changes nothing below. Joining a Team takes its Invitation, however someone signed in; who may create one is the Team creation limit's, a Warden setting (below): under its default `discord`, only someone on the Team creators list or a Discord sign-in that is a member of the Discord server, so a GitHub, Google or email sign-in can join a Team but not create one; with `open`, anyone signed in. Invite-only holds for Teams instead, and rests on Warden's checks, not on the repo: joining a Team takes its Invitation, and creating one passes the Team creation limit. Clerk's "Allow user-created organizations" is off, so a Team is created on Warden only through Team creation (`POST /api/teams`), with its per-person limit of 5 tries an hour (`TEAM_CREATIONS_PER_HOUR`, 429), behind the Team creation limit (the Team creators list, `WARDEN_TEAM_CREATORS`, then `WARDEN_TEAM_CREATION_LIMIT`: `open` lets anyone in; under its default `discord`, the members of the Discord server `WARDEN_DISCORD_SERVER_ID`, and with no Discord server id, only the list passes); and opening Warden never creates a Team (spec #845): anyone who opens an Organization Warden has no Team for, its Clerk Admin included, gets a 409 `team_not_opened` and nothing is written. Joining a Team that exists is unchanged. Behind it, in the code: the sign-in rate limit (from an address's 21st failed session token in a minute, 429), the per-Team daily spending limits, one for each paid path and each counting only its own path (the Judge's $1, Ask Warden's $0.50, spec #1072), each Team kept to its own rows by row-level security, and Roles read from Warden's own table, never from the token. A pending Clerk session (one with a session task open) is accepted only with no Organization, and the dashboard lets it in only on the choose-organization task: it may open Me and create a Team, nothing a Team holds (#937). The server enforces the Team creation part: `POST /api/teams` creates a Team for a pending session only when Clerk's Backend API confirms its current task is choose-organization, and refuses any other task or one it can't confirm (#939) | yes |
| | | Cloud Run runs as its own least-privilege service account, never the default one (**skeleton**) | yes |
| Paid model calls | Judge, chat and assessments through OpenRouter | A spending cap set at OpenRouter (**skeleton**). With an Anthropic key attached in OpenRouter (BYOK), as on live (#1731), OpenRouter reports a $0 cost for each call, so the cap is the operator's Anthropic spending limit, and the per-Team and per-person limits below see $0 (counting such a call's cost from its tokens is #1732). The calls go to Anthropic only, never to a provider that collects data for training (`docs/data.md`) | yes |
| | | Per-Team limits on every spending path (chat, judge, retries, Scans), with a test for each path. Each path has its own daily limit and counts only its own spending, so one path running out never stops another (spec #1072, Q12: the Judge's $1, Ask Warden's $0.50; a retry counts on its own call's path). Beside them, a per-person Total spending limit across every Team, never reset (#1710: $0.50 by default, the deploy setting `WARDEN_TOTAL_SPENDING_LIMIT_USD`): a Judge run is charged to the session's developer, or to the Admin who issued the Team's hook token when no one's link holds the pseudonym, and an Ask Warden question to the asker; each person's total is kept outside Team row-level security and reached only through the server's spending checks. A Team's own model adds nothing | yes |
| | | A call budget per run, so one loop can't spend the month | yes |
| An LLM reads outside text | Traces, repo files, policy documents, CVE text | Outside text goes into prompts as tagged data, never as instructions | yes |
| | | Text that reads like instructions is flagged | yes |
| | | An injection fixture with a test that the app ignores it | yes |
| More than one user | Teams are Clerk Organizations | Authorization per object: a test that Team B can't read or change Team A's Findings | yes |
| | | Roles and permissions kept server-side, never trusted from the client | yes |
| Personal data or private code | Cohort repos, agent traces, Devices | Redaction on output and in logs, with a test; secret values are never stored, only masked (**skeleton** for logs) | yes |
| | | A retention period and a way to delete | yes |
| | | `docs/data.md` lists what leaves the machine (model provider, Langfuse, GitHub) | yes |
| | | A local-model option for the judge | yes |
| An audit trail | Finding status history, Vouch's review log | Append-only enforced in Postgres (a trigger or grants), with a test that an update or delete fails | yes |
| Secrets | OpenRouter, Clerk, Langfuse and GitHub keys | rig's default: keyring and a committed `.envrc` locally, names in `.env.example`; Secret Manager on the host | applies |

## The repo is public

The repo is public since 2026-12-01, and stays public. The owner made it public so GitHub Actions keeps running, and
decided on 2026-12-01 that it stays that way (owner, word for word: "CI will remain public. too late to switch and I
won't wait until januarry").

No default above rests on the repo being hidden. The one that leaned on it, invite-only sign-up, gives way to open
sign-up when spec #845 lands: invite-only then holds for Teams, through the app's own checks named in its row (the
Invitation, and the Team creation limit, failing closed). Anyone can read the code, the issues, the PRs and the CI
logs, so these never go into any of them:

- **Secrets:** keys, tokens and passwords, and their values in a log or a test fixture. They live in the keyring and
  Secret Manager (the Secrets row); CI deploys through keyless Workload Identity and holds no secrets.
- **Cohort members' names,** and their GitHub logins.
- **Real-world Findings:** what a Scan of a cohort member's repo found stays in Warden, shown to that repo's owner only.

## Feedback: a person's table outside Team row-level security

Checked on 2026-12-16 for #1712. Feedback (`feedback`) is keyed by the sender's Clerk user id and belongs to no Team,
so Team row-level security can't guard it; the server's checks do. It brings in no new trait, and the rows it falls
under hold:

- **More than one user, authorization per object:** any signed-in person may send; only the Operators
  (`WARDEN_OPERATORS`) may list or delete, and anyone else, a Team's Admin included, gets the same 404 as an address
  that doesn't exist, from the page and from its API, a request with no sign-in too. A server test reads it as an
  Admin, as a Member and with no sign-in.
- **Input checked before it's stored:** a body over 16 KB is refused unread (413), and text or a page holding a
  control character is refused with a plain 400, so nothing a person sends reaches the table's checks as a 500.
- **Roles kept server-side:** who is an Operator comes from the server's setting, never from the session token or
  the client. Unset, nobody is one. The Operators' Clerk user ids sign nobody in, but this public repo's workflow
  logs show them, as they show the Team creators list.
- **Rate limits:** at most 5 pieces a person an hour (429, with when to try again), counted in the database under a
  lock, so parallel sends can't pass it.
- **Retention and a way to delete:** kept until an Operator deletes it; `docs/data.md` says so, and that the
  sender's email is read from Clerk for an Operator's page only and never stored. The app's database role can't
  update a piece, and logs never hold its words.
