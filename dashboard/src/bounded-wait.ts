// A page's wait for an optional read: it holds what the answer would push down for at most READ_WAIT_MS, then shows
// without it, so nothing on screen moves when an answer inside the bound lands (#1293, #1297, #1399).
import { useEffect, useState } from "react";
import { useWardenCall } from "./warden-call.tsx";

/**
 * How long a page waits for an optional read before it shows without its answer: Findings' What Warden checked (#1293)
 * and its repos line (#1297), the sections under an Admin's Your modules on Me (#1399), and the Connect step in a
 * Member's or a Lead's step 2 on Me, which waits for Your sessions (#1588).
 */
export const READ_WAIT_MS = 1000;

/**
 * Whether the page still waits on `asked` while it's `pending`: at most READ_WAIT_MS, then `late` (the wait ran out on
 * it) until a new `asked` (a Team switch) starts a wait of its own.
 */
export function useBoundedWait(
  pending: boolean,
  asked: unknown,
): { waiting: boolean; late: boolean } {
  // The ask the wait ran out on, in a box: an ask is often a function, which a state setter would call.
  const [ranOut, setRanOut] = useState<{ on: unknown } | null>(null);
  const late = ranOut !== null && ranOut.on === asked;
  const waiting = pending && !late;
  useEffect(() => {
    if (!waiting) return;
    const wait = setTimeout(() => setRanOut({ on: asked }), READ_WAIT_MS);
    return () => clearTimeout(wait);
  }, [waiting, asked]);
  return { waiting, late };
}

/**
 * A read the page waits for at most READ_WAIT_MS once `enabled`, then shows without. `waiting` is true while the page
 * still waits on it; `result` is its answer, or `null` while it's asked for or once the wait ran out on it: a late
 * answer isn't shown on this page load. A new `ask` (a Team switch) gets its own wait.
 */
export function useBoundedCall<T extends { kind: string }>(
  ask: (signal: AbortSignal) => Promise<T>,
  enabled: boolean,
  onSessionEnded: () => void,
): { waiting: boolean; result: T | null } {
  const call = useWardenCall<T>(ask, onSessionEnded);
  const { waiting, late } = useBoundedWait(enabled && call.result === "loading", ask);
  return { waiting, result: late || call.result === "loading" ? null : call.result };
}
