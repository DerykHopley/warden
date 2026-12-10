// The first-day start as the header reads it (#945, #1358): the first-day start read's answer, read on every page load
// while a first day shows. The first-day path (first-day-path.ts) says which pages the header shows from it; an
// Admin's Your modules reads its own facts (your-modules.ts, #1391).
import type { FirstDayStartBody } from "@warden/contracts";
import type { GetToken } from "./api.ts";
import { fetchFirstDayStart } from "./me.ts";

/**
 * What the header needs while an Admin's first day shows: the first-day start read's answer as it comes
 * (`FirstDayStartBody`), so a field added to the contract reaches the header with no copy here.
 */
export type HeaderStart = FirstDayStartBody;

/** Nothing started: where Me's path opens when the start read was refused (`useFirstDayStart`'s `forPath`). */
export const HEADER_NOTHING_STARTED: HeaderStart = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
  findingsSeen: false,
  inviteSkipped: false,
};

/** A read that answered the session ended, so the shell signs the person out. */
type SessionEnded = { kind: "session-ended" };

/** A start read that was refused, gave no answer, or answered in a shape it doesn't know. */
type StartRefused = { kind: "not-answering" };

/**
 * The header's start, from the one small read that answers it: every page load reads it while an Admin's first day
 * shows, so it never asks Clerk or reads the whole Overview. A refused read answers `not-answering`, never nothing
 * started: the header then shows every page (#1360), and Me's path opens at step 1 (`useFirstDayStart`'s `forPath`).
 */
export async function readHeaderStart(
  getToken: GetToken,
): Promise<HeaderStart | SessionEnded | StartRefused> {
  const start = await fetchFirstDayStart(getToken);
  if (start.kind === "session-ended") return { kind: "session-ended" };
  return start.kind === "first-day-start" ? start.body : { kind: "not-answering" };
}
