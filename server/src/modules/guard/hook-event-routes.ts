// The hook endpoint (spec #225, slice 1, #183): `POST /api/hook/events` takes each event Claude Code's managed hook
// posts, with the Team's hook token, and stores what the Team's Privacy tier keeps of it, redacted (#184), under the
// developer's pseudonym. Mounted by the app through `moduleRoutes` (ADR 0005), with no session sign-in: the hook token is the only
// credential, and the Team comes from it alone, never from the body or another header (story 15, threat H2).
// A stored SessionEnd starts the Judge run for its session (story 9, #444).
// On the Device API (Guard Local spec #562, #913): `POST /api/v1/device/events` takes the same events from `guard-local
// hook` on the Device token, under the pseudonym of the Device's person's link, through the same store step and the
// same per-Team limit. The HTTP route then stands aside for that person, and for each laptop user their Devices'
// logins sent that no other person holds (#917): those events come through a Device.
// The endpoint writes one line of its own (threat H7): a Judge run that couldn't be started, with the Team and the
// error only. Otherwise the app's request line is the only line, and no line holds a body, token, developer or
// session id.
import { DeviceAgentEventBody, SafeAgentsCheckEvent } from "@warden/contracts";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv, MountRoutes } from "../../app.ts";
import { createAttemptLimit } from "../../attempt-limit.ts";
import { boundedBody, TOO_LARGE } from "../../bounded-body.ts";
import { setNewest } from "../../capped-map.ts";
import type { Logger } from "../../log.ts";
import type { Members } from "../../members.ts";
import { refusedBody } from "../../refused-body.ts";
import type { JudgeJobStarter } from "../../scans.ts";
import { createSignInLimit, requestAddress } from "../../sign-in-limit.ts";
import type { AgentSessions } from "./agent-sessions.ts";
import { badToken, noLaptopProfile, type RequireDevice } from "./device-routes.ts";
import type { Devices } from "./devices.ts";
import type { HookSettings } from "./hook-settings.ts";
import { HOOK_EVENTS, HOOK_EVENTS_PATH } from "./managed-settings.ts";
import { developerOf, pseudonym } from "./pseudonym.ts";
import { redactEvent } from "./redact-event.ts";
import { filterToTier, SAFEAGENTS_CHECK } from "./tier-filter.ts";

/** Refused hook tokens an address may send in a minute; the next is held back for the rest of it (threat H1). */
export const HOOK_REFUSALS_PER_MINUTE = 20;

/** Events a Team may send in a minute, on both routes together, counted per server instance; the next is refused (threat H6). */
export const HOOK_EVENTS_PER_MINUTE = 600;

/** The largest body read; a longer one answers 413 (threat H6). */
export const HOOK_BODY_LIMIT_BYTES = 1024 * 1024;

/** The Device API's events route, under `/api/v1` (#913). */
export const DEVICE_EVENTS_PATH = "/api/v1/device/events";

const MINUTE_MS = 60_000;

/** The most sessions whose refused events are kept in memory; past it, the oldest is forgotten. */
const MAX_REFUSED_SESSIONS = 10_000;

/**
 * The only events stored: the ones the managed-settings block sends at any tier, and SessionStart, which the block
 * leaves out (Claude Code skips an `http` hook for it, #465) but an older block or a command hook may still send.
 */
const STORED_EVENTS: ReadonlySet<string> = new Set([...HOOK_EVENTS, "SessionStart"]);

/**
 * What the endpoint reads of an event before the tier filter: its session and its name, as the Device API has it, but
 * any name, SafeAgentsCheck too. The contract's hook event leaves that name to `SafeAgentsCheckEvent`, which
 * `readEvent` checks next on the route that takes it; the hook route answers 204 to it, as to any name it doesn't store.
 */
const EventShape = DeviceAgentEventBody.extend({ hook_event_name: z.string() });

/** The body as a JSON object, or undefined when it isn't one. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Each session's events refused for its Team's limit since its last stored one, in this instance's memory, so a flood
 * of refusals writes nothing to the database. Kept in the order sessions were first counted, so the first is oldest.
 */
function createRefusedCounts() {
  const counts = new Map<string, number>();
  const keyOf = (team: string, session: string) => `${team}\u0000${session}`;
  return {
    /** Counts `n` refusals on the session. */
    add(team: string, session: string, n = 1) {
      const key = keyOf(team, session);
      const count = counts.get(key);
      if (count !== undefined) counts.set(key, count + n);
      else setNewest(counts, key, n, MAX_REFUSED_SESSIONS);
    },
    /** The session's refusals, forgotten here: the caller stores them, or adds them back when it can't. */
    take(team: string, session: string): number {
      const key = keyOf(team, session);
      const count = counts.get(key) ?? 0;
      counts.delete(key);
      return count;
    },
  };
}

/** A refusal: `{ error }`, with a Device API `code` when given (a `DeviceApiError` on the Device route). */
const error = (
  c: Context<AppEnv>,
  message: string,
  status: 400 | 401 | 413 | 429 | 503,
  code?: string,
) => c.json({ error: message, ...(code === undefined ? {} : { code }) }, status);

/** How one route receives an event, past its credential: everything else is the one store step's. */
type Receiving = {
  /** The 429's Device API code, when the route is on the Device API. */
  heldCode?: string;
  /** True when the route can't store here: answered 503 once the body is read within its limit. */
  unready?: boolean;
  /** True when UserPromptSubmit is stored only at the `content` tier, as the managed block sends it only then. */
  promptsAtContentOnly: boolean;
  /** True when the route stores a SafeAgents check, each one checked against `SafeAgentsCheckEvent` (#1068). */
  takesSafeAgentsChecks?: boolean;
  /** The pseudonym the event is stored under, or null for none. */
  developer: () => Promise<string | null>;
  /** The person the credential names, whom the session's Judge runs are charged to (#1710): a Device's; none for a hook token. */
  person?: string;
  /** True when the event's developer is another route's to store: answered 204, stored nothing. */
  standsAside?: () => Promise<boolean>;
};

/** Whether the route stores an event of `name` only at the `content` tier: UserPromptSubmit, where the route takes it
 * only there. */
const contentOnly = (name: string, { promptsAtContentOnly }: Receiving) =>
  promptsAtContentOnly && name === "UserPromptSubmit";

/** What the store step reads of a body: the event it stores, one it doesn't (answered 204), or the 400's words. */
type EventRead =
  | { kind: "stored"; sessionId: string; name: string }
  | { kind: "skipped" }
  | { kind: "refused"; words: string };

/**
 * Reads `event` as the route takes it: its session and name, then, for a SafeAgents check on a route that takes them,
 * the whole check, so a malformed one is refused before anything is stored. An event the route doesn't store is
 * skipped, whatever else it holds.
 */
function readEvent(event: unknown, { takesSafeAgentsChecks = false }: Receiving): EventRead {
  const shape = EventShape.safeParse(event);
  if (!shape.success) return { kind: "refused", words: refusedBody(shape.error) };
  const { session_id: sessionId, hook_event_name: name } = shape.data;
  if (name === SAFEAGENTS_CHECK && takesSafeAgentsChecks) {
    const check = SafeAgentsCheckEvent.safeParse(event);
    return check.success
      ? { kind: "stored", sessionId, name }
      : { kind: "refused", words: refusedBody(check.error) };
  }
  return STORED_EVENTS.has(name) ? { kind: "stored", sessionId, name } : { kind: "skipped" };
}

/**
 * What `POST /api/v1/device/events` takes beyond the store step (#913): the Device token check every Device API route
 * shares, the Device's read with its person's profile, and the person's link, read through the members module.
 */
export type DeviceEvents = {
  requireDevice: RequireDevice;
  devices: Pick<Devices, "read" | "coversPseudonym">;
  pseudonymLink: Members["pseudonymLink"];
};

export function hookEventRoutes({
  hookSettings,
  agentSessions,
  pseudonymKey,
  behindCloudRun,
  startJudgeJob,
  logger,
  now = Date.now,
  eventsPerMinute = HOOK_EVENTS_PER_MINUTE,
  device,
}: {
  hookSettings: HookSettings;
  agentSessions: AgentSessions;
  /** The Warden pseudonym key (`WARDEN_PSEUDONYM_KEY`); without it the HTTP route answers 503. */
  pseudonymKey?: Buffer;
  behindCloudRun: boolean;
  /** Starts the Judge run for a stored SessionEnd; without it, a SessionEnd is stored and starts nothing. */
  startJudgeJob?: JudgeJobStarter;
  /** Where a Judge run that couldn't be started is written: the endpoint's one line of its own. */
  logger: Logger;
  /** The limits' clock, in milliseconds: a test moves it. */
  now?: () => number;
  /** The Team's events a minute, `HOOK_EVENTS_PER_MINUTE` unless a test sets a smaller one to reach it quickly. */
  eventsPerMinute?: number;
  /**
   * With it, `POST /api/v1/device/events` is mounted, and the HTTP route stands aside for a person it covers
   * (`Devices.coversPseudonym`). Without it, only the HTTP route, as before the Device API.
   */
  device?: DeviceEvents;
}): MountRoutes {
  // Each kept in this instance's memory: each Cloud Run instance counts on its own (as threat A5 accepts for sign-in).
  // Refused hook tokens are counted as `signIn` counts failed session tokens, with a count of their own.
  const refusedTokens = createSignInLimit({
    max: HOOK_REFUSALS_PER_MINUTE,
    windowMs: MINUTE_MS,
    now,
  });
  const teamEvents = createAttemptLimit({ max: eventsPerMinute, windowMs: MINUTE_MS, now });
  const refused = createRefusedCounts();

  /** The Team the request's hook token names, or the answer that refuses it: 429 held back, 401 for a bad token. */
  async function teamOf(c: Context<AppEnv>): Promise<string | Response> {
    const address = requestAddress(c, behindCloudRun);
    // Held back, the token reaches no database. Only the Authorization header, never a query string.
    const checked = await refusedTokens.check(address, c.req.header("Authorization"), (token) =>
      hookSettings.teamFor(token),
    );
    if ("heldFor" in checked) {
      c.header("Retry-After", String(checked.heldFor));
      return error(c, "Too many refused hook tokens", 429);
    }
    if ("refused" in checked) return error(c, "Not a valid hook token", 401);
    return checked.found;
  }

  /**
   * The one store step both routes take an event through, once their credential gave its Team: the Team's limit, the
   * body's size and shape, the stored events, the Privacy tier filter, redaction, the refused-event count, and the
   * Judge start on SessionEnd. Answers 204 for an event stored or not stored, or the refusal. An event the route leaves
   * out at the Team's tier, or one that stands aside for another route, gives its place under the limit back.
   */
  async function receive(
    c: Context<AppEnv>,
    team: string,
    receiving: Receiving,
  ): Promise<Response> {
    const { heldCode, unready = false, developer, person, standsAside } = receiving;
    const retryAfter = teamEvents.attempt(team);
    if (retryAfter !== undefined) {
      // Counted on its session when, read within the size limit, it's an event that would have been stored. The tier is
      // read only for an event the route takes at `content` only, and the stand-aside only where the route has one (the
      // HTTP route, given a developer): that read keeps a Device person's lost event from being counted twice.
      const body = await boundedBody(c, HOOK_BODY_LIMIT_BYTES);
      const read = readEvent(body === TOO_LARGE ? undefined : jsonObject(body), receiving);
      if (
        read.kind === "stored" &&
        !(
          contentOnly(read.name, receiving) && (await hookSettings.privacyTier(team)) !== "content"
        ) &&
        !(standsAside !== undefined && (await standsAside()))
      ) {
        refused.add(team, read.sessionId);
      }
      c.header("Retry-After", String(retryAfter));
      return error(c, "Too many hook events", 429, heldCode);
    }

    const body = await boundedBody(c, HOOK_BODY_LIMIT_BYTES);
    if (body === TOO_LARGE) return error(c, "The event is over 1 MiB", 413);
    if (unready) return error(c, "The hook isn't set up here", 503);

    const event = jsonObject(body);
    if (event === undefined) return error(c, "The body isn't a JSON object", 400);
    const read = readEvent(event, receiving);
    if (read.kind === "refused") return error(c, read.words, 400);
    if (read.kind === "skipped") return c.body(null, 204);
    const { sessionId, name } = read;

    const { privacyTier } = await hookSettings.read(team);
    if (
      (contentOnly(name, receiving) && privacyTier !== "content") ||
      (standsAside !== undefined && (await standsAside()))
    ) {
      teamEvents.takeBack(team);
      return c.body(null, 204);
    }
    const storedUnder = await developer();
    const fields = redactEvent(filterToTier(event, privacyTier));
    const refusedEvents = refused.take(team, sessionId);
    try {
      await agentSessions.store(team, {
        sessionId,
        name,
        tool: typeof fields.tool_name === "string" ? fields.tool_name : null,
        fields,
        developer: storedUnder,
        ...(person === undefined ? {} : { person }),
        ended: name === "SessionEnd",
        refusedEvents,
      });
    } catch (thrown) {
      // Not stored, so the refusals wait for the session's next event.
      if (refusedEvents > 0) refused.add(team, sessionId, refusedEvents);
      throw thrown;
    }
    if (name === "SessionEnd" && startJudgeJob !== undefined) {
      // Awaited, not fired and forgotten: Cloud Run may throttle the instance's CPU once the answer is sent.
      try {
        await startJudgeJob({ sessionId, team });
      } catch (error) {
        // The event is stored, so the answer stays 204 and the sweep picks the session up. The endpoint's one line
        // of its own: the Team and the error, never the session id, the body or the developer (threat H7).
        logger.warn("The Judge run couldn't be started for an ended Agent session", {
          team,
          error,
        });
      }
    }
    return c.body(null, 204);
  }

  return (app) => {
    app.post(HOOK_EVENTS_PATH, async (c) => {
      const team = await teamOf(c);
      if (team instanceof Response) return team;
      const name = developerOf(c.req.header("X-Warden-Developer"));
      const developer =
        name === undefined || pseudonymKey === undefined
          ? null
          : pseudonym(pseudonymKey, team, name);
      return receive(c, team, {
        unready: pseudonymKey === undefined,
        promptsAtContentOnly: false,
        developer: async () => developer,
        // A laptop user whose events come through a Device (their person's link, or the name a Device's login sent that
        // nobody holds): the managed block, which they can't turn off, stores none.
        standsAside: async () =>
          developer !== null &&
          device !== undefined &&
          (await device.devices.coversPseudonym(team, developer)),
      });
    });

    if (device === undefined) return;

    // The Team and the person are always the token's, never the body's or a header's: `X-Warden-Developer` is unread.
    app.post(DEVICE_EVENTS_PATH, async (c) => {
      const token = await device.requireDevice(c);
      if (token instanceof Response) return token;
      const read = await device.devices.read(token);
      if (read.kind === "no_device") return badToken(c);
      if (read.kind === "no_profile") return noLaptopProfile(c);
      const { team, userId } = read.device;
      return receive(c, team, {
        heldCode: "rate_limited",
        promptsAtContentOnly: true,
        takesSafeAgentsChecks: true,
        // Verified or typed; none (no user name sent, or a claim pending) stores null, filled in on a later event.
        developer: async () => (await device.pseudonymLink(team, userId))?.pseudonym ?? null,
        person: userId,
      });
    });
  };
}
