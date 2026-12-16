# Warden

Warden is a security and compliance suite for teams that build software with AI coding agents. It has three
modules: Guard, Patch and Vouch.

## Modules

**Warden**:
The whole suite, built as one product with one codebase.
_Avoid_: Keel, Defender, the platform

**Guard**:
The module that watches how software is made: AI coding agents, their configuration, their traces and the
dependencies they add. Its tag, beside its name wherever the name stands alone: "Guard · AI agent and repo checks".

**Patch**:
The module that watches what ships: products and their dependencies, matched against known vulnerabilities. Its tag:
"Patch · vulnerable Dependencies (CVEs)".

**Vouch**:
The module that proves compliance: policies, controls, gaps and evidence for an audit. Its tag: "Vouch · audit
readiness".

**Ask Warden**:
Warden's one chat, beside every page, with tools from all three modules. It answers questions about what a person is
looking at: a Finding, its fix, its Fix PR, why it's Fixed. It reads and never writes: where an answer leads to a
change, such as opening a Fix PR, it offers the page's own button, and the person presses it.
_Avoid_: assistant, copilot, bot, the agent (in the UI)

## Findings

**Team**:
The group that owns Assets and sees their Findings. Each Asset belongs to exactly one Team.
_Avoid_: org, organization, tenant, customer

**Role**:
What a person may do in one Team: Member, Lead or Admin. Each Role includes the one below it. Everyone in a Team
may open every page (a First day only holds some back from view until its steps reach them); a Role decides what
they may change, and which page opens first.
_Avoid_: permission level, access level

**Member**:
A Role: sees everything, asks Ask Warden, starts Spot runs and opens Fix PRs. Can only propose Accepted or False
positive.
_Avoid_: viewer, developer (as a Role)

**Lead**:
A Role: also makes the decisions a person must make: accepts risk, marks False positives, confirms or moves fixes,
reopens Findings, approves Proposals and reviews Verdicts.
_Avoid_: reviewer, compliance lead, approver

**Admin**:
A Role: also controls what Warden may collect and change: people and their Roles, the hook token, the GitHub write
grant, the Privacy tier, the Baseline, the Catalogues, retention, deleting data, and turning developer names on. A
Team always has at least one Admin.
_Avoid_: owner

**Invitation**:
An Admin's offer, sent by email through Clerk, for a person to join their Team with a Role. The Role applies on the
person's first visit since they joined or rejoined the Team, while the Admin who sent it is still an Admin. A Team
sends at most 20 an hour.
_Avoid_: invite (as a noun)

**First day**:
A person's welcome on Me when they join a Team: one recommended path of numbered steps for their Role, shown one step
at a time, each saying what they'll get from it. No step is locked, and Warden's other pages appear as the steps reach
them. It stays until they hide it, which shows every page.
_Avoid_: onboarding, tour, guide

**Team creation limit**:
Who may create a new Team from Warden's own "Name your Team" page. A server setting: `discord` (the default) lets
in members of one Discord server plus the people on the Team creators list; `open` lets anyone in. Checked only when
a Team is created, never when someone joins a Team by Invitation (#845, ADR 0011).
_Avoid_: alpha gate, sign-up gate, whitelist

**Feedback**:
What a signed-in person tells the people who run Warden, from the Feedback button on any page, beside the Ask Warden button where that shows: their words,
with the page they sent it from and whether they may be contacted about it. It belongs to the sender, not to a
Team, and only Operators read it (#1712). Counted as pieces: "a piece of Feedback".
_Avoid_: a feedback, comment, ticket, report

**Operator**:
Someone who runs this Warden: a Clerk user id listed in the `WARDEN_OPERATORS` deploy setting. It's a deploy
setting, not a Role: a person keeps their one Role in each Team they're in and may also be an Operator, with the same
one account. Operators read and delete Feedback; a Team's Admin isn't one by being an Admin (#1712).
_Avoid_: owner, superadmin, staff

**Not opened yet**:
A person in the Team's Clerk Organization who has no Role yet, because they haven't visited Warden since they joined
or rejoined it. People lists them under its table, as "Hasn't opened Warden yet", with no Role, until their first
visit gives them one. Not the same as a Team not opened: an Organization Warden has no Team for, as it wasn't created
on Warden, so no Role can be given.
_Avoid_: pending member, inactive member

**Assessor**:
A person outside the Team who may read its evidence for a limited time, such as a TISAX assessor. Not built yet.
_Avoid_: auditor (for this), guest

**Scan**:
One run of a Baseline over some of a Team's Assets. A Scan marks a Finding Fixed only if it covered that Asset
with that Rule and didn't see the problem. Patch's CVE refresh is a Scan (its Assets are Products). Scans are
reconciled in the order they started: where a newer Scan has already covered the same Asset and Rule, the older
Scan's result for that Asset and Rule is dropped. The rest of it still counts.
_Avoid_: check, audit

**Repo Scan**:
Any module's Scan of a Team's code, as opposed to a Device report's Scan (one with no Scan request that covered
Device Assets only), which checks a laptop. A Product's Patch Scan is a Repo Scan too, whether a save or the CVE
refresh ran it; a Spot run never is, as it isn't a Scan. What Warden checked, the Overview's latest Scan and the first
day's start all answer the last Repo Scan.
_Avoid_: repository scan, real scan

**Spot run**:
A run outside the Baseline, such as one Rule on demand, or the Judge over Agent sessions. It can open
Findings but never marks one Fixed.
_Avoid_: check run, ad-hoc scan

**Job**:
A run of Warden's work outside any request, as a Cloud Run Job execution. A Scan someone starts runs as one, and
so do the daily expiry job, the CVE refresh and the Judge's sweep. Each carries one Team, except the daily jobs,
which visit each Team in turn.
_Avoid_: background task, worker

**Finding**:
One observed problem with one Asset, raised by one module. The same problem on three Assets is three Findings.
_Avoid_: alert, issue, result

**Verdict**:
Vouch's judgement of one Control: evidenced, partly evidenced, not evidenced or not applicable. A lead reviews it,
confirming it or overriding it with a reason.
_Avoid_: finding (for this)

**Gap**:
A Control whose reviewed Verdict is not evidenced or only partly evidenced. Findings flow up to Vouch as evidence, and
Vouch recomputes Gaps from them. A Gap has no Status of its own: risk is accepted on its Findings. A Control waiting for
a review (not reviewed, or changed since review) isn't a Gap yet. Only Findings on Assets the Team holds count.
_Avoid_: missing control, Finding (for this)

**Asset**:
The thing a Finding is about. Its kind is one of Repo, Product, Device or Agent session. A new kind needs an ADR.

**Repo**:
A source code repository, named by its URL.

**Dependency**:
A package that a Repo or Product uses. Not an Asset: a Finding about a Dependency belongs to the Repo or Product,
and names the package in its Fingerprint.
_Avoid_: library, package

**Product**:
Software a team ships, built from one or more Repos and linked to them by repo URL. Patch's vulnerability
Findings belong to the Product, not to one Repo.
_Avoid_: app, service

**Device**:
A developer's laptop, as reported by Guard Local. It belongs to one person in one Team, and is either a Company
device or a Personal device: the developer says which, and an Admin can change it.
_Avoid_: machine, endpoint

**Company device**:
A Device the company owns. Guard Local reports every agent installed on it.
_Avoid_: work laptop, managed device

**Personal device**:
A Device the developer owns and also uses for the Team's work. Guard Local reports only the agents signed in to an
allowed org.
_Avoid_: BYOD, private laptop

**Guard Local**:
Guard's service on a developer's laptop, for Teams that turn on a Laptop profile. It checks each tool call an agent
makes before it runs, sends the agent's events to Warden, and tells the developer when something is flagged or
blocked.
_Avoid_: daemon, agent, laptop script

**Laptop profile**:
What a Team's Admin sets for Guard Local on the Devices of the people it's given to: which agents it covers,
whether it only flags or also blocks, the allowed orgs, its Standing acceptances, where traces go, and whether
developers get notifications. A Team may have several, such as one for its own staff and a stricter one for
contractors; each person has exactly one. Off unless the Team turns it on.
_Avoid_: device policy, config

**Application key**:
The Langfuse key pair, a public key and a secret key, that a Laptop profile sends its traces with. Write-only: an
Admin sets or replaces it, and Warden never shows it again, not even the public key. Warden sends it only to the
Company devices of the profile's people, for their traces; never to a Personal device.
_Avoid_: API key, Langfuse credentials

**Fingerprint**:
The Rule plus where the problem sits (a file path, a package, a CVE and package), without naming the Asset or a
package's version, so an upgrade isn't a new problem.
Findings with the same Fingerprint are the same problem on different Assets. Within one Asset, the same
Fingerprint in a later Scan is the same Finding.

**Severity**:
How bad a Finding is: Critical, High, Medium or Low. Patch maps CVSS bands onto it. A change of Severity is
kept in the Finding's history.
_Avoid_: Info, priority, risk score

**Status**:
Where a Finding stands: Open, Fixed, Accepted or False positive. Every change names its Actor and reason.

**Actor**:
Who made a change: a person or an agent. An agent can't set Accepted or False positive; it makes a Proposal.

**Proposal**:
A decision an agent or a Member suggests: accepting a Finding, or marking it a False positive. It waits until a
Lead approves or rejects it, and keeps both who asked for it and who approved it.
_Avoid_: suggestion, draft decision

**Fix rate**:
Confirmed fixes in a period, divided by the Findings open at its start plus those opened during it. The dashboard
sets the period, e.g. 30 days. Unconfirmed fixes don't count, nor does a Device's Finding set Fixed because no later
scan can see it (see Fixed): it counts in neither part, since nothing fixed it.

**Fixed**:
The next scan no longer sees the Finding. Set only by a rescan, never by hand. A Device's Finding is also set Fixed
when no later scan can see it: its Device is replaced by a later login, its person's Laptop profile is taken away, or
its person leaves the Team.
Its history then names the person whose action it was and the reason. It isn't a fix, so it stays out of the Fix
rate. A later report that sees it reopens it.
_Avoid_: resolved, closed

**Accepted**:
A person has accepted the risk, with a reason and an expiry date. "Not affected" (the vulnerable part isn't used)
is one such reason. An agent may only propose it. A daily job reopens every Accepted Finding whose expiry has
passed, whether or not a Scan sees it. An Accepted Finding a Scan sees again stays Accepted until its expiry. An
Accepted Finding a Scan no longer sees is Fixed.
_Avoid_: ignored, waived, suppressed

**Standing acceptance**:
An Admin's acceptance, set once in a Laptop profile, of one named Rule on one kind of Device, with a reason and a
review date. Each Finding it covers opens as Accepted, with that Admin as its Actor; when the review date passes,
they all reopen. Never for agent behaviour the Judge flags.
_Avoid_: auto-accept, exemption, waiver

**Unconfirmed fix**:
A Fixed Finding whose Scan also opened a new Finding that may be the same problem moved. Each module says what
"may have moved" means: for Guard, the same Rule on the same Asset; for Patch, the same CVE under a different
package. A person confirms the fix, or marks it moved: the new Finding merges into the old one, which reopens
with its id, age and history and takes the new location. The Finding merged into the old one is closed as Fixed
and points to it with moved_to; it never counts in the Fix rate. Not a Status. Unconfirmed fixes don't count in
the Fix rate.
_Avoid_: suspect fix, moved (as a Status)

**False positive**:
A person has marked the Finding as wrong. An agent may only propose it. It feeds the eval. A person can reopen
it, with a reason. A False positive that a Scan no longer sees stays a False positive: only a person's reopen
changes it.

**Rule**:
One check with an ID that starts with its module, such as `guard/agent-can-read-env` or
`patch/known-vulnerability`. A Finding names the Rule that raised it.
_Avoid_: guard rule, check (as a noun)

**Pack**:
A named bundle of Rules, such as Default, Fintech or Games.
_Avoid_: baseline pack, industry pack

**Baseline**:
The set of Rules one team is held to. At Quick it's the Default Pack. A later Vouch spec builds it from the Team's
Policy.
_Avoid_: ruleset, policy (for this)

**Policy**:
A team's own written security rules, held in Vouch. A Policy will shape the Baseline (a later Vouch spec).

**Catalogue**:
A published, versioned set of Controls, such as VDA ISA2027 or ISO 27001:2022. A Team chooses the Catalogues it's
assessed against. Verdicts and Gaps are per Catalogue.
_Avoid_: standard, framework (for this)

**Control**:
A requirement in one Catalogue, such as ISA2027 1.3.3. Vouch maps a Finding to Controls by its Rule. Controls in
different Catalogues, or different versions of one, aren't linked.

**Agent session**:
One run of an AI coding agent, made of Agent events. It's the Asset when a Judge run flags agent behaviour. A
Finding's evidence is the masked Agent events it cites, with the count and hash of the events read. The Judge's
Findings cite the events it relied on; Warden's own checks, such as a flagged SafeAgents check, cite the events
Warden found itself, whatever the model answered. A session never changes, so its Findings are never Fixed: they
end as Accepted or False positive. Every session leaves a record, judged or not, after its events are dropped. It
names its Team and a pseudonymous developer, not a person, unless the Team turns names on.
_Avoid_: trace (as the Asset)

**Agent event**:
One thing an agent did in an Agent session, such as a prompt, a tool call or its result, as Warden receives it.
Kept only until the session is judged, and never longer than a few days.
_Avoid_: trace, span, log

**Typed link**:
A person's link to the pseudonym of a laptop user name they typed on Me. Warden can't tell it's theirs: anyone in
the Team could type that name. A person has at most one link, typed or verified, and a pseudonym has at most one
person.
_Avoid_: manual link, claimed link

**Verified link**:
A person's link to the pseudonym of the laptop user `guard-local login` sent, made when that login's Device is issued
to the person who approved it. It replaces the person's own older link, and turns their typed link to the same
pseudonym verified. It never moves a pseudonym another person holds: that login leaves a Pending claim instead, and
only an Admin's confirm of that claim moves it. That confirm makes a Verified link too: it deletes the holder's link
and the person's own, and links the person to the claimed pseudonym.
_Avoid_: trusted link, auto link

**Pending claim**:
A person's login claim on a pseudonym another person in the Team already holds, waiting for an Admin to confirm it.
The holder's link stays meanwhile. An Admin's confirm deletes the holder's link, the person's own link and the claim,
and gives the person a Verified link to the claimed pseudonym; it's refused, writing nothing, when someone else linked
that pseudonym first. One per person: a newer one replaces it, and a Verified link deletes it. It goes when the person
leaves the Team.
_Avoid_: pending link, conflict

**Judge**:
The model that reads an Agent session's events and flags behaviour against the Baseline. A Judge run is a Spot run.
One run judges a session at a time: a run claims the session first, for a few minutes, and a second run that finds
it claimed changes nothing.
_Avoid_: trace judge, LLM judge

**Spending ledger**:
What each paid model call Warden makes for a Team cost: its path, its model, its tokens and its cost, stated or
assumed. Rows are only ever added: a call's assumed cost is reserved before it's made, then corrected to what the
answer stated by a second row. A Team's own model costs Warden nothing and adds no row.
_Avoid_: usage log, billing

**Daily spending limit**:
The most a Team's paid model calls on one path may cost Warden in one day (UTC), summed from that path's rows of the
spending ledger: $1 for the Judge's, $0.50 for Ask Warden's. Each path counts only its own calls, so Ask Warden never
stops the Judge. A Team at the Judge's limit gets no paid Judge call until the next day: its sessions stay unjudged,
their events kept. At Ask Warden's, its questions are refused until the next day.
_Avoid_: quota, budget (a run's call budget is its own limit)

**Total spending limit**:
The most one person's paid model calls may cost Warden, across every Team they're in and never reset: $0.50 unless
the deploy setting `WARDEN_TOTAL_SPENDING_LIMIT_USD` says otherwise. Everyone started at zero. A Judge run is charged
to the session's developer, or, when no one's link holds its pseudonym, to the Admin who issued the Team's hook token;
an Ask Warden question to the person asking. A Team's own model adds nothing. At the limit, the person's sessions stay
unjudged ("Not judged: explore limit reached"), and Ask Warden thanks them for trying Warden, with a link to Feedback.
The Daily spending limits still hold beside it.
_Avoid_: explore limit (only in the words a person reads), credit, allowance

**Team's own model**:
An OpenAI-compatible model a Team's Admin names, by its URL and model name, for the Judge to call in place of
OpenRouter's. It's called with no key and no OpenRouter routing, through a pinned connection.
_Avoid_: local model (it may be hosted), custom model

**URL rule**:
Which URLs a Team's own model may have: https, with no user name, query or fragment, on a host whose every address
is public. With the localhost setting on, `localhost`, `127.0.0.1` and `[::1]` may also be named, over http, and
may resolve to loopback only. It's checked when the URL is set and again at each call.

**Pinned connection**:
The connection to a Team's own model, made only to the addresses the URL rule just accepted, so a DNS change
between the check and the connect can't point it elsewhere. It follows no redirect and reads at most 1 MiB of answer.

**Localhost setting**:
The server's and the Job's `WARDEN_JUDGE_LOCALHOST=1`, which lets the URL rule accept a local host, for local
development only. On Cloud Run, the server won't start with it and the Job exits 1.

## Levels

**Level**:
How much of Warden a team uses: Quick, Standard or Audit-ready. Each Level adds to the one before, and follows the
business's phase, from its first safeguards to its first audit. A Team's Level is read from what it has set up,
never set by hand, and it unlocks nothing.
_Avoid_: mode, tier, plan

**Quick**:
The first Level: a repo scan against the Default Pack and a top-5 fix list. No decisions up front. A Team that
grants write access gets one-click Fix PRs.

**Fix PR**:
A pull request Warden opens to fix a Finding. It needs the Team's write grant, and a person merges it.

**Standard**:
The second Level: adds the dashboard, the agent hook and the Judge.

**Audit-ready**:
The third Level: a Catalogue is on, and a Lead has reviewed every one of its Controls. A Baseline built from Vouch's
Policy comes in a later Vouch spec.

**Privacy tier**:
How much of an Agent session's content the hook sends to Warden: Metadata (tool names and outcomes), Details (adds
commands, file paths and URLs) or Content (adds tool output and prompts). Set per Team; Details by default. Warden
redacts what arrives, whatever the tier.
_Avoid_: Level (for this)

## Testing

**Real-world run**:
A scan of real repos whose owners opted in, such as a cohort member's. Its Findings are seen only by that repo's
owner, and it isn't eval data.
_Avoid_: Seeded org (for this)

**Seeded org**:
A free GitHub org with public repos planted with known problems (fake but realistic secrets, risky agent
configuration). It holds the labelled cases the eval checks against.
_Avoid_: test org, demo org
