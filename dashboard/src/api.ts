// One call to Warden's server with the person's Clerk session token, and the answers every route shares:
// the session ended, too many sign-in attempts, or no answer at all. Each route's module reads the rest.

export type Refused =
  | { kind: "session-ended" }
  /** 429: too many failed sign-ins from this address; seconds to wait, when the server said. */
  | { kind: "too-many-attempts"; retryAfter: number | null }
  | { kind: "not-answering" };

/** 403 and 409 on a Team's call, read as every page reads them. */
export type TeamRefusal = { kind: "no-team" } | { kind: "team-not-opened" };

export type GetToken = () => Promise<string | null>;

/** The sign-in check's 429 words (the server's `signIn`), which any call can get before its route answers. */
export const SIGN_IN_LIMIT_WORDS = "Too many sign-in attempts";

/** A 429's Retry-After in whole seconds, or null when it says none. */
export function retryAfterOf(res: Response): number | null {
  const seconds = Number(res.headers.get("Retry-After"));
  return Number.isInteger(seconds) && seconds > 0 ? seconds : null;
}

/**
 * `ownLimit`: the route has a 429 of its own, so a 429 comes back as the Response, for the route's module to tell it
 * from the sign-in check's (`SIGN_IN_LIMIT_WORDS`, or by its body; `retryAfterOf` reads the wait).
 * `signal`: aborting it stops the request and its body (an aborted request answers as not answering).
 */
export async function callWarden(
  getToken: GetToken,
  path: string,
  {
    method = "GET",
    body,
    ownLimit = false,
    signal,
  }: {
    method?: string;
    body?: unknown;
    ownLimit?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<Response | Refused> {
  let res: Response;
  try {
    // Offline, Clerk can't refresh the token either: that's not answering too, never a page stuck checking.
    const token = await getToken();
    if (token === null) return { kind: "session-ended" };
    const authorization = { Authorization: `Bearer ${token}` };
    res = await fetch(path, {
      ...(body === undefined
        ? { method, headers: authorization }
        : {
            method,
            headers: { ...authorization, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    return { kind: "not-answering" };
  }
  if (res.status === 401) return { kind: "session-ended" };
  if (res.status === 429 && !ownLimit) {
    return { kind: "too-many-attempts", retryAfter: retryAfterOf(res) };
  }
  return res;
}

/** What `parsed` reads a body with: a zod schema, or anything else that answers `safeParse` the same way. */
export type Schema<T> = {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false };
};

/** The body of a 2xx answer parsed by `schema`, or undefined for any other answer or a body that doesn't parse. */
export async function parsed<T>(res: Response, schema: Schema<T>): Promise<T | undefined> {
  if (!res.ok) return undefined;
  const body = schema.safeParse(await res.json().catch(() => null));
  return body.success ? body.data : undefined;
}

/** How often, and how far apart, a call is asked again when it answers about another Team than the active one. */
const TEAM_MISMATCH_RETRIES = 3;
const TEAM_MISMATCH_DELAY_MS = 250;

/**
 * Asks `ask` until its answer is about `team`. Clerk can still hand out a token for the Organization just left, so an
 * answer about another Team is asked again a few times, then counts as not answering: one Team's data never shows
 * beside another's. `aboutTeam` reads an answer's Team; undefined means the answer isn't about one (a refusal), and
 * it's returned as it is. An aborted `signal` stops the asking, during the wait between asks too.
 */
export async function askAboutTeam<T extends { kind: string }>(
  ask: () => Promise<T>,
  aboutTeam: (answer: T) => string | null | undefined,
  team: string | null,
  signal: AbortSignal,
): Promise<T | { kind: "not-answering" }> {
  for (let tries = 1; ; tries++) {
    const answer = await ask();
    const answeredAbout = aboutTeam(answer);
    if (answeredAbout === undefined || answeredAbout === team) return answer;
    if (tries > TEAM_MISMATCH_RETRIES || signal.aborted) return { kind: "not-answering" };
    await waitOrAbort(TEAM_MISMATCH_DELAY_MS, signal);
    if (signal.aborted) return { kind: "not-answering" };
  }
}

/** Waits `ms`, or less when `signal` is aborted during the wait: an abort ends it there (#1410). */
function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * A 409 from any route: the person's Organization has no Team row, as it wasn't created on Warden (#859). Only
 * `POST /api/teams` creates a Team, so waiting changes nothing and the line never says to try again. It gives the
 * ways out instead: the person may already have another Team, or make one, or be invited to someone else's (#966).
 */
export const TEAM_NOT_OPENED_WAYS_OUT =
  "Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.";

export const TEAM_NOT_OPENED = `This Team wasn't set up on Warden. ${TEAM_NOT_OPENED_WAYS_OUT}`;

/** `/api/me`'s 409 `not_a_team_creator`: the person's Team has no Warden Team, and they may not create one (#723). */
export const INVITE_ONLY = "Warden is invite-only. Ask your Admin for an invitation.";

/** A 403 for a session with no Team: its active Organization went away, or Clerk no longer lists the person in it. */
export const CHOOSE_A_TEAM = "Choose a Team first, from the switcher above.";

/** A change's line when the server gave no answer and nothing was changed. */
export const NOT_ANSWERING = "Warden's server isn't answering. Try again.";

/**
 * A 429's words: what was done too often (sign-in attempts unless told, as `callWarden` reads every 429 alike), and
 * how long to wait.
 */
export const tryAgainIn = (retryAfter: number | null, tooOften = "sign-in attempts") =>
  `Too many ${tooOften}. Try again in ${waitWords(retryAfter)}.`;

/** A wait in words: seconds up to 59, then whole minutes rounded up, so nobody is told to come back too soon. */
function waitWords(retryAfter: number | null): string {
  if (retryAfter === null) return "a minute";
  if (retryAfter < 60) return `${retryAfter} seconds`;
  const minutes = Math.ceil(retryAfter / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** The server's words as one sentence: ending with a full stop, once. */
export const sentence = (words: string) => `${words.trim().replace(/[.!?]$/, "")}.`;

/** A refusal's `error`: the server's words for it, or null when its body has none. */
export async function serverError(res: Response): Promise<string | null> {
  const body: unknown = await res.json().catch(() => null);
  const error =
    typeof body === "object" && body !== null ? (body as { error?: unknown }).error : null;
  return typeof error === "string" && error.trim() !== "" ? error : null;
}
