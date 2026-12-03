// The Clerk session task the browser tests stage (#937), shared by the dashboard's Clerk stand-in and the tests that
// sign someone in with it. Plain TypeScript, so the e2e package, which builds no JSX, can import it.

/** The session task the stand-in stages: the one Clerk sets for someone in no Team while a Team is required. */
export type SessionTask = "choose-organization";
