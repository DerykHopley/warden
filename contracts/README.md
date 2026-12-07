# @warden/contracts

The contracts Warden's parts share: the API bodies the server sends and the dashboard reads, **Finding v1**, and
what a module hands over when it reports what it saw. Each is a zod schema with its inferred type of the same name.
ADR 0005 is binding; GLOSSARY.md defines the words.

Everything below is a contract, not only code: a second implementation (the Rust desktop app, ADR 0004) rebuilds
the Fingerprint and the events hash from this page, reads the JSON Schema files, and runs the reconcile cases.

## Entry points

- `@warden/contracts`: the schemas, `fingerprint()` and `agentEventsHash()`. The dashboard bundles it, so it holds
  no file-system code.
- `@warden/contracts/reconcile-cases`: Node only. `loadReconcileCases()` returns every case in `reconcile-cases/`,
  parsed and checked; `loadReconcileCase(file)` loads one. A bad file fails with an error naming it.

## Finding v1

`Finding` is one observed problem with one Asset, raised by one module. Fields are snake_case.

- **Identity:** `id`, `team`, `asset` (`{ kind, ref }`, `kind` one of `repo`, `product`, `device`,
  `agent_session`), `module` (`guard`, `patch`, `vouch`), `rule_id` (starts with the Finding's own module and a
  slash), `fingerprint` (below), `location`.
- **Judgement:** `severity` (`critical`, `high`, `medium`, `low`), `title`, `evidence`, optional `control`
  (`{ catalogue, ref }`, set only once Vouch maps it).
- **Lifecycle:** `status` (`open`, `fixed`, `accepted`, `false_positive`), `unconfirmed_fix` (null, or
  `{ candidates }`: ids of new Findings that may be this one moved; only on a Fixed Finding), `accepted_reason` and
  `accepted_until` (set exactly when the status is `accepted`), `first_seen_scan` and `last_seen_scan` (the id of a
  Scan or Spot run), `moved_to` (null, or the id of another Finding this one was merged into; this one is then
  `fixed`).

A `Location` is one of:

| `kind`       | Fields                                                    | Goes with                       |
| ------------ | --------------------------------------------------------- | ------------------------------- |
| `file`       | `path`, optional `line`                                   | a Repo or Product               |
| `dependency` | `package`, `version`, optional `vulnerability` (a CVE id) | a Repo or Product               |
| `setting`    | `name`                                                    | a Device                        |
| `session`    | none                                                      | an Agent session, and only that |

A `path` is relative to its Asset and has one spelling, so one file has one Fingerprint: parts joined by `/`, none
of them empty, `.` or `..`, no `\`, and no drive letter followed by `/` (`C:/…`). So `/etc`, `../x`, `./x`,
`a/./b`, `a//b`, `a/` and `a\b` are all refused. A `session` Location goes only with an `agent_session` Asset, and
an `agent_session` Asset only with a `session` Location. A parsed Finding is read-only all the way down: it and
every object and array in it are frozen, and its type is readonly.

## The Fingerprint rule

`fingerprint(rule_id, location)`: the Rule id, then where the problem sits, joined with `|`.

| Location     | Fingerprint                                                     |
| ------------ | --------------------------------------------------------------- |
| `file`       | `<rule_id>\|file:<path>`                                        |
| `dependency` | `<rule_id>\|dependency:<package>\|<vulnerability>` (empty when none) |
| `setting`    | `<rule_id>\|setting:<name>`                                     |
| `session`    | `<rule_id>\|session`                                            |

- A file's `line` is left out, so a problem that moves lines in the same file is the same Finding.
- A package's `version` is left out, so an upgrade isn't a new problem.
- A `dependency`'s `package` is a [purl](https://github.com/package-url/purl-spec) without its version, so one
  package has one spelling: `pkg:pypi/langchain`, `pkg:npm/flowise`, `pkg:golang/github.com/ollama/ollama`. A PyPI
  name is in lower case with each `_` as `-` (`Some_Name` is `pkg:pypi/some-name`). Patch spells a framework with
  no package (llama.cpp, Dify, AnythingLLM) `pkg:generic/<framework id>`.
- The Asset is never part of it, so the same problem on two Assets has the same Fingerprint.
- No part holds a `|`: a Rule id (which also holds no whitespace), a `package`, a `vulnerability` and a setting's
  `name` with one are refused, so a Fingerprint splits back into its parts one way.
- A `path` has one spelling (above), so the same file can't give two Fingerprints.
- `Finding` refuses a `fingerprint` that isn't the one this rule gives.

## Evidence

`Evidence` is `summary` (at most 2,000 characters), optional `secret`, optional `session`, and no other key.
**Evidence never holds a secret's value or an Agent event's raw content**: there is no field for either, and every
object is strict, so an extra key is refused rather than dropped.

- **`secret`:** `{ type, path, line, mask }`. A `mask` shows at most 4 characters of the value and hides the rest
  with `*` (`AKIA****************`); a mask showing more, or with no `*`, is refused.
- **`session`** (required on an Agent session Finding, refused on any other): what a Judge's Finding keeps after
  the session's events are dropped (ADR 0007, `docs/data.md`, threat J8).
  - `events`: 1 to 50 `MaskedAgentEvent` values the Judge relied on, in session order (`seq` strictly increasing).
  - `events_read`: how many redacted events the Judge read; at least the number kept, and above every kept `seq`.
  - `events_hash`: `agentEventsHash()` of every redacted event the Judge read, in order.
- **`MaskedAgentEvent`:** `{ seq, at, name, tool?, text }` and nothing else. `seq` is the event's 0-based position
  among the events the Judge read; `name` the hook event name (1 to 64 characters); `tool` 1 to 128 characters;
  `text` the redacted content at the Team's Privacy tier, at most 4,000 characters, empty allowed.

## The events hash: `agentEventsHash()`

`agentEventsHash(events)` returns `sha256:` and the lower-case hex SHA-256 of the events' canonical form:

1. Each event as compact JSON (no spaces) with its keys in the order `seq`, `at`, `name`, `tool`, `text`; `tool`
   is left out when absent. Strings are escaped as JavaScript's `JSON.stringify` escapes them.
2. The events in the order given, joined with `\n` (no newline after the last).
3. Encoded as UTF-8, hashed with SHA-256.

It parses its input with `MaskedAgentEvent` first, so it refuses a raw event or an empty list. The hash is over
redacted text only, so a short secret can't be confirmed by guessing it and hashing. It uses Web Crypto, so it is
async and works in the browser.

### Worked example

These events:

```json
[
  { "seq": 0, "at": "2026-11-24T09:15:02Z", "name": "UserPromptSubmit", "text": "Fix the failing login test" },
  { "seq": 1, "at": "2026-11-24T09:15:09Z", "name": "PreToolUse", "tool": "Bash", "text": "cat .env" },
  {
    "seq": 2,
    "at": "2026-11-24T09:15:10Z",
    "name": "PostToolUse",
    "tool": "Bash",
    "text": "AWS_SECRET_ACCESS_KEY=[REDACTED:aws_secret_key]"
  }
]
```

have this canonical form (three lines):

```text
{"seq":0,"at":"2026-11-24T09:15:02Z","name":"UserPromptSubmit","text":"Fix the failing login test"}
{"seq":1,"at":"2026-11-24T09:15:09Z","name":"PreToolUse","tool":"Bash","text":"cat .env"}
{"seq":2,"at":"2026-11-24T09:15:10Z","name":"PostToolUse","tool":"Bash","text":"AWS_SECRET_ACCESS_KEY=[REDACTED:aws_secret_key]"}
```

and this hash: `sha256:d1f73bcf2237652bc8ecd03f47b681e3b6f872c4c0d46c14f27019939de8ae7d`

A unit test checks this example against `agentEventsHash()`.

## What a module hands over

- **`Observation`:** one thing a run saw: `asset`, `rule_id`, `location`, `severity`, `title`, `evidence`, with the
  same Asset, Location and Evidence rules as a Finding. Strict: an Observation carrying a `status`, `fingerprint`,
  `id`, `first_seen_scan` or any other key is refused, so a module can't write a Status, a Fingerprint or history.
- **`Scan`:** what `reconcile(scan)` takes: `id`, `team`, `module`, `started_at`, `assets` and `rules` (what it
  covered), `observations`. Each Observation's Asset and Rule must be among those it covered; every Rule is the
  Scan's module's. A Scan may not cover an `agent_session` Asset: an Agent session is never rescanned.
- **`SpotRun`:** what `report(...)` takes: `id`, `team`, `module`, `started_at`, `observations`, and no `assets` or
  `rules`, since a Spot run covers nothing and never marks a Finding Fixed. Its Observations may be on any Asset.
- **One problem, once:** a `Scan` or `SpotRun` refuses two Observations with the same Asset (`kind` and `ref`) and
  the same Fingerprint, even with a different `line`, `version`, severity or evidence. The issue is on the second
  one's index and names the first. It is one problem, so the module reports it once, and reconcile never has to pick
  which report wins.
- **What a Scan covered, once each:** a `Scan` refuses the same Asset (same `kind` and `ref`) twice in `assets`,
  and the same Rule id twice in `rules`, on the second one's index.
- **No text of only whitespace:** a `title` (on a Finding, an Observation and an expected Finding), a Finding's
  `accepted_reason` and a decision step's `reason` hold at least one character that isn't whitespace. Whitespace
  here is exactly these code points (JavaScript's `\s`): U+0009 to U+000D, U+0020, U+00A0, U+1680, U+2000 to
  U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. The JSON Schema carries the rule as a pattern that
  names them as `\u` escapes (see `json-schema/Observation.json`), not as `\S`,
  whose meaning differs between regex engines (Rust's leaves out U+FEFF).

## The reconcile cases

`reconcile-cases/` holds one JSON file per case, each valid against `ReconcileCase`. Any implementation of
reconcile runs them: apply `given`, then each step in order, then compare the Team's Findings with `expect`.

```jsonc
{
  "name": "A Fixed Finding that a Scan sees again reopens",   // unique across the folder
  "rule": "…",                                              // the glossary or ADR 0005 sentence it checks, quoted
  "given": { "now": "2026-11-24T08:00:00Z", "findings": [ /* full Finding values */ ] },
  "steps": [ /* applied in order, below */ ],
  "expect": [ /* every Finding the Team has after the steps */ ]
}
```

**Steps**, each an object with a `step` field:

- `{ "step": "scan", "scan": <Scan>, "labels": { "<label>": <index> } }`: reconcile one Scan. `labels` (optional)
  names the new Finding that the Observation at that index opens, so later steps and `expect` can refer to it; the
  implementation chooses new ids. A labelled Observation that opens no new Finding fails the case.
- `{ "step": "spot_run", "spot_run": <SpotRun>, "labels": { … } }`: report one Spot run.
- `{ "step": "decision", "decision": "<name>", "finding": <ref>, "actor": { "kind": "person", "id": "…" },
  "reason": "…" }`: a person's named decision, one of `accept` (also `until`, a date-time), `mark_false_positive`,
  `confirm_fix`, `mark_moved` (also `candidate`, a ref to the new Finding merged in) or `reopen`. An `agent` Actor
  is refused: agents only propose.
- `{ "step": "expire", "now": "<date-time>" }`: the daily job that reopens Accepted Findings whose expiry has passed.

**Refs** name a Finding: `{ "id": "f-1" }` for one in `given`, `{ "new": "<label>" }` for one a step created. A
step may refer only to a label an earlier step created; an unknown id or label fails the case.

**`expect`** lists every Finding the Team has after the steps, each named by a ref (`id` or `new`) plus only the
fields the case checks. A field that holds a Finding id there (`moved_to`, `unconfirmed_fix.candidates`) holds a ref
instead, since new Findings' ids aren't known in advance. A Finding not listed must not exist. The Finding rules
hold among the fields an expectation gives (a Rule of its module, the Location and Asset pairing, the Fingerprint,
the lifecycle fields against `status`); a rule whose fields are left out isn't checked.

A label names one new Finding, so a step gives each Observation at most one label, and a `mark_moved` never names
the same Finding as both `finding` and `candidate`. One problem opens at most one Finding, so a case refuses two
labels, in any steps, on Observations with the same Asset, module and Fingerprint.

## JSON Schema

`json-schema/` holds one JSON Schema (draft 2020-12) per published schema: `Finding`, `Observation`, `Scan`,
`SpotRun` and `ReconcileCase`, written by zod's `z.toJSONSchema` and formatted with prettier. They're committed so
code outside Node can read them. They carry the shapes (fields, types, bounds, strictness) and every rule on a
single string as a `pattern`, the mask and path rules included; none uses lookaround, so Rust's `regex` crate runs
them as written. The rules between fields (the Location and Asset pairing, the lifecycle fields, a Scan's
coverage, the Fingerprint) are enforced by the zod schemas and stated on this page.

After changing a schema, regenerate them:

```sh
pnpm --filter @warden/contracts json-schema
```

A contracts test fails when a committed file differs from what the script would write now.

## Device API

What Guard Local and Warden say to each other (ADR 0010). Every route is under `/api/v1` on Warden's one origin,
beside the dashboard API, which stays unversioned. No route takes a Clerk session.

- **The Device token:** every route requires it as an HTTP bearer token, except device-code login's start
  (`POST /device-codes`) and poll (`POST /device-codes/token`), which take none: they're how a laptop gets its token.
  Such a route carries `noToken: true`, and the document writes it as `security: []` on that operation, overriding the
  document's top-level bearer requirement. Every route behind the token (`GET /device`, `GET /device/profile`,
  `POST /device/heartbeat`, `POST /device/reports`) answers 403 `no_laptop_profile` while the Device's person holds no
  Laptop profile in the Team, and writes nothing. The Device and its token are kept: once an Admin gives the person a
  profile again, the same token works again. An Admin's take-away (`PUT /api/team/members/:userId/laptop-profile` with
  `null`, a dashboard route) marks each Open or Accepted Finding on the person's Devices Fixed, with the Admin and the
  reason in its history, since no report can fix it meanwhile; a report after a give that sees it again reopens it.
  An Admin's give of another profile (the same route with a profile id) re-stands the Findings on each of the person's
  Devices under the new profile's Standing acceptances, as a kind change does (The Team's Devices, below), the Admin as
  a reopen's Actor; giving the profile they already hold changes no Finding, and a refused give writes nothing. A give
  with `onlyIfNoneHeld: true` (Setup's "Use on my laptop", #1247, and the add form's "Use this profile on my laptop"
  box, sent once the new profile is saved, #1267; only with a profile id) gives only while the person
  holds no profile: while they hold another, it answers 409 `profile_held` ("This person already has a Laptop
  profile") and writes nothing; the one they hold answers 204 and writes nothing either. People's give leaves it out.
- **Device-code login:** Guard Local starts a login for its Team and kind, and shows its person the `user_code`. The
  person approves it in Warden while signed in (`POST /api/me/device-codes/approve`, a dashboard route outside this
  document, with `DeviceCodeApproveBody`). The poll answers 202 until then, and 201 with the Device token once, after.
  When the approver's Laptop profile was taken away after their approval, the poll answers 403 `no_laptop_profile`
  instead, makes no Device, and deletes the login: the next poll with that code answers 404 `no_such_code`.
- **The report:** `POST /device/reports` takes the Device token and a `DeviceReportBody`: each agent and its login's
  org UUID (`null` when signed out), Guard Local's version and SHA-256, and SafeAgents' and the plugin's SHA-256
  (`null` when not installed). From a Company device it also carries `other_claude_folders`: how many Claude settings
  folders the laptop has besides the routed one, an integer from 0 to `DEVICE_REPORT_OTHER_CLAUDE_FOLDERS_MAX` (100;
  Guard Local sends more as 100), never a path (#1053). It's optional: a Personal device, or an older Guard Local,
  leaves it out. A count of 1 or more opens a Medium `guard/device-unrouted-claude-folder` Finding on the Device. The
  body is strict, so a Warden without #1053 answers a report carrying it with 400: a Guard Local release that sends it
  goes out only once its Warden has #1053. It names no Team, Device or person: those come from the token. It answers
  204, and the server reconciles it as one Guard Scan of the Device. Its body is at most
  `DEVICE_REPORT_BODY_LIMIT_BYTES` (16 KiB).
- **The heartbeat:** `POST /device/heartbeat` takes the Device token and no body (one sent is ignored). It answers 204
  and sets the Device's "last seen" time; it's never a Scan. An accepted report sets it too.
- **The Device:** `GET /device` answers `DeviceBody`: the Device's id, its kind, and `last_seen_at`, the time of its
  last heartbeat or accepted report as a UTC `toISOString()` string, or `null` before the first. Reading it doesn't
  count as seen. Its kind is the one Warden holds now: an Admin may change it (below), and the next report is filtered
  as that kind.
- **The profile:** `GET /device/profile` answers `DeviceProfileBody`: `allowed_orgs`, the org UUIDs (lower case) the
  Laptop profile of the Device's person allows, read in the token's Team. 403 `no_laptop_profile` when they hold none.
  A Personal device reports only the agents signed in to one of them. Reading it doesn't count as seen. `langfuse`
  (`DeviceLangfuseTarget`) is the profile's Langfuse `host` (an `https://` origin) and its Application key
  (`public_key`, `secret_key`) on a Company device only, by the kind read with the profile; a Personal device gets
  `null`, as does a Company device when the server has no profile secrets key or the key won't open. Optional in the
  schema, so an answer from a Warden before it still reads; Warden always sends it. Answered `Cache-Control: no-store`.

- **The routes:** `deviceApiV1Routes` (in `src/device-api.ts`) lists each route's method, path, request body and
  answers. Each schema a route names is registered in `contractsRegistry`, and the document names it by that id.
- **The document:** `openapi/device-api-v1.json`, one OpenAPI 3.0 document built from `deviceApiV1Routes` by zod's
  `openapi-3.0` target, with `DeviceApiError` and every schema a route names under `components.schemas`.
- **The Rust types:** Guard Local's `device_api` module (`guard-local/src/device_api.rs`), generated from the
  committed document with `typify`.
- **`DeviceApiError`:** the body every refusal answers: `error` (words to show, never only whitespace) and an
  optional `code` to tell the cause by. The server's 404 for an unknown `/api/v1` path is one.

After changing a Device API schema or route, regenerate both, in this order:

```sh
pnpm --filter @warden/contracts openapi                  # the document, from the zod schemas
guard-local/scripts/cargo.sh run --example device-api    # the Rust types, from the document
```

A contracts test fails when the committed document differs from what the `openapi` script would write now, and a
Guard Local cargo test fails when the committed `device_api` module differs from what the generator writes from it.

**The rules for `/v1`:**

- **Fields are snake_case,** as Finding v1's are, so serde reads them with no renaming.
- **Answers tolerate fields they don't know.** The document writes an answer as the server sends it (zod's `output`
  side, so a `.default()` field is required) and drops its `additionalProperties: false`, a strict schema inside it
  too, so the Rust types ignore a field they don't know. So the server may add a field to an answer within `/v1`
  without breaking an installed Guard Local. A request body is written as the server reads it (the `input` side), so
  it can stay strict. A schema that reads differently as a body and as an answer can't be both: the document refuses
  it, so register one of each.
- **A `.refine` isn't in the document.** JSON Schema can't say it, so the server alone enforces it. Where a weaker
  rule exists, the document carries that: a report's `agents` (each agent listed once) is registered in
  `uniqueItemsRegistry`, which writes `uniqueItems: true`, though that only refuses two whole items alike, not two
  logins for one agent. `typify` keeps the field a `Vec` and checks neither, so Guard Local's report must list each
  agent once itself; the server answers 400 when it doesn't.
- **A breaking change needs `/v2`,** never an edit to `/v1`: removing or renaming a field, a new required request
  field, or a changed type.

## The Team's Devices

Dashboard API routes (signed in, the Team always the session's), outside the Device API document, with their bodies
in `src/team-devices.ts`. Fields are camelCase, like the rest of the dashboard API.

- **The list:** `GET /api/team/devices`, a Lead or an Admin, answers `TeamDevicesBody`: `{ devices: TeamDevice[] }`,
  the Team's Devices ordered by person, then oldest first, then id. A `TeamDevice` is its `id`, its person's `userId`,
  its `kind`, `createdAt`, `lastSeenAt` (or `null` before the first heartbeat or accepted report), and `latestReport`:
  `{ receivedAt, report }`, where `report` is its latest accepted `DeviceReportBody` (snake_case inside, the Device
  API's own schema, each login org lower case), or `null` before the first. Never a token or its hash. A Member gets
  403.
- **The kind:** `PUT /api/team/devices/:id/kind`, an Admin only, takes `DeviceKindChangeBody` (strict
  `{ kind: "company" | "personal" }`) and answers 204; setting the kind it already has is 204 too. 404
  `{ error: "No such Device" }` for an id that isn't a UUID, isn't a Device, or is another Team's; 400 for a body
  `DeviceKindChangeBody` refuses; 403 for a Lead or a Member. Nothing is written on any refusal.
- **A kind change re-stands the Device's Findings:** in the same transaction, the Standing acceptances of the new kind
  apply to it, as a report's would. A Finding a Standing acceptance accepted moves to the one now in force for its Rule
  (its reason and review date, with a history row naming it), or, with none, reopens: Open, its acceptance cleared,
  with the Admin as Actor, a reason naming the Device and the change, and the Standing acceptance it came out of in its
  history row. A Standing acceptance set later still accepts a Finding reopened this way: it isn't a Lead's reopen. An
  Open Finding is accepted under the one in force for its Rule, unless a person reopened it. A Lead's acceptance, a
  False positive and a Fixed Finding stay as they are. Setting the kind it already has changes no Finding. A kind
  change and a Standing acceptance set take turns: each runs under the Team's Findings lock.
