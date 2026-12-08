// Clerk's session tasks (#937): a session that waits on one is pending. Warden finishes only the choose-organization
// task, with Name your Team; any other (MFA setup, a password reset) is Clerk's to finish, inside its sign-in.
import { useAuth, useClerk } from "@clerk/react";

/** Clerk's session, as `useClerk().session` gives it: only what's read here. */
type ClerkSession = { currentTask?: { key: string } } | null | undefined;

/** Whether the session waits on Clerk's choose-organization task, the one Warden finishes itself. */
export const waitsOnTeamTask = (session: ClerkSession): boolean =>
  session?.currentTask?.key === "choose-organization";

/**
 * Whether the session waits on a task Clerk finishes itself (MFA setup, a password reset): signed out to Warden, yet
 * Clerk holds a session, whose sign-in finishes the task.
 */
export const waitsOnClerkTask = (session: ClerkSession): boolean =>
  session?.currentTask?.key !== undefined && !waitsOnTeamTask(session);

/**
 * Clerk's `useAuth`, with a session that waits on the choose-organization task signed in, with no Team, so the shell
 * shows it Name your Team. A session that waits on any other task stays signed out, as Clerk's default counts it, so
 * Warden shows it nothing a Team holds.
 */
export function useWardenAuth() {
  const { session } = useClerk();
  return useAuth({ treatPendingAsSignedOut: !waitsOnTeamTask(session) });
}
