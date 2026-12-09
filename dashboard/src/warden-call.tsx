// A page's call to Warden's server, kept as React state, a card's Retry for it, and the notice for the answers every
// call shares.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  CHOOSE_A_TEAM,
  INVITE_ONLY,
  TEAM_NOT_OPENED,
  tryAgainIn,
  type GetToken,
  type Refused,
} from "./api.ts";
import { focusIsFree } from "./decision-form.tsx";
import { askInTeam } from "./products.ts";

export type WardenCall<T> = {
  result: T | "loading";
  setResult: (update: (old: T | "loading") => T | "loading") => void;
  /** Ask again, keeping the last answer on screen until the new one arrives. */
  refresh: () => void;
  /** Ask again from scratch: the page shows loading until the new answer. */
  retry: () => void;
  /**
   * How many answers `call` has given, each counted, however alike: a page that asks again (`refresh`) knows its answer
   * came when this moves on, even when it says what the last one did (two refusals in a row, #1395).
   */
  answers: number;
};

/**
 * Runs `call` on mount, whenever `call` changes (memoize it on what it asks about) and on refresh or retry. A new
 * `call` shows loading at once. An answer that arrives after a newer ask, or after unmount, is dropped: the signal is
 * aborted then, so a call that asks more than once can stop. A session-ended answer calls `onSessionEnded`.
 */
export function useWardenCall<T extends { kind: string }>(
  call: (signal: AbortSignal) => Promise<T>,
  onSessionEnded: () => void,
): WardenCall<T> {
  const [result, setResult] = useState<T | "loading">("loading");
  const [attempt, setAttempt] = useState(0);
  const [answers, setAnswers] = useState(0);
  const [askedBy, setAskedBy] = useState(() => call);
  if (askedBy !== call) {
    setAskedBy(() => call);
    setResult("loading");
  }

  useEffect(() => {
    const asking = new AbortController();
    void call(asking.signal).then((answer) => {
      if (asking.signal.aborted) return;
      setResult(answer);
      setAnswers((n) => n + 1);
      if (answer.kind === "session-ended") onSessionEnded();
    });
    return () => asking.abort();
  }, [call, onSessionEnded, attempt]);

  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  const retry = useCallback(() => {
    setResult("loading");
    refresh();
  }, [refresh]);
  return { result, setResult, refresh, retry, answers };
}

/**
 * A `useWardenCall` for a read of the Team the page was opened in, `me.team`: `read` is asked only once /api/me says the
 * session is in it, and with the token that answer was asked with (`askInTeam`), as Setup's sections read (#820).
 * Right after a Team switch Clerk can still hand out a token for the Team just left, and a read that names no Team
 * would answer that Team's: while /api/me names another Team, or gives no answer, nothing is read. Memoize `read`.
 */
export function useTeamRead<T extends { kind: string }>(
  read: (getToken: GetToken) => Promise<T>,
  {
    getToken,
    me: { team },
    onSessionEnded,
  }: { getToken: GetToken; me: { team: string | null }; onSessionEnded: () => void },
): WardenCall<T | Refused> {
  const ask = useCallback(() => askInTeam(getToken, team, read), [getToken, team, read]);
  return useWardenCall(ask, onSessionEnded);
}

/**
 * The last answer of `kind` a `useWardenCall` gave, so a page keeps it on screen when a refresh is refused: `last` is
 * the call's answer while it is of `kind`, else the one before it; nothing while the call shows loading, which drops
 * it (a retry from scratch, a new `call`). `kept` says `last` is an answer from before the call's own result (a
 * refused refresh). Its `setResult` changes the call's result and the kept answer alike, so a write shown at once
 * stays shown under a refused refresh.
 */
export function useLastAnswer<T extends { kind: string }, K extends T["kind"]>(
  call: Pick<WardenCall<T>, "result" | "setResult">,
  kind: K,
): {
  last: Extract<T, { kind: K }> | null;
  kept: boolean;
  setResult: WardenCall<T>["setResult"];
} {
  type Answer = Extract<T, { kind: K }>;
  const { result, setResult } = call;
  const [saved, setSaved] = useState<Answer | null>(null);
  const isAnswer = useCallback(
    (answer: T | "loading"): answer is Answer => answer !== "loading" && answer.kind === kind,
    [kind],
  );
  const last = result === "loading" ? null : isAnswer(result) ? result : saved;
  if (last !== saved) setSaved(last);
  const setBoth = useCallback(
    (update: (old: T | "loading") => T | "loading") => {
      setResult(update);
      setSaved((old) => {
        if (old === null) return null;
        const changed = update(old);
        return isAnswer(changed) ? changed : null;
      });
    },
    [setResult, isAnswer],
  );
  return { last, kept: last !== null && last !== result, setResult: setBoth };
}

/**
 * A ref to `first`'s element while it's on screen, else `second`'s: a Retry's focus fallback (`useRetryFocus`) where
 * what an answer leaves in Retry's place varies. People's table, else its line saying no one is in it; the Devices
 * table, else its section's fallback; Setup's install link or "Sign in with GitHub", else the heading Retry sits under
 * (#1041).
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

/**
 * A card's Retry for a `useWardenCall`: it keeps the refusal on screen while it asks again, busy until a new answer
 * replaces it. Busy is `aria-disabled`, not `disabled`, so focus stays on the button (a browser drops it from a
 * disabled button to <body>, #695), and a second press asks nothing more. Once a pressed Retry is answered, focus that
 * would sit on <body> (an answer took Retry's place) goes to Retry when it shows again, else to `fallbackRef`: the
 * caller's `fallback` when it names its own element (People's table, #714), else a ref the hook makes for the card's
 * heading. Focus the person moved elsewhere stays there, and a new `call`'s answer (a new focus or Team) moves none.
 */
export function useRetryFocus<
  T extends { kind: string },
  E extends HTMLElement = HTMLHeadingElement,
>(call: unknown, result: T | "loading", refresh: () => void, fallback?: RefObject<E | null>) {
  const [retriedOn, setRetriedOn] = useState<T | null>(null);
  const retryBusy = retriedOn !== null && retriedOn === result;
  // The ask a pressed Retry is waiting on.
  const retriedFor = useRef<unknown>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const ownRef = useRef<E>(null);
  const fallbackRef = fallback ?? ownRef;
  const retry = () => {
    if (result === "loading" || retryBusy) return;
    setRetriedOn(result);
    retriedFor.current = call;
    refresh();
  };
  // A layout effect, so focus moves in the commit that removes Retry, with no moment on <body> between.
  useLayoutEffect(() => {
    if (result === "loading" || retryBusy) return;
    const pressed = retriedFor.current === call;
    retriedFor.current = null;
    if (!pressed || result.kind === "session-ended" || !focusIsFree(null)) return;
    (retryRef.current ?? fallbackRef.current)?.focus();
  }, [result, retryBusy, call, fallbackRef]);
  return { retry, retryBusy, retryRef, fallbackRef };
}

/** A `useRetryFocus`'s Retry, as `CallRefused` and a Retry's own component take it. */
export type RetryFocus = ReturnType<typeof useRetryFocus>;

/** The words `CallRefused` says with Retry for `kind`: the call's own in `retryable`, or not answering's; else none. */
function retryWordsFor(
  kind: string,
  retryable: Partial<Record<string, string>> | undefined,
): string | undefined {
  return (
    retryable?.[kind] ?? (kind === "not-answering" ? "Warden's server isn't answering" : undefined)
  );
}

/** Whether `CallRefused` shows a line for `kind` with this `retryable`: its Retry, or too many attempts' wait (#793). */
export function callRefusalShown(
  kind: string,
  retryable?: Partial<Record<string, string>>,
): boolean {
  return retryWordsFor(kind, retryable) !== undefined || kind === "too-many-attempts";
}

/**
 * What a call shows when the server isn't answering, or for a call's own answer named in `retryable` (in its words),
 * each with Retry; or when it refuses too many sign-in attempts; else nothing.
 */
export function CallRefused({
  retry,
  ...props
}: {
  result: { kind: string; retryAfter?: number | null };
  /** The call's own answers worth a Retry, each with the words said for it: "not-answering" here replaces the page's. */
  retryable?: Partial<Record<string, string>>;
  /** Retry's accessible name, where another Retry on the page would share "Retry". */
  retryName?: string;
} & (
  | { onRetry: () => void; retry?: never }
  | {
      /** A `useRetryFocus`'s Retry: it asks again, its button stays, busy while its ask runs. */
      retry: RetryFocus;
      onRetry?: never;
    }
)) {
  const onRetry = retry?.retry ?? props.onRetry;
  const retryWords = retryWordsFor(props.result.kind, props.retryable);
  if (retryWords !== undefined) {
    return (
      <>
        <p className="notice" role="alert">
          {retryWords}
        </p>
        <button
          ref={retry?.retryRef}
          type="button"
          className="primary"
          aria-label={props.retryName}
          aria-busy={retry?.retryBusy || undefined}
          aria-disabled={retry?.retryBusy || undefined}
          onClick={onRetry}
        >
          Retry
        </button>
      </>
    );
  }
  if (props.result.kind === "too-many-attempts") {
    return (
      <p className="notice" role="alert">
        {tryAgainIn(props.result.retryAfter ?? null)}
      </p>
    );
  }
  return null;
}

/** What a Team's call shows when the session has no Team (403), the Organization has no Team row (409), or Warden
 * won't create their Team as they aren't on its Team creators list (`/api/me`'s 409, #723); else nothing. */
export function TeamRefused(props: { result: { kind: string } }) {
  if (props.result.kind === "no-team") {
    return (
      <p className="notice" role="alert">
        {CHOOSE_A_TEAM}
      </p>
    );
  }
  if (props.result.kind === "team-not-opened") {
    return (
      <p className="notice" role="alert">
        {TEAM_NOT_OPENED}
      </p>
    );
  }
  if (props.result.kind === "not-a-team-creator") {
    return (
      <p className="notice" role="alert">
        {INVITE_ONLY}
      </p>
    );
  }
  return null;
}
