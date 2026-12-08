// The Team's first-day start (#945, #1358, #1378): the one small read the shell makes while anyone's first day shows.
// The header trims anyone's pages by it (#1379), and Me's first-day path opens on the same answer, so the two never
// disagree and the start is asked for once per page load.
import { useCallback, useState } from "react";
import type { GetToken, Refused } from "./api.ts";
import { HEADER_NOTHING_STARTED, readHeaderStart, type HeaderStart } from "./first-day.ts";
import { askInTeam } from "./products.ts";
import { useWardenCall } from "./warden-call.tsx";

/** The read's answer, or `off` while it isn't read. */
type StartResult = { kind: "start"; start: HeaderStart } | { kind: "off" } | Refused;

export type FirstDayStart = {
  /** The start as read; null until it answers, while it isn't read, and when it's refused. */
  read: HeaderStart | null;
  /**
   * Refused (by the server or the Team check), not answering, answered in a shape it doesn't know, or answered the
   * session ended (the shell then signs the person out). The header then shows every page.
   */
  refused: boolean;
  /**
   * The start Me's path opens on: null until it answers and while it isn't read, so the path never opens at a step it
   * then leaves; a refused answer counts as nothing started, so the path opens at step 1, every step still a link.
   */
  forPath: HeaderStart | null;
  /** Reads it again, after a change that may start a step; the last answer stays meanwhile. */
  refresh: () => void;
  /**
   * How many answers the read has given, each counted, refused ones too: a page that asks it again (`refresh`) knows
   * its answer came when this moves on, even when it says what the last one did (two refusals in a row, #1395).
   */
  answers: number;
};

/**
 * The Team's first-day start, read only while `reading` (anyone whose first day shows), in the Team /api/me
 * confirms. A new Team, or `reading` turning on again, reads it anew, with nothing kept from before.
 */
export function useFirstDayStart(
  getToken: GetToken,
  team: string | null,
  reading: boolean,
  onSessionEnded: () => void,
): FirstDayStart {
  // Each answer a new object, so each one is counted below, however alike.
  const ask = useCallback(
    async (): Promise<StartResult> =>
      reading
        ? {
            ...(await askInTeam(getToken, team, async (inTeam) => {
              const start = await readHeaderStart(inTeam);
              return "kind" in start ? start : { kind: "start" as const, start };
            })),
          }
        : { kind: "off" },
    [reading, getToken, team],
  );
  const { result, refresh } = useWardenCall(ask, onSessionEnded);
  // Counted while rendering, as React's "storing information from previous renders" does.
  const [counted, setCounted] = useState(result);
  const [answers, setAnswers] = useState(0);
  if (counted !== result) {
    setCounted(result);
    if (result !== "loading") setAnswers((n) => n + 1);
  }
  const read = result !== "loading" && result.kind === "start" ? result.start : null;
  const refused = result !== "loading" && result.kind !== "start" && result.kind !== "off";
  return { read, refused, forPath: refused ? HEADER_NOTHING_STARTED : read, refresh, answers };
}
