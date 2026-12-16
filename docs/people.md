# People

People lists everyone in the Team who has opened Warden, with their Role. Each time it's read, Warden checks the list
against the Team's Clerk Organization.

- **Someone who leaves the Clerk Organization drops off People at its next read.** Their Role is deleted, and a
  `left` entry is added to the Team's Role history (their Role before, and their own user id, as Warden can't tell who
  removed them in Clerk). The history is kept for the life of the Team. When Clerk refuses or doesn't answer, nobody
  is dropped: People still shows everyone, and the error is logged. When Clerk's list doesn't hold the person reading
  People, they have left the Organization themselves: they get no list, and nobody is dropped.
- **The last Admin stays.** When every Admin has left the Clerk Organization, the one who joined first keeps their row,
  shown "left the Team" beside their name, so the Team always has an Admin. Once someone else is Admin, the next read
  drops them.
- **To make someone else Admin** when the only Admin has left: the Clerk Organization's admin adds that person back to
  the Organization, they sign in to Warden and give Admin to someone on People, and the Clerk admin removes them
  again.
- **A Role change checks Clerk's list first.** People who have left are dropped before the change is made, so the
  last-Admin rule counts only Admins still in the Organization. An Admin who has left gets no change; when Clerk can't
  be read, nothing changes.
- **People also lists, under the table, who hasn't opened Warden yet:** each person in the Clerk Organization with no
  Role yet, joined through Clerk or invited and not visited since. They have no Role to show or change until their
  first visit, when they move into the table with their Role. Every Role sees the list; it's empty when Clerk's list
  can't be read.
- **An Admin gives a person a Laptop profile in their row,** under their Role, once the Team has a Laptop profile
  (made on Setup): "No Laptop profile" takes theirs away. A person needs one before they can approve their laptop's
  `guard-local login`. Only an Admin sees or changes it; someone who hasn't opened Warden yet gets theirs once they do,
  or with their invitation.

## Invitations

- **Only an Admin invites,** from People, by email address, with the Role the person will have: Member, Lead or Admin.
- **An invitation can carry a Laptop profile,** when the Team has one: the Admin picks it in the invitation form, and
  the person has it from their first visit. A profile deleted since the form loaded sends nothing, and People says so.
- **An invited Lead or Admin gets that Role at their first visit only while the inviter is still an Admin** in the
  Organization. When the inviter has left or lost Admin since, the person joins as a Member.
- **Every invitation goes to Clerk as `org:member`,** whatever its Role; the Role travels in the invitation's metadata.
  An invited Admin becomes Clerk's `org:admin` at their first visit. When Clerk won't make them `org:admin`, the visit
  is refused and nothing is written: they open Warden again once Clerk answers.
- **A Team sends at most 20 invitations in any hour.** Past that, People says how long to wait.
- **People lists the invitations not accepted yet,** and an Admin can revoke one there.
- **An address already in the Clerk Organization gets its own line,** apart from one already invited: "<email> is
  already in the Team." People reads its list again, so someone who joined since shows under "Hasn't opened Warden
  yet"; the line adds "They'll show in the list once they open Warden." unless the address is someone in the table.
- **Where the email's link lands, and where a new person signs up:** on the dashboard when its origin is in
  `CLERK_AUTHORIZED_PARTIES`. Someone with no Clerk account yet signs up on Warden's sign-in page there, which offers
  sign-up as well as sign-in, and then opens the invited Team on Me with the Role they were given. Someone who already
  has an account signs in on the same page. Without an authorized origin, the link lands on Clerk's own sign-in page,
  and a new person signs up on Clerk's pages. Who may sign up at all is still the Clerk instance's sign-up mode, and
  opening Warden never creates a Team ("[The image](image.md)").

## Creating a Team

Someone with no Team and no Invitation names their Team on Warden's "Name your Team" page, and Warden creates the
Clerk Organization and the Team together, with them as its Admin (`POST /api/teams`, ADR 0011). The **Team creation
limit** decides who may. It's checked only when a Team is created, never when someone joins a Team by Invitation.

The Team's creator then lands on Me, on their **first day**: one recommended path of numbered steps for an Admin,
shown one step at a time, each saying what they'll get from it (spec #1275). The four steps are Connect GitHub and
Choose Repos (on Setup), Run your first Scan (on Setup; "See your Findings", on Findings, once a Scan has run) and
Invite your Team (on People). The steps sit in a column, with the current step's card beside it (above it on a phone).
The card's one button opens the page where the step is done, and a step shows done once the Team's data says so, after
a reload too. Step 1 says what Warden can and can't do with the GitHub Organization's code; each other step has a
"What does this mean?". No step is locked: the column, "Previous step" and "Next step" show any step, and where they
look is never saved. Nothing is typed and no model is called. While an Admin's first day shows, the header shows only
the pages their path has reached: Setup and Me for a new Team, then Findings and People once a Scan has run, and all
six once the path is done (story 5); Findings shows too once the Team has a Finding, as a Spot run's can come before
any Scan. An Admin whose Team already has a Product or a second person sees all six, whatever step the path is at;
Me's path still opens at its current step. Me's Ask Warden panel opens only for a Finding pressed in Your sessions. "I
know my way around: show every page" hides the first day and shows every page; under "Show your first day again",
which brings the path back, **Your modules** then shows a card for each module started, with its steps, each marked
Done once the Team has done it, and "Set up" once they all are. Guard's card has an optional step for the Admin's own
laptop, which never holds back "Set up".

A Member's and a Lead's first day is a path in the same layout, of two steps (#1378). Step 1, See your Team's Findings,
opens Findings, and shows done once the Team has a Scan; before that, the card says the Findings show once an Admin or
a Lead has run the first Scan, and the button still opens Findings. Step 2, Link your laptop, is optional and holds the
action itself: the form to link their laptop user name, or, with a Laptop profile, the two Guard Local commands. It
shows done once they have a link, typed or verified. Its "What does this mean?" says what Warden collects about them,
at the Team's Privacy tier. The path opens at step 1 until the Team has a Scan, then at step 2 until they link;
`/me#connect-laptop` opens it at step 2, as does a move to that address while Me is open. Me's Ask Warden panel waits
while it shows, as for an Admin, and "I know my way around: show every page" hides it. While it shows, their header
shows Findings and Me until their Team's first Scan, then all six pages (#1379).

**Who passes, in order:**

1. Someone on the Team creators list (`WARDEN_TEAM_CREATORS`, Clerk user ids) always may.
2. Under `WARDEN_TEAM_CREATION_LIMIT=open`, anyone signed in may.
3. Under `discord` (the default, when unset or empty) with a Discord server set (`WARDEN_DISCORD_SERVER_ID`),
   someone signed in with Discord who is in that server may. Warden reads their Discord sign-in from Clerk once, at
   that moment, and keeps nothing of the answer.
4. Anyone else is refused, and nothing is written in Clerk or Warden. Under `discord` with no Discord server, only
   the list passes.

**What a person may see instead of a new Team:**

- `team_creation_refused` (403): they don't pass. Its reason says why: not on the list, not in the Discord server,
  or not signed in with Discord. They can still join a Team by Invitation. Each refusal is logged by Clerk user id
  and reason only.
- `discord_sign_in_again` (403): their Discord sign-in can't list their servers (the `guilds` scope is missing, or
  Discord refused the token). They sign in with Discord again, then try again.
- `discord_unreachable` (503): Clerk or Discord didn't answer. They try again; the try isn't counted. A try while
  an earlier try of theirs is still waiting on Discord or Clerk waits on that one rather than starting another: it
  gets the Discord check's late answer when it comes in time, and Clerk's `clerk_unreachable` (503) until Clerk
  answers the earlier create. A Discord check every waiting try gave up on stops its call to Discord, so a try after
  that checks again once the stopped check ends, still one check at a time.
- At most `TEAM_CREATIONS_PER_HOUR` (5) tries a person an hour, refusals included: past that, 429 with how long to
  wait. Each server instance counts on its own.

**Setting the limit and the Discord server.** Both are optional repository variables, read by the next release and
the next preview (each sets the revision's values afresh, so a value set by hand on the service doesn't last). The
deploy and the preview check refuse a value in another form before anything changes. Unset, the limit is `discord`
with no Discord server: the list alone.

```sh
gh variable set WARDEN_TEAM_CREATION_LIMIT --body discord --repo <owner>/<repo>   # discord or open
gh variable set WARDEN_DISCORD_SERVER_ID --body <server-id> --repo <owner>/<repo> # 17 to 20 digits
```

The server id is the Discord server's own id (Discord, User Settings, Advanced, Developer Mode on; then right-click
the server, "Copy Server ID"). Locally, set the same two in `.envrc` (`.env.example` lists them). The server stops at
start, naming the variable, on any other value.

**The owner steps they need** (done once, in spec #845's landing ticket):

1. Clerk's Discord connection given custom credentials (the owner's Discord application) and the `guilds` scope, so
   Warden can see a person's servers.
2. At landing, Clerk's sign-up mode set to open, so anyone may make an account.
3. Clerk's "Allow user-created organizations" turned off (and "Create first organization automatically" left off),
   so `POST /api/teams` is the only way a Team is made.
4. The two repository variables set, as above.

## Feedback

Anyone signed in, in a Team or not, sends Feedback from the Feedback button in the window's bottom-right corner, on
every page, beside the Ask Warden button where that shows (#1712): up to 2,000 characters, and a tick box, "You can contact me about this". Warden keeps the words, the page's path,
the sender's Clerk user id, the tick box and the time, and nothing from their Team. At most `FEEDBACK_PER_HOUR` (5)
pieces a person an hour: past that, 429 with how long to wait.

**Operators** read it. They're the Clerk user ids listed in the `WARDEN_OPERATORS` deploy setting. Being an
Operator isn't a Role: a person keeps their one Role in each Team and may also be an Operator, with the same one
account, and a Team's Admin isn't one by being an Admin. An Operator opens `/feedback` directly (no header links to it) and sees every
piece, newest first, with the sender's email only when they ticked the box; Warden reads that email from Clerk when
the page opens and never stores it. An Operator deletes a piece after a confirm, and it's gone. To anyone else,
`/feedback` shows what any address Warden doesn't have shows, and reading or deleting through its API answers the
same 404 as an address that doesn't exist, signed in or not. Only sending answers a request with no sign-in 401, as
the Feedback form is everyone's.

**Setting the Operators.** An optional repository variable, read by the next release and the next preview, in the
Team creators list's form (Clerk user ids, comma-separated). Unset or empty, nobody is an Operator. Locally, set it in
`.envrc` (`.env.example` lists it).

```sh
gh variable set WARDEN_OPERATORS --body '<user_id>[,<user_id>...]' --repo <owner>/<repo>
```
