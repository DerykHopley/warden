# Warden creates Teams itself, behind a Team creation limit

A person with no Team and no Invitation names their Team on a Warden page. Warden's server checks the Team creation
limit, then creates the Clerk Organization and the Team together. Clerk's own "Create Team" is hidden. Clerk
sign-up opens to anyone, so Warden's check becomes the gate for new Teams, and the Invitation stays the gate for
joining one. Decided in the grilling of #845 (2026-12-02), with the owner.

## Why

- **The product goal is that anyone may create their own Team.** A Team's GitHub links and data stay apart from any
  Team its creator is invited to.
- **For the alpha, spend needs a limit.** The OpenRouter key has a hard cap, so the default (`discord`) lets in only
  members of the Turing College Discord server, plus the Team creators list (`WARDEN_TEAM_CREATORS`, #723). Going
  `open` is one config change, and it's the owner's call.
- **Nothing in Clerk for someone refused.** Today the check runs after Clerk has made the Organization; checking
  first means a refusal writes nothing anywhere.

## How

- **The setting fails closed:** unset means `discord`; `discord` with no server id means the list alone.
- **The Discord check runs once, at Create:** Warden reads the person's Discord token from Clerk (the `guilds`
  scope) and looks for the one server id. It keeps nothing of the answer; a refusal is logged by Clerk user id only.
  When Clerk or Discord can't answer, the person is told to try again; when the token lacks the scope, they're asked
  to sign in again.
- **Discord is the cohort's sign-in;** email stays for the owner's test accounts, which go on the list. Invited
  people sign in any way Clerk offers.
- **No limit on Teams per person** for now, to see how real people use it; it may change.

## Considered options

- **The Team creators list alone:** no access change, but the owner adds every cohort member by hand.
- **Discord on every sign-in:** shuts strangers out entirely, but locks out invited people outside the cohort, and a
  Discord outage stops every sign-in.
- **A cohort invite code:** small to build, but a shared code leaks, and the repo is public.
- **Keeping Clerk's "Create Team" dialog:** smallest build, but a refused person already has a Clerk Organization.

## Consequences

- `docs/secure-defaults.md`'s Public URL row changes when the spec lands: sign-up is open, and invite-only holds
  for Teams through this limit.
- Owner steps: Clerk's sign-up mode set to open, and Clerk's Discord connection given custom credentials with the
  `guilds` scope.
- `docs/data.md` gains Discord: what Warden reads, and that it keeps none of it.
