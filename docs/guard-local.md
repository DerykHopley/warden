# Guard Local

Guard Local is Warden's service on a developer's laptop. It installs for your own user, as a user service, with one
command from your Warden. It runs on Linux (`x86_64` and `aarch64`, with a systemd user manager) and macOS (`arm64`
and `x86_64`).

You don't need to copy these from here: once your Admin gives you a Laptop profile on People, your Me page shows
"Connect your laptop" in Your first day, with the two commands below written out for your Warden and your Team's id
filled in, in place of the form for typing your laptop user name. An Admin finds it under Your sessions, and Guard's
card in Your modules links to it (`/me#connect-laptop`). An Admin also finds the same two commands on Setup, at the
end of Laptop profiles, once the Team has a profile, whether or not they hold one; an Admin with no profile uses one
on their laptop there, rather than on People: as they add it, with "Use this profile on my laptop" left ticked in the
add form, or later with "Use on my laptop" on its card. If they were given one meanwhile (in
another tab, say), Setup says "You already have a Laptop profile." and shows the one they hold; changing it is People's.

```sh
curl -fsSL https://<your Warden>/api/guard-local/install.sh | sh
```

The script checks everything it needs before it downloads or writes anything: that your Warden's address is `https`
(plain `http` only for `localhost` or `127.0.0.1`), that you aren't root (run it without `sudo`), your OS and arch,
`curl`, `tar`, `awk`, `mktemp` and `sha256sum` (`shasum` on macOS), on Linux that systemd's `systemctl --user`
answers, and on macOS that you're logged in at the Mac (`launchctl print gui/<uid>`). It downloads over `https` only,
redirects included, your platform's archive and `SHA256SUMS` from the same Warden, checks the
archive against its line, places the binary, and runs `guard-local service install` and `guard-local status`. Run it
again to install over what's there: it replaces the binary, the config and the service, and restarts it. A linked
laptop stays linked; to move it to another Warden, uninstall first (which unlinks it), then install from the new
one and log in again.

**Upgrading.** The same command upgrades Guard Local in place: Warden always serves its newest published release, so
running it again on a laptop with an older one installs the newest over it and restarts the service on it. An upgrade
keeps the Device token in the keyring and `device.json` as they are (the link, the Device's kind, its Team and the
Claude Code settings folder login routed), so there's no new login. `guard-local status` shows the version it runs on
its first line (`guard-local --version` too), and `guard-local/CHANGELOG.md` says what each version changed. A laptop
linked before 0.3.0 has no hook in its Claude Code settings, and an upgrade adds none, as only a login learns whether
Warden took the laptop user: run `guard-local login --team <Team id>` once after upgrading to start sending Agent events. From 0.3.0
on, an upgrade keeps the hook, since the binary's path doesn't change.

What goes where, under your home folder (or under `GUARD_LOCAL_ROOT` when it's set):

| What | Where |
|---|---|
| The binary | `~/.local/bin/guard-local` |
| The config (the Warden URL) | `~/.config/guard-local/config.json` |
| The state, and on macOS the service's log | `~/.local/state/guard-local/` |
| Once linked, this Device's id, kind and Team id (never its token) | `~/.local/state/guard-local/device.json` |
| Once linked, the Device token | the OS keyring, under service `guard-local` (never a file) |
| Once linked, Guard Local's hooks; while SafeAgents answers, its `ANTHROPIC_BASE_URL`; and on a Company device, its trace variables (below; the rest of the file is Claude Code's and yours) | `settings.json` in the Claude Code settings folder login routed (below): `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json` when login's shell set it |
| SafeAgents: its install, uv's cache and Python, its journal and its health file | `~/.local/state/guard-local/safeagents/` |
| The user service on Linux (`journalctl --user -u guard-local` shows its log) | `~/.config/systemd/user/guard-local.service` |
| The user service on macOS | `~/Library/LaunchAgents/dev.warden.guard-local.plist` |

When `~/.local/bin` isn't on your `PATH`, the script prints the line that adds it, for your shell's profile (with
your home folder written out):

```sh
export PATH="/home/you/.local/bin:$PATH"
```

The service also runs [SafeAgents](https://github.com/huggingface/safeagents), a local proxy for model calls, in
flag mode on `127.0.0.1:8899` (never 8787, so a SafeAgents of your own there is left alone). Installing it needs
[uv](https://docs.astral.sh/uv/), on your `PATH` or in `~/.local/bin`: `guard-local service install` looks for it and
records where it is. On the service's first start, it installs SafeAgents' pinned commit with that uv, with its own
Python and cache, all under `~/.local/state/guard-local/safeagents/` (nothing goes in uv's usual folders), then keeps
SafeAgents running: one that stops is started again, waiting 1 second, then longer, up to a minute. Stopping the
service stops SafeAgents with it. The first install downloads SafeAgents and a Python, so it takes a minute or two.
Without uv, Guard Local runs without SafeAgents: the install says so, and reports and heartbeats go on as before.
Install uv, then run the install again. Claude Code's model calls go through SafeAgents only once the laptop is
linked (below).

When SafeAgents flags a tool call, or finds it suspicious, and the call then runs, Guard Local's hook sends Warden a
SafeAgents check for it, beside the call's event: whether it was flagged or suspicious, SafeAgents' reason and its
signals, never the call's arguments, the model or your prompts. It sends each check once, and only for a Team whose events it sends. Warden
reads it as the `SafeAgentsCheck` event above.

Then link this laptop to your Team, as yourself (not with `sudo`):

```sh
guard-local login --team <Team id>
```

Your Team id is in Warden, already written into this command: on Me under "Connect your laptop", or, for an Admin, on
Setup under Laptop profiles. A login with `--team` missing, malformed, or naming no Team on Warden says so too.

It asks "Is this a Company device or a Personal device?" (answer `company` or `personal`, or `c` or `p`; with no
terminal, pass `--kind company` or `--kind personal`). It prints a code and the page to type it on,
`https://<your Warden>/device`: open it in your browser, signed in to Warden, and enter the code within the time it
gives. Once you've approved it there, it says `Linked: this laptop is a Personal device in your Team.` (or a Company
device). The Device token it gets is kept in your OS keyring (the Secret Service on Linux, the login Keychain on
macOS), never in a file; with no keyring answering, it stops before asking Warden for a code. Run it again to link
the laptop again, with a new token: in the same Team, the new login replaces the laptop's earlier Device, which Warden
deletes with its token once you approve the new one (when it's yours; another person's Device on a shared laptop
stays theirs). If your Laptop profile is taken away before the laptop is linked, it stops with Warden's words.

Login also picks the Claude Code settings folder Guard Local looks after, the **routed folder**: the one Claude Code
reads in the shell you log in from. With `CLAUDE_CONFIG_DIR` set there (and not empty), it's that folder, as given;
otherwise it's the default, `~/.claude`. Login keeps it in `device.json`, so the service, `status` and uninstall all
use that folder's `settings.json`, and Claude Code's login (`.claude.json`) is read from the same folder
(`$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json` for the default). `CLAUDE_CONFIG_DIR` must be an absolute
path: a relative one, or a quoted `~/…` your shell didn't expand, is refused before login asks Warden anything. A
folder that doesn't exist yet is created. Only one folder is routed at a time. To route another, run `guard-local
login` again with `CLAUDE_CONFIG_DIR` set to it (or unset, for the default): login takes Guard Local's hooks,
its `ANTHROPIC_BASE_URL` and its trace variables out of the folder it routed before (or says it couldn't, naming the file), and the service
moves to the new folder within a few seconds, with no restart.

Once linked, login adds Guard Local's hooks to Claude Code's user settings, the routed folder's `settings.json`, and
says `Claude Code's events now go to Warden through Guard Local (in …)`, naming that file. Claude Code then runs `guard-local hook` for
each SessionStart, PostToolUse, PostToolUseFailure, UserPromptSubmit and SessionEnd event, which sends it to Warden
on the Device token. Only a session signed in to one of your Laptop profile's allowed orgs is sent: a signed-out
session, or one in another org, sends nothing. The rest of the file (your permissions, another tool's hooks) is kept
as it was, and logging in again replaces Guard Local's entries rather than adding more. An empty settings file (or
one holding only spaces and line breaks) counts as none, as it does for Claude Code: login writes the hooks into
it. A settings file that isn't a JSON object is left as it is: login still links the laptop, and prints a line
naming the file; fix it, then run `guard-local login` again. With `USER` unset or empty, login doesn't add the
hooks (Warden then doesn't know this laptop's user name, so the HTTP hook couldn't stand aside and each event would
be stored twice), takes out any an earlier login added, and says why: set `USER` and log in again. Uninstalling
takes the hooks out and keeps the rest of the file.

While the laptop is linked and SafeAgents answers on `127.0.0.1:8899`, the service also puts
`"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:8899"}` in the routed folder's `settings.json`, so Claude Code's model calls
(and so each tool call it makes) pass SafeAgents on their way to `https://api.anthropic.com`. Claude Code picks the
value up from its next turn, in a session already open too. The rest of the file, and the rest of `env`, are kept as
they were. The service
takes the value out again when SafeAgents stops, stops answering on 8899, fails to start (8899 held by another
program, say), or the service stops (before SafeAgents gets its stop), and first thing on its next start, even one
that then stops (not set up, say), so a SafeAgents that's down never stops your work: new sessions go straight to
Anthropic. A Claude Code session already open while the value was in keeps calling 8899 until you restart it: taking
a variable out of the file doesn't unset it in a running session. While SafeAgents runs, the service looks again every second, so a
login after the service started puts the value in within a few seconds. It changes the file only while no
`guard-local login`, install or uninstall is changing it too; when one is, it leaves the file for that second and
says so in its log.

Guard Local stays out of the way of a base URL of your own, such as another proxy:

- In your shell: `guard-local login` reads `ANTHROPIC_BASE_URL` from the shell you run it in (the service never sees
  your shell), keeps only its origin (scheme, host and port, without a user name, password, path or query) in
  `device.json`, and says `Claude Code's model calls won't go through SafeAgents: ANTHROPIC_BASE_URL is set in your
  shell (<origin>). Unset it and run guard-local login again to put SafeAgents in the path.` A base URL you set or
  unset in your shell after logging in counts only from your next login. It counts even when
  the routed folder's `settings.json` holds the same value, so a login run inside a Claude Code session, which hands
  its settings' `env` to the commands it runs, keeps Guard Local out too, until you log in again from a shell without
  it.
- In the routed folder's `settings.json`: any `ANTHROPIC_BASE_URL` there other than Guard Local's own is yours. Guard Local
  never changes or removes it, and takes its own value out while yours is there.

An empty `ANTHROPIC_BASE_URL` counts as none in either place; Guard Local writes its own value over an empty one in
the routed folder's `settings.json`. Guard Local's own value counts as its own in either place with or without a trailing `/`
(`http://127.0.0.1:8899/`); `localhost`, another port or a path is yours.

On a Company device, Claude Code's traces of the sessions that go through SafeAgents also go to your company's
Langfuse, when the Laptop profile names one: the host your Laptop profile names, with its Application key, which
Warden sends a Company device only. A Laptop profile with no Langfuse host (Setup's "None: this profile sends no
traces.") sends no traces: Warden answers its Devices `langfuse: null`, and the trace variables stay out. The
service puts Guard Local's **trace variables** in the routed folder's `settings.json` `env`:
`CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_TRACES_EXPORTER=otlp`,
`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:8898/v1/traces`.
Claude Code then sends its spans to Guard Local's relay on `127.0.0.1:8898`, which adds the key (never written to a
file) and tags each span with its org. They go in and out with the base URL above, and only while Warden's last
answer gave this Device a Langfuse target and the relay holds 8898; Warden saying no (a Personal device, say) takes
them out at the service's next read of it, once each heartbeat (every 5 minutes); Warden not answering leaves them
as they are. Guard Local sets none of Claude Code's `OTEL_LOG_*` flags, so your prompts and tool
details aren't in the spans (what is: `docs/data.md`, "The company's Langfuse"). SafeAgents' checks go there too:
Claude Code's hook posts each one to the relay, which sends it as a `safeagents.check` span and a `safeagents.check`
score, under the tool call it checked: in that call's trace, when Claude Code's span for the call passes the relay
within 30 seconds, else on a trace of its own in that session's traces. A Personal device sends no traces and no
checks.

Guard Local stays out of the way of telemetry of your own, as it does for a base URL. Any `OTEL_*` variable,
`CLAUDE_CODE_ENABLE_TELEMETRY` or `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` set in the shell you log in from keeps its
trace variables out. Guard Local's own values count as yours too, unless its endpoint
(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:8898/v1/traces`) is set beside them, as in a login run inside a
Claude Code session: so `CLAUDE_CODE_ENABLE_TELEMETRY=1` alone in your shell keeps Guard Local out. Login keeps their
names, never their values, in `device.json`, and on a Company device says `Claude Code's traces won't go to your
company's Langfuse: <names> set in your shell. Unset them and run guard-local login again.` So does any of them in
the routed folder's `settings.json` `env`, or an `otelHeadersHelper` there; Guard Local never changes or removes
yours. When you add an exporter or endpoint of your own there beside Guard Local's, it takes out only its trace-only
entries (the endpoint, its protocol and `OTEL_TRACES_EXPORTER`) and leaves `CLAUDE_CODE_ENABLE_TELEMETRY` and
`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA`, which your telemetry needs on; they then count as yours, so take them out
yourself if you drop your telemetry. Beside a setting of yours that sends nothing by itself, such as
`OTEL_LOG_USER_PROMPTS` or `otelHeadersHelper`, it takes the two switches out too. Telemetry you set in your shell after logging in isn't seen until your next
login, and for a variable set in both, Claude Code's settings win over your shell, so until then new sessions' traces
still go to the relay. A `device.json` from before Guard Local read the shell's telemetry keeps traces out until you
log in again.

Guard Local doesn't read a project's `.claude/settings.json` or `.claude/settings.local.json`. From Claude Code
v2.1.282, a project's settings can't set telemetry export variables anyway, apart from off values:
`OTEL_TRACES_EXPORTER=none` there keeps that project's traces from going anywhere. On an older Claude Code, a
project's own `OTEL_EXPORTER_OTLP_ENDPOINT` loses, for traces, to Guard Local's traces endpoint, so that project's
traces go to your company's Langfuse; upgrade Claude Code, or set your telemetry in your shell before logging in.

`guard-local status` shows the version, the Warden URL, whether the service is running, SafeAgents, and whether this
laptop is linked. SafeAgents' line reads `safeagents: running on 127.0.0.1:8899 (flag)`, `starting` (installing or
starting up), `not running: <why>` (the service isn't running, or SafeAgents stopped and waits to start again), or
`uv not found: …` with what to do. The `claude settings:` line after it names the routed folder and where it came
from: `claude settings: /home/you/.claude-work (CLAUDE_CONFIG_DIR at login)`, `claude settings: /home/you/.claude
(the default)`, or `claude settings: none routed: this laptop isn't linked`. The `other claude settings:` line right
after it lists any other Claude Code settings folder Guard Local finds, none of which it routes: the
default folder when `~/.claude.json` exists, and each folder directly in your home whose name starts with `.claude`
and holds a `.claude.json` (such as `~/.claude-personal`). It reads `none`, the folders' paths each with `(not
routed)` (`other claude settings: /home/you/.claude-personal (not routed)`), or `unknown (<why>)` when your home
folder can't be listed or `device.json` can't be read. On a laptop that isn't linked, it compares with the default
folder. It only checks that the files exist, opens none, and shows the paths on this laptop only. A folder elsewhere,
or named otherwise (`~/work/claude`), isn't found. The `model calls:` line after that says
what a new Claude Code session would do, from what the routed folder's `settings.json` holds now. It reads `through SafeAgents (http://127.0.0.1:8899)` only while the
file holds Guard Local's value; `not through SafeAgents yet: …` while the service hasn't written it in (a login is
changing the file, say); `sent to SafeAgents (http://127.0.0.1:8899) by Guard Local's ANTHROPIC_BASE_URL, still in
…, though <why>` while a value of Guard Local's is still there when it shouldn't be (while SafeAgents is down, new
sessions' model calls fail until it answers again or Guard Local takes it out); or `not through SafeAgents: <why>`:
the laptop isn't linked, SafeAgents isn't running (with `Claude Code sessions started while it was in the path keep
calling it until they're restarted`), a base URL is set in your shell or in your settings (naming which, and its
origin), or the settings file can't be changed (and why). The `traces:` line after it says where a new session's
traces go, from the same file, never with a key, a value or the Langfuse host: `traces: to your company's Langfuse,
through Guard Local's relay (http://127.0.0.1:8898)`; `traces: Guard Local's trace variables are still in …, though
the service isn't running: new Claude Code sessions' traces go nowhere`; or `traces: not sent: <why>`, the first of:
the laptop isn't linked; model calls don't go through SafeAgents; telemetry of your own set in your shell at login
or in the file (naming the variables); log in again so Guard Local can check your shell; a Personal device; or the
service holds no Langfuse target from Warden, or its relay can't listen on 8898 (its log says which). On
a linked laptop it reads the Device token from the keyring and asks Warden which kind it holds for this
laptop's Device, so a kind an Admin changed on People shows here. The keyring and Warden together get at most 5
seconds, so a locked keyring or a Keychain prompt with no one there (an install over SSH) doesn't hold it up:

- `linked: yes, a Company device` (or `a Personal device`): the kind Warden holds.
- `linked: no (Warden no longer knows this laptop's Device …)`: a later login replaced it, or its person left the
  Team. Run `guard-local login`.
- `linked: yes, a Company device (Warden refuses it until an Admin gives its person a Laptop profile on People)`.
- `linked: yes, a Company device as of its login (Warden's kind couldn't be read: <why>)`: the kind from the
  login, when the config can't be read, there's no token, the keyring or Warden doesn't answer within those 5
  seconds, or Warden answers anything else.
- `linked: no` when the laptop was never linked, or `linked: unknown (<why>)` when `device.json` can't be read; then
  neither the keyring nor Warden is asked.

The token is never printed, and the exit code is the service's: 0 when it's running, 1 when it isn't. To remove Guard
Local (its service, config, state, keyring entry, Claude Code hooks, base URL and trace variables, and binary):

```sh
curl -fsSL https://<your Warden>/api/guard-local/install.sh | sh -s -- --uninstall
```

With nothing installed, it says there's nothing to remove. If the binary is gone but its service, config or state
is still there, it lists what's left: install again, then uninstall.

Uninstalling takes out only Guard Local's own hooks. A laptop that also has the agent hook's managed block (from the
claude.ai admin console's managed settings, the MDM policy for Claude Code or `managed-settings.json`) keeps it: an
Admin takes it out as [Turning the hook off](agent-hook.md#turning-the-hook-off) says.
