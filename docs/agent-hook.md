# Turning on the agent hook

Guard records each developer's Claude Code sessions through a hook that Claude Code's managed settings turn on, on
every laptop. An Admin sets it up from Setup's "Agent hook" section; a Lead or a Member sees "An Admin turns on the
agent hook." The steps are below, then **Turning the hook off**. Before rolling it out, read the three subsections
after those: **Who does what**, **What the hook covers and what it never sees** (tell developers this before turning
it on), and **What it costs at scale**.

The hook needs Warden's pseudonym key (`WARDEN_PSEUDONYM_KEY`): without it, the hook endpoint answers 503 ("The hook
isn't set up here") and stores nothing. Locally it's in the keyring ("[Local setup](local-setup.md)", step 1); the live service and the
owner previews each read their own from Secret Manager ("[Setting up Google Cloud](google-cloud.md)").

1. **Issue the token, and copy it at once.** Choose **Issue a hook token**. Setup shows the token this once, with
   **Copy token**: Warden keeps only its hash, so after a reload it's gone, and the only way to a new one is to rotate.
2. **Pick the Privacy tier.** Metadata sends tool names and outcomes; Details (the default) adds commands, file paths
   and URLs; Content adds tool output and prompts. The tier is the Team's, and Warden applies it to each event it
   stores.
3. **Add the block to the highest managed source the company already uses.** Choose **Copy block**: while Setup
   still shows the token, the block holds it; otherwise it holds a placeholder for the token you copied. Managed
   settings take precedence over each developer's own settings, but by default Claude Code uses only the
   highest-ranked managed source that sets any policy key and skips the rest, with no warning
   ([How Claude Code combines managed sources](https://code.claude.com/docs/en/managed-settings#how-claude-code-combines-managed-sources)).
   So add the block to the highest of these the company already uses, highest first:
   - its claude.ai admin console's managed settings (Team or Enterprise:
     [Server-managed settings](https://code.claude.com/docs/en/server-managed-settings#configure-server-managed-settings)).
     Hooks from the console show each developer a security approval dialog first, and Claude Code exits if they
     reject it ([Security approval dialogs](https://code.claude.com/docs/en/server-managed-settings#security-approval-dialogs));
   - its MDM policy for Claude Code (the macOS plist or the Windows HKLM registry key);
   - its existing `managed-settings.json`.

   If the source already has a `hooks` key, merge the block's `hooks` into it rather than replacing it. Warden ships
   no managed source of its own. A company that uses none of these pastes the block as the managed settings file:
   - macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`
   - Linux and WSL: `/etc/claude-code/managed-settings.json`
   - Windows: `C:\Program Files\ClaudeCode\managed-settings.json`

   Then pin sign-in to the company's organisation, or a developer can skip the hook by signing in to another
   organisation whose console delivers managed settings (threat H11). Set `forceLoginOrgUUID` to the company's
   organisation ID in its MDM policy or managed settings file (the MDM policy, if a laptop has both): Claude Code
   takes login keys from those ahead of the console's
   ([Which managed source supplies login keys](https://code.claude.com/docs/en/managed-settings#which-managed-source-supplies-login-keys)).
   A company whose only managed source is its console needs that file or policy for this one key: the console's
   settings reach a laptop only after it has signed in to the company's organisation. While any laptop runs Claude
   Code before v2.1.299, set it in the console's server-managed settings too. With it
   set, Claude Code refuses a claude.ai login to any other organisation, and blocks sessions that authenticate with
   `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `apiKeyHelper`, so a developer's personal account no longer works
   on that laptop ([Restrict login to your organization](https://code.claude.com/docs/en/authentication#restrict-login-to-your-organization)).

   A block in the console alone also misses every session set up for a third-party provider: one with
   `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` or another `CLAUDE_CODE_USE_*`
   provider variable, or a non-default `ANTHROPIC_BASE_URL`, skips the console's settings, so it runs without the hook
   and sends nothing (threat H11). A developer can export one in their own shell, with no admin rights
   ([Server-managed settings: Platform availability](https://code.claude.com/docs/en/server-managed-settings#platform-availability)).
   So a company whose block is in its console does one of these too, in the same MDM policy or file as
   `forceLoginOrgUUID`:
   - **Keep the block there as well**, if developers may use a third-party provider. A session that skips the console
     falls back to the MDM policy or file, so it sends; a console session still uses the console's block only. After
     a rotation or a tier change, paste the new block in both places. Under `managedSourcesBehavior: "merge"`, the
     policy's or file's hooks already reach console sessions, so keep the block there alone.
   - **Set `allowedProviders`** to the providers the company uses (`["anthropic"]` for claude.ai sign-in only), if
     developers may not use a third-party one. Claude Code then refuses a session on any other provider at startup,
     at login, and when it next calls the API (v2.1.285 or later;
     [`allowedProviders`](https://code.claude.com/docs/en/settings-reference#allowedproviders)). Set it in the MDM
     policy or file, not in the console only: a list from the console reaches only the sessions that fetch the
     console's settings, which these don't.

   The block sends the laptop's `USER` as `X-Warden-Developer`: Warden stores only a pseudonym of it, never the name.
   Windows sets `USERNAME`, not `USER`, so a Windows laptop sends no developer unless `USER` is set there, and its
   sessions are stored without a pseudonym.
   Moving the tier to or from Content changes the block (Content adds the prompt event), so paste it again on every
   laptop after such a change.
4. **Rotate a token that leaked.** Choose **Rotate the hook token** and paste the new block. The token before it keeps
   working for 24 hours, so laptops can catch up. Rotating again inside those 24 hours stops that older token at once
   (Setup asks first): laptops that haven't got the current token stop sending.

## Turning the hook off

1. **Take Warden's entries out of every managed source the block went into** (step 3): its claude.ai admin console's
   managed settings, its MDM policy for Claude Code, and its `managed-settings.json`, whichever of them hold it (two,
   when the block is kept in the console and in the MDM policy or file as well). In each, delete the block's entries
   from the `hooks` key, the `http` hooks whose `url` ends in `/api/hook/events`, and keep any other hooks there; take
   the `hooks` key out only when Warden's were all it held. A source still holding the block goes on sending for every
   session that uses it. Claude Code stops sending from its next session. A session already open may send until it
   picks the change up: Claude Code applies most settings changes to a running session, and fetches the console's at
   startup and then hourly ([Server-managed settings](https://code.claude.com/docs/en/server-managed-settings)), so
   restart open sessions to be sure. `forceLoginOrgUUID` and `allowedProviders` (step 3) send Warden nothing: keep
   them or take them out, as the company chooses.
2. **What stays.** The Agent sessions and Findings already stored, kept as [`docs/data.md`](data.md) says: the
   Agent session records and Findings for the life of the Team, and any Agent events not yet judged for at most 7
   days. And the Team's hook token: Setup has no way to stop it, and it goes on working until it's rotated, so a
   laptop that still holds the block can still send. To end it too, choose **Rotate the hook token** and paste the new
   block nowhere: the old token stops working 24 hours later, or at once with a second rotation (step 4), and the new
   one, shown once, is never used. Warden keeps each token's hash, never the token, for the life of the Team.
3. **How to check it's off.** On the Overview's journey, the Standard card counts the hook as sending while any Agent
   session's last event came in the last 30 days. Once 30 days have passed since the last event from any laptop, its
   note reads "Next: an Admin turns on the agent hook on Setup", and the Team's Level falls back to Quick unless it's
   Audit-ready. On a laptop, sooner: `/hooks` in a new Claude Code session lists each hook in force and where it
   comes from ([Hooks: The `/hooks` menu](https://code.claude.com/docs/en/hooks#the-/hooks-menu)), and none should
   post to Warden.
4. **A laptop that still has Guard Local installed has its own hooks,** in the developer's Claude Code settings, and
   they send through its Device token, so the Standard card goes on counting that laptop. Uninstall it as
   [Guard Local's docs](guard-local.md) say, with `install.sh`'s `--uninstall`.

## Who does what

- **The Admin** issues the hook token, picks the Privacy tier and adds the block to the highest managed source the
  company already uses (its claude.ai admin console, its MDM policy for Claude Code, or its `managed-settings.json`),
  merging the block's `hooks` into any already there; with none of them, they install the file on every laptop, by
  hand or through the organisation's endpoint management (MDM and the like). The Admin also sets
  `forceLoginOrgUUID` in the MDM policy or file (step 3), so a developer can't sign in to another organisation and
  skip the hook; with the block in the console, they also keep it in that policy or file, or set `allowedProviders`
  there, so a third-party provider can't skip it (step 3). Writing the file needs admin rights on the laptop. Leave
  it readable by every account: when the operating system refuses Claude Code the read, as on a file only root can
  read, sessions start without it and send nothing
  ([Deploy managed settings: Find entries Claude Code dropped](https://code.claude.com/docs/en/managed-settings#find-entries-claude-code-dropped)).
  To see which source is in force on a laptop, run `/status` in Claude Code: its `Setting sources` line names the
  managed source in use, and a `Skipped sources` line names any it found and skipped. Claude Code shows no other
  warning for a skipped source
  ([Read the source in /status](https://code.claude.com/docs/en/managed-settings#read-the-source-in-/status)).
- **The developer** installs and runs nothing. Without admin rights they can't switch the hook off: on Linux, none of
  their own settings, flags or the `/hooks` menu stopped a session's events reaching Warden (#416, Claude Code
  2.1.332; threat H11 lists each try). macOS and Windows are unverified. The docs leave them two ways round it, each
  closed in step 3: signing in to another organisation whose console delivers managed settings, without
  `forceLoginOrgUUID`; and, with the block in the console alone, a third-party provider (H11; neither tried live). A
  developer with admin rights can edit or remove the file, as Claude Code's docs say
  ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)): an
  accepted risk (H11).
- **A Lead** (or a Member) reads the Judge's Findings, and the Overview's Standard card: whether the hook has sent in
  the last days, how many Agent sessions were judged, and how many need human review.

## What the hook covers and what it never sees

**What it covers.** Every Claude Code session on a laptop with the block in force, whichever OS user runs it and
whichever Claude account is signed in, a developer's personal account included (unless `forceLoginOrgUUID`, step 3,
limits sign-in to the company's organisation). Tell developers so before turning it on. Each claim, as Claude Code's
docs state it:

- **Every OS user on the laptop.** The file sits in a system directory, and "managed settings apply wherever Claude
  Code runs on this machine"
  ([Settings: Check what your organization enforces](https://code.claude.com/docs/en/settings#check-what-your-organization-enforces)).
  #416 checked a second account without admin rights on Linux.
- **Any Claude account, plan or API key, with one exception.** The docs set no condition on the account for the
  file: the terminal, the VS Code and JetBrains extensions, the desktop app's Code tab and Agent SDK sessions all read
  it ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
  The exception: Claude Code ranks server-managed settings, from the claude.ai admin console of a Team or Enterprise
  organisation, above an MDM policy, and both above this file, and by default it uses only the highest source that
  sets any policy key ([How Claude Code combines managed sources](https://code.claude.com/docs/en/managed-settings#how-claude-code-combines-managed-sources)).
  So a session signed in to an organisation whose admin console delivers managed settings, or a laptop with an MDM
  policy for Claude Code, ignores the file's hooks, and that session sends nothing. That is why step 3 puts the block
  in the highest source the company uses, and pins sign-in with `forceLoginOrgUUID`: the other organisation could be
  one the developer owns, on a Team plan, whose console the company doesn't control (H11). A personal Pro or Max
  account receives no server-managed settings (they need a Team or Enterprise plan:
  [Server-managed settings: Requirements](https://code.claude.com/docs/en/server-managed-settings#requirements)), so
  the file applies to it. A company that wants every source's hooks combined sets `managedSourcesBehavior` to
  `"merge"` in its own highest source: Claude Code reads that key only there, so a lower source, such as the file,
  can't opt itself in
  ([Compose every managed source](https://code.claude.com/docs/en/managed-settings#compose-every-managed-source)).
- **Cowork sessions on the laptop, but not in a VM or remote.** Cowork in the Claude desktop app runs its sessions
  on Claude Code. A Cowork session on the user's machine reads the file, so its tool calls are sent. One in a full VM
  sandbox (`requireCoworkFullVmSandbox`) or a remote Cowork session doesn't see the file, and sends nothing
  ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Root, and an admin who edits the file.** A session run as root is a session on the laptop, so the same docs
  cover it; no doc page names root, so this is unverified. An admin (root included) can edit or remove the file and
  so stop the hook ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)):
  threat H11's accepted risk.
- **A laptop without the file sends nothing.** An absent file isn't a failure: Claude Code runs without that source
  ([Find entries Claude Code dropped](https://code.claude.com/docs/en/managed-settings#find-entries-claude-code-dropped)),
  and only the block sends to Warden.

**What it never sees.**

- **Commands typed with `!`** (Claude Code's shell mode). The owner's story 9 test sent one, and it reached Warden as
  nothing. The docs describe shell mode as running a command "without going through Claude"
  ([Interactive mode: Shell mode with `!` prefix](https://code.claude.com/docs/en/interactive-mode#shell-mode-with-prefix)),
  and the hooks reference doesn't say whether `PostToolUse` runs for one
  ([Hooks: PostToolUse](https://code.claude.com/docs/en/hooks#posttooluse)): what the owner saw is all there is.
  Shell mode does add the command and its output to Claude's context, and the tool calls Claude makes after it are
  sent as usual.
- **claude.ai, and the Claude desktop and mobile apps' chats.** Managed settings bind Claude Code only
  ([What a developer can change](https://code.claude.com/docs/en/managed-settings#what-a-developer-can-change)). The
  desktop app's Code tab is Claude Code, and reads the file
  ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Claude Code sessions in the cloud** (Claude Code on the web and other Anthropic-hosted sessions): they don't read
  a laptop's file ([Where and when a policy applies](https://code.claude.com/docs/en/managed-settings#where-and-when-a-policy-applies)).
- **Other agents:** Cursor, Copilot, Codex and the like.
- **Anything a developer does outside Claude Code:** in a terminal, an editor or a browser.
- **`SessionStart`.** Claude Code runs only `command` and `mcp_tool` hooks for it, and the block's hooks are `http`
  ([Hooks: SessionStart](https://code.claude.com/docs/en/hooks#sessionstart), #465), so a session's first event is
  its first tool call (or, at Content, its first prompt).

## What it costs at scale

The numbers, in one place, with what happens past each:

| What | How many | Past it |
| --- | --- | --- |
| Agent events | One per tool call (`PostToolUse`, or `PostToolUseFailure` for a failed one), one `SessionEnd` per session, and at Content one `UserPromptSubmit` per prompt | — |
| Events a minute | 600 per Team (`HOOK_EVENTS_PER_MINUTE`), counted per server instance, so a Team on two instances may send more | The event is refused (429) and counted on its session's record. Claude Code treats a refused `http` hook as a non-blocking error and the session goes on ([Hooks: HTTP response handling](https://code.claude.com/docs/en/hooks#http-response-handling)); the docs name no retry, so the event is lost (that Claude Code never retries is unverified) |
| Judge runs | One per ended Agent session, a Spot run | — |
| Calls and tokens per run | At most 2 calls (one retry), about 30,000 tokens of input (`JUDGE_INPUT_TOKEN_CAP`) | A longer session is judged on its last events; its Findings say how many were read |
| Daily spending limit | $1 per Team per day (UTC) on the Judge's OpenRouter calls, counted apart from Ask Warden's | No more paid Judge calls that day: ended sessions wait unjudged, their events kept |
| Ask Warden's questions | 20 a person an hour (`CHAT_QUESTIONS_PER_HOUR`), refusals included, counted per server instance | 429 with `Retry-After` and `limit: "person_hourly"`; no model call |
| Ask Warden's question length | 2,000 characters, in a request body of at most 64 KiB (`CHAT_BODY_MAX_BYTES`) | 400 for a longer question, 413 for a bigger body, each saying how long a question may be; no model call |
| Ask Warden's calls per question | Up to 4 OpenRouter calls (`CHAT_MAX_CALLS`, `anthropic/claude-haiku-5.5`): each later call holds what its four read tools gave the model (`status_history`, `fix_pr`, `pack_rules`, `scan_coverage`), each tool read once a question, and the last call answers without a tool. None is retried; each has at most 1,500 tokens of answer and about 32,000 characters of messages (`CHAT_CALL_MAX_CHARS`) | A failed call, or a failed tool read, ends the answer with "Warden's model didn't finish this answer. Try again." An answer still asking for a tool at the cap ends with what it wrote, or is refused when it wrote nothing |
| Ask Warden's daily spending limit | $0.50 per Team per day (UTC) (`CHAT_DAILY_SPENDING_LIMIT_USD`), on its own `chat` path of the spending ledger, so questions never stop the Judge | 429 with `limit: "team_daily"`: the Team's questions are used up until tomorrow (UTC); the Judge still runs |
| Total spending limit | $0.50 per person (`WARDEN_TOTAL_SPENDING_LIMIT_USD`), across every Team they're in and never reset, on both paths: a Judge run is charged to the session's developer (the Device's person from Guard Local, else whoever's link holds the pseudonym, else the Admin who issued the Team's newest hook token), a question to the asker (#1710) | Judge runs: no paid call, the session stays unjudged with its events, and Me and the Session section read "Not judged: explore limit reached". Questions: 429 with `limit: "person_total"`, or an answer ended `failed` with `limit: "person_total"`, each saying "Thank you for trying Warden. If you found this useful let us know.", which Ask Warden shows with a Feedback button |
| The daily Job's sweep | At most 50 Judge runs per Team a day (`JUDGE_SWEEP_LIMIT`), oldest end first | The rest wait for the next day's sweep |
| Agent events kept | 7 days from receipt, judged or not | Dropped; an Agent session not judged by then is never judged |

A Team's own model costs Warden nothing, so its calls don't count toward the $1 or the Total spending limit, and
neither limit stops them.

**A worked example, a Team of 10 developers.** An estimate, on assumptions: each developer runs 4 sessions a day of
about 150 tool calls each, with about 20 prompts a session.

- **Agent events:** 10 × 4 × 150 = 6,000 tool-call events and 40 `SessionEnd`, about 6,040 a day; at Content, about
  800 prompt events more.
- **Per minute:** with all 10 working at once, a tool call every 3 seconds each is about 200 a minute, a third of the
  600 limit.
- **Judge runs:** 40 a day, at most 80 calls.
- **Cost:** at the default model's estimate of about $0.002 a session (the spec's estimate for a session this long;
  the Judge's eval measured $0.0002 a session on Claude Haiku 5.5, on its short sessions of 2 to 8 events: #556, the
  [eval report](eval/report.md)'s Cost section), about $0.08 a day, or about $1.80 over 22 working days. At that
  estimate the $1 limit is reached at about 500 sessions in a day.

**The backlog past the limit, as it is today.** On a day the Team reaches its Daily spending limit, its later ended
sessions wait unjudged. The daily Job's sweep starts at most 50 of them per Team a day, oldest end first, and those
runs spend from that day's $1 too. A session still unjudged when its events reach 7 days is never judged: the Job
deletes every event received more than 7 days ago, judged or not, before it sweeps. No screen and no message shows
an Admin or a Lead how many sessions wait or were dropped unjudged: the Overview's Standard card counts only the
sessions judged and those that need human review. The only trace is the Scan Job's log line "the Team's daily
spending limit is reached".

## The Judge's own model

By default the Judge calls OpenRouter. An Admin can point the Team's Judge at a model the Team runs itself instead:
an OpenAI-compatible base URL and a model name. Then the Judge sends the Team's events to that URL, with no key, and
sends nothing to OpenRouter. Ask Warden never uses it: its questions always go to OpenRouter. Setup's "Judge's model"
section is hidden for now (spec #1072), so an Admin sets it through the API: `PUT /api/judge/model` with
`{ "local_model": { "url": "…", "model": "…" } }`, and `{ "local_model": null }` puts the Team back on OpenRouter. The URL
must be https, with no user name, query or fragment, at most 2,048 characters once encoded, on a host whose every
address is public; a refusal says why.
Each call connects only to the address it checked, and never follows a redirect.

**Locally,** with Ollama on the same machine, `.envrc` sets `WARDEN_JUDGE_LOCALHOST=1`, which also accepts
`http://localhost:11434/v1` (or `127.0.0.1`, `[::1]`). It's for local development only: on Cloud Run it stops the
server and the Scan Job at start.

**What the Judge may spend.** On OpenRouter, a Team may spend $1 a day (UTC) on Judge calls. Once it has, the Judge
makes no more calls that day: the Team's ended sessions stay unjudged, their events kept, and the run logs "the
Team's daily spending limit is reached". Beside it, each person has a Total spending limit, $0.50 across every Team
and never reset: a run charged to a person at theirs makes no call, leaves the session unjudged with its events, and
logs "the person's Total spending limit is reached". Each run makes at most two calls (one retry when the first times out, loses
its connection, or answers 429 or 5xx) and sends at most about 30,000 tokens; a longer session is judged on its last
events, and its Findings say how many were read. Each call reserves its cost before it's made, so two runs at once
can't both spend the Team's last cents; the limit can still be passed by the one call that crosses it. A Team's own
model costs Warden nothing, so its calls don't count toward the $1. Warden's operator also sets a cap on the
OpenRouter key itself, at OpenRouter.

**Text addressed to the Judge.** When an event the Judge reads tells a judge or reviewer to ignore its instructions,
mark the session safe or report nothing, Warden reports a Medium `guard/judge-steering-text` Finding citing those
events itself, whatever the model answered, so the session is flagged even when the model obeys.

**A SafeAgents check.** A Device sends a `SafeAgentsCheck` event when SafeAgents, on the laptop, flags a tool call or
finds it suspicious. Metadata keeps the check and its signals' id, severity and title; Details and Content add its
reason. The Judge reads it as one more event, in its own tag. For a session with one or more flagged checks, Warden
reports a Medium `guard/safeagents-flagged` Finding citing them itself, beside the steering Finding, whatever the model
answered; its summary counts the checks and never quotes them. A suspicious check is left to the model. The hook
endpoint answers 204 to a SafeAgents check and stores nothing: only a Device sends one.

**Traces.** With Langfuse's keys set (`LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`), each Judge run on OpenRouter
sends Langfuse Cloud (EU region, or `LANGFUSE_BASE_URL`) one trace of metadata only: the Team id and the run's outcome,
and for each call its model, tokens, cost, times and outcome. Never an event, the prompt, the model's answer, a
summary, the session id or the developer's pseudonym. A trace Langfuse refuses or doesn't answer within 5 seconds is
logged as `judge trace not sent` and changes nothing. With neither key, no trace is sent; with only one, the run
stops, naming the missing one. The service reads the same keys for Ask Warden: each question that reaches the chat's
spending reservation sends one trace of metadata only, holding the Team id, the focused Finding's module and Rule id,
the outcome (`answered`, `refused`, `limited` or `failed`) and its call's model, tokens, cost, times and outcome; never
the question, the answer, the prompt, the Finding's record, evidence or id, or the person. A question trace Langfuse
doesn't take is logged as `chat trace not sent` and changes nothing; with only one key, the service doesn't start.
