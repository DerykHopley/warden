# The image

`Dockerfile` builds the dashboard (it needs `VITE_CLERK_PUBLISHABLE_KEY` as a build argument and fails without it)
and runs the server as the non-root `node` user on `PORT`. The server reads the same variables at run time.

On Cloud Run (where Cloud Run sets `K_SERVICE`), the server also needs `CLERK_AUTHORIZED_PARTIES`: the dashboard
origins Warden is served from, comma-separated, such as `https://warden-abc123-ew.a.run.app`. A Clerk session token
signs someone in only when it was made for one of them, so a token from another app on the same Clerk instance is
refused. Without it there the server stops at start, naming the variable. Locally it defaults to the dashboard's
`http://localhost:5173`. Cloud Run also decides the client address the sign-in limit counts: the last
`X-Forwarded-For` entry, which holds while Warden is reached at its own run.app URL; a load balancer in front would
need that changed (`docs/threat-model.md`, A5).

Opening Warden never creates a Team (spec #845): anyone who opens it in a Clerk Organization Warden has no Team for,
its Clerk Admin included, gets a 409 `team_not_opened` ("This Team wasn't created on Warden: create your own Team, or
ask for an Invitation"), and nothing is written. Joining a Team that exists is unchanged, and existing Teams are
unchanged. A Team is created only through Team creation (`POST /api/teams`), behind the Team creation limit, which
reads three variables: `WARDEN_TEAM_CREATORS` (Clerk user ids, `user_...`, comma-separated: someone on it may always
create a Team), `WARDEN_TEAM_CREATION_LIMIT` (`discord`, the default, or `open`) and `WARDEN_DISCORD_SERVER_ID` (the
Discord server whose members may create a Team under `discord`; 17 to 20 digits). The server stops at start, naming
the variable, on a limit or a server id in another form. "[Creating a Team](people.md#creating-a-team)" says who passes and how to set
each. On Cloud Run all three come from repository variables of the same names, which each release and each preview
hands to its revision (#732, #900); one set by hand on the service is gone at the next release, as each sets the
revision's values afresh. To set the Team creators list, `gh variable set WARDEN_TEAM_CREATORS` ("[Setting up Google
Cloud](google-cloud.md)", step 4). `WARDEN_OPERATORS`, in the same form, names the Operators, who read and delete
Feedback at `/feedback` ("[Feedback](people.md#feedback)"); unset or empty, nobody is one. It reaches Cloud Run the same
way, from the repository variable of the same name. `WARDEN_TOTAL_SPENDING_LIMIT_USD` is each person's Total
spending limit in dollars, across every Team and never reset (#1710): unset or empty, $0.50. The server and the Scan
Job stop at start, naming it, on a value in another form (digits, with a decimal point and digits or none). It reaches
Cloud Run the same way; a preview reads `WARDEN_PREVIEW_TOTAL_SPENDING_LIMIT_USD` instead.
