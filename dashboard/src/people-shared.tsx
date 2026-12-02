// What the People page and its sections share: how each acts on the answers every People call can get, one call at a
// time per row, a Retry's fallback, and how a person is named.
import { useRef, useState, type RefObject } from "react";
import { tryAgainIn } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { personName, type ClerkUser } from "./person-name.ts";

/** The answers every People call can get, which each acts on alike (`sayShared`). */
type SharedRefusal =
  | { kind: "session-ended" }
  | { kind: "too-many-attempts" | "too-many-sign-ins"; retryAfter: number | null }
  | { kind: "not-admin" };

const SHARED_KINDS: ReadonlySet<string> = new Set<SharedRefusal["kind"]>([
  "session-ended",
  "too-many-attempts",
  "too-many-sign-ins",
  "not-admin",
]);

export const isShared = <T extends { kind: string }>(
  result: T,
): result is Extract<T, { kind: SharedRefusal["kind"] }> => SHARED_KINDS.has(result.kind);

/**
 * Acts on an answer every People call can get, and answers the words to say for it: a session that ended ends, with
 * none; a 429 says when to try again, counting `tooOften` for the call's own and sign-in attempts for the Team
 * check's; not an Admin asks again for the person's Role, and says `notAdmin`. Where the words go is the caller's.
 */
export function sayShared(
  result: SharedRefusal,
  page: Pick<PageProps, "onSessionEnded" | "refreshMe">,
  notAdmin: string,
  tooOften?: string,
): string | null {
  switch (result.kind) {
    case "session-ended":
      page.onSessionEnded();
      return null;
    case "too-many-attempts":
      return tryAgainIn(result.retryAfter, tooOften);
    case "too-many-sign-ins":
      return tryAgainIn(result.retryAfter);
    case "not-admin":
      page.refreshMe();
      return notAdmin;
  }
}

/**
 * One call at a time for each key (a person, an invitation). State lags a render behind a quick second press; the ref
 * doesn't, so `run` for a key whose call is still running does nothing and answers `undefined`.
 */
export function useInFlight() {
  const running = useRef(new Set<string>());
  return {
    async run<T>(key: string, call: () => Promise<T>): Promise<T | undefined> {
      if (running.current.has(key)) return undefined;
      running.current.add(key);
      try {
        return await call();
      } finally {
        running.current.delete(key);
      }
    },
  };
}

/**
 * A ref to `first`'s element while it's on screen, else `second`'s: a Retry's fallback (`useRetryFocus`) where what
 * an answer shows in its place varies, as a table, or a line when there's nothing to list.
 */
export function useRefToFirstShown(
  first: RefObject<HTMLElement | null>,
  second: RefObject<HTMLElement | null>,
): RefObject<HTMLElement | null> {
  const [either] = useState(() => ({
    get current() {
      return first.current ?? second.current;
    },
  }));
  return either;
}

/** A person as People names them: their Clerk name, or their user id as code when Clerk has no name for them. */
export function PersonName(props: { userId: string; clerkUser: ClerkUser | undefined }) {
  const name = personName(props.userId, props.clerkUser);
  return name === props.userId ? <code>{name}</code> : name;
}
