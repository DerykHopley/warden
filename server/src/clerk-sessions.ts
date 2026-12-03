// Which Clerk session task a pending session waits on (#939), read from Clerk's Backend API: `GET /v1/sessions/<id>`
// answers the Session with its `tasks` (BAPI 2026-05-12's `Session` schema, a list of `{ key }`). The installed
// @clerk/backend 3.32.0 can't be used for it: its `sessions.getSession` builds a `Session` that drops `tasks`. So it's
// one plain call, with the secret key and the API version that SDK pins, made through `fetch` at call time (where the
// browser tests' Clerk fake answers it).
import { z } from "zod";
import { callJson, type Fetch } from "./http-call.ts";
import { CLERK_TIMEOUT_MS } from "./members.ts";
import { ClerkRefusedLookup, ClerkSessionEnded, type SessionTasks } from "./team-creation.ts";

/** The Backend API version @clerk/backend 3.32.0 sends (`SUPPORTED_BAPI_VERSION`), whose Session lists its tasks. */
const CLERK_API_VERSION = "2026-05-12";

/** The part of Clerk's Session read here: its tasks, the first the current one, as clerk-js reads `currentTask`. */
const SessionWithTasks = z.object({ tasks: z.array(z.object({ key: z.string() })).nullish() });

/**
 * A pending session's current task's key (`choose-organization`, `setup-mfa`, `reset-password`), or undefined when
 * Clerk lists none or answers a Session it can't read. It throws ClerkSessionEnded when Clerk holds no such session (its
 * 404), ClerkRefusedLookup on any other refusal, and CallFailed when the call fails, times out or the caller's signal
 * stops it; each names the status at most, never the secret key.
 */
export function clerkSessionTasks({
  secretKey,
  apiUrl = "https://api.clerk.com",
  fetch = (url, init) => globalThis.fetch(url, init),
  timeoutMs = CLERK_TIMEOUT_MS,
}: {
  secretKey: string;
  /** Clerk's Backend API; only tests point it elsewhere. */
  apiUrl?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): SessionTasks {
  return {
    currentTask: async (sessionId, signal) => {
      const answer = await callJson(fetch, {
        step: "Clerk's session lookup",
        url: `${apiUrl}/v1/sessions/${encodeURIComponent(sessionId)}`,
        init: {
          method: "GET",
          headers: { Authorization: `Bearer ${secretKey}`, "Clerk-API-Version": CLERK_API_VERSION },
        },
        timeoutMs,
        signal,
      });
      if (answer.status === 404) throw new ClerkSessionEnded();
      if (!answer.ok) throw new ClerkRefusedLookup(answer.status);
      const session = SessionWithTasks.safeParse(answer.body);
      return session.success ? session.data.tasks?.[0]?.key : undefined;
    },
  };
}
