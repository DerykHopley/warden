// A Device's Agent events (Guard Local spec #562, slice 14a, #913; story 12's server half): `POST
// /api/v1/device/events` takes one Claude Code hook event on the Device token and stores it in the token's Team under
// the pseudonym of its person's link, through the hook endpoint's one store step, so the Privacy tier, redaction, the
// Judge start and the per-Team limit are the HTTP route's. `POST /api/hook/events` stands aside for a person whose
// events come through their Device. Over HTTP against Postgres, wired as index.ts wires the routes, each case with a
// Team and an app (so limits) of its own.
import { MeSessionsBody, type PrivacyTier, type Role } from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import {
  type ClerkOrganizations,
  createMembers,
  linkVerified,
  type Members,
} from "../src/members.ts";
import {
  createAgentSessions,
  type AgentSessionTables,
} from "../src/modules/guard/agent-sessions.ts";
import {
  createRequireDevice,
  deviceRoutes,
  NO_LAPTOP_PROFILE,
} from "../src/modules/guard/device-routes.ts";
import { createDevices, type DeviceTables } from "../src/modules/guard/devices.ts";
import { HOOK_BODY_LIMIT_BYTES, hookEventRoutes } from "../src/modules/guard/hook-event-routes.ts";
import { createHookSettings, type HookSettings } from "../src/modules/guard/hook-settings.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { HOOK_EVENTS_PATH } from "../src/modules/guard/managed-settings.ts";
import { pseudonym, pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { agentSessionRoutes } from "../src/modules/guard/session-routes.ts";
import type { JudgeJobStarter } from "../src/scans.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ALICE,
  BOB,
  CAROL,
  codeOf,
  type DeviceSuite,
  issued,
  ORG_A,
  PSEUDONYM_KEY,
  pseudonymIn,
  teamWithProfile,
} from "./device-fixtures.ts";
import { ADMIN, call, noClerk, takeAway, testApp, testKey } from "./helpers.ts";
import { randomBytes, randomUUID } from "node:crypto";

let pool: pg.Pool;
let withTeam: WithTeam;
let suite: DeviceSuite;
let hookSettings: HookSettings;

beforeAll(async () => {
  const { privateKey: key, publicPem } = await testKey();
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  suite = { key, publicPem, withTeam };
  hookSettings = createHookSettings({ withTeam });
});

afterAll(async () => {
  await pool.end();
});

/** A Judge starter that records each start. */
function fakeJudge() {
  const calls: { sessionId: string; team: string }[] = [];
  const start: JudgeJobStarter = async (input) => {
    calls.push(input);
  };
  return { calls, start };
}

/**
 * The Team's events a minute in this file's app: small, so a case reaches the limit in a few events, though above
 * what any other case sends. The real number (`HOOK_EVENTS_PER_MINUTE`) is pinned in hook-events-api.test.ts.
 */
const EVENTS_PER_MINUTE = 10;

/**
 * The app wired as index.ts wires these routes, on one test clock: device-code login and the Device API on one
 * Device token check, the hook endpoint's routes with that check and the person's link read, and a person's own
 * sessions. Laptop user names give pseudonyms under `PSEUDONYM_KEY`, the hook endpoint's key too. The per-Team limit
 * is `EVENTS_PER_MINUTE`.
 */
function eventsApp({ startJudgeJob }: { startJudgeJob?: JudgeJobStarter } = {}) {
  const clock = { at: Date.parse("2026-12-01T09:00:00Z") };
  const now = () => clock.at;
  const logger = createLogger(() => {});
  const clerk: ClerkOrganizations = {
    ...noClerk,
    memberIds: async () => [ADMIN, ALICE, BOB, CAROL],
  };
  const members = createMembers({ withTeam, clerkOrganizations: clerk, logger });
  const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
  const devices = createDevices({ withTeam, now, linkVerified, findings });
  const requireDevice = createRequireDevice({ devices, members, behindCloudRun: true, now });
  const agentSessions = createAgentSessions({ withTeam });
  const pseudonymOf = pseudonymOfUserName(PSEUDONYM_KEY);
  const { app } = testApp({
    publicPem: suite.publicPem,
    withTeam,
    members,
    pseudonymOf,
    moduleRoutes: [
      deviceRoutes({
        devices,
        members,
        findings,
        behindCloudRun: true,
        now,
        pseudonymOf,
        requireDevice,
        profileSecretsKey: undefined,
        logger,
      }),
      hookEventRoutes({
        hookSettings,
        agentSessions,
        pseudonymKey: PSEUDONYM_KEY,
        behindCloudRun: true,
        startJudgeJob,
        logger,
        now,
        eventsPerMinute: EVENTS_PER_MINUTE,
        device: { requireDevice, devices, pseudonymLink: members.pseudonymLink },
      }),
      agentSessionRoutes({ findings, agentSessions, members, devices }),
    ],
  });
  return { app, clock, members };
}

type EventsApp = ReturnType<typeof eventsApp>;
type App = EventsApp["app"];

/** A session id no other case uses. */
const newSession = () => `sess-${randomUUID()}`;

/** An event of Claude Code's shape. */
const event = (session: string, name: string, extra: Record<string, unknown> = {}) => ({
  session_id: session,
  hook_event_name: name,
  ...extra,
});

/** A post: `body` as JSON, or as it is when a string; `token` as the bearer unless null. */
async function post(
  app: App,
  path: string,
  {
    token,
    body,
    headers = {},
  }: { token: string | null; body: unknown; headers?: Record<string, string> },
) {
  const res = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.9",
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
}

/** An event on the Device token. */
const sendOnDevice = (
  app: App,
  token: string | null,
  body: unknown,
  headers?: Record<string, string>,
) => post(app, "/api/v1/device/events", { token, body, headers });

/** An event on the Team's hook token, as the managed HTTP hook sends it, for laptop user `developer`. */
const sendOnHook = (app: App, token: string, body: unknown, developer: string) =>
  post(app, HOOK_EVENTS_PATH, { token, body, headers: { "X-Warden-Developer": developer } });

/** The Team's Agent sessions and events, read as that Team. */
const tables = (team: string) =>
  withTeam(team, async (tx) => {
    const db = tx.$extendTables<AgentSessionTables>();
    return {
      sessions: await db.selectFrom("agent_sessions").selectAll().orderBy("session_id").execute(),
      events: await db.selectFrom("agent_events").selectAll().orderBy("seq").execute(),
    };
  });

const nothingStored = { sessions: [], events: [] };

/** Expects the Team's one session to be `session`, stored under the pseudonym of the laptop user `userName`. */
async function expectStoredUnder(t: string, session: string, userName: string) {
  expect((await tables(t)).sessions.map((row) => [row.session_id, row.developer])).toEqual([
    [session, pseudonymIn(t, userName)],
  ]);
}

/** A Team where Alice holds a Laptop profile, at `tier` when given. */
async function team(tier?: PrivacyTier, others: Parameters<typeof teamWithProfile>[2] = []) {
  const t = await teamWithProfile(suite, [ORG_A], others);
  if (tier !== undefined) await hookSettings.setPrivacyTier(t, { tier, setBy: ADMIN });
  return t;
}

/** Alice's Device in `t`, linked to the laptop user `alice` unless `userName` is null. */
const alicesDevice = (
  app: App,
  clock: { at: number },
  t: string,
  userName: string | null = "alice",
) => issued(suite, app, clock, ALICE, t, "company", userName ?? undefined);

/**
 * Alice's two laptops in `t` (#917): a Device from a login as `alice`, then a second from a login as `ally`, which
 * moves her link to `ally`. The first Device's token.
 */
async function twoLaptops(app: App, clock: { at: number }, t: string) {
  const first = await alicesDevice(app, clock, t, "alice");
  const second = await alicesDevice(app, clock, t, "ally");
  expect([first.link, second.link]).toEqual(["verified", "verified"]);
  return first.device_token;
}

/** The Team's Devices' pseudonyms, read as that Team. */
const devicePseudonyms = (t: string) =>
  withTeam(t, (tx) =>
    tx.$extendTables<DeviceTables>().selectFrom("devices").select("pseudonym").execute(),
  ).then((rows) => rows.map((row) => row.pseudonym));

/** `as` types `userName` as their laptop user on Me: a typed link, made. */
async function typedLink(members: Members, t: string, as: string, userName: string) {
  const claimed = await members.claimPseudonym({
    team: t,
    userId: as,
    pseudonym: pseudonym(PSEUDONYM_KEY, t, userName),
  });
  expect(claimed.kind).toBe("linked");
}

describe("POST /api/v1/device/events: stored under the Device's person's link", () => {
  it("stores a PostToolUse in the token's Team under Alice's link, and Alice's own sessions list it", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token, link } = await alicesDevice(app, clock, t);
    expect(link).toBe("verified");
    const session = newSession();

    const res = await sendOnDevice(
      app,
      device_token,
      event(session, "PostToolUse", { tool_name: "Bash" }),
    );

    expect(res).toMatchObject({ status: 204, text: "" });
    await expectStoredUnder(t, session, "alice");
    const { events } = await tables(t);
    expect(events.map((row) => [row.name, row.tool])).toEqual([["PostToolUse", "Bash"]]);
    const mine = await call(app, suite.key, "GET", "/api/me/sessions", { as: ALICE, teamId: t });
    expect(mine.status).toBe(200);
    expect(MeSessionsBody.parse(mine.body).sessions.map((s) => s.session_id)).toEqual([session]);
  });

  it("stores a SessionStart with its source and model at the details tier", async () => {
    const t = await team("details");
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    const session = newSession();

    const res = await sendOnDevice(
      app,
      device_token,
      event(session, "SessionStart", { source: "startup", model: "claude-opus-5-5", cwd: "/w" }),
    );

    expect(res.status).toBe(204);
    const { events } = await tables(t);
    expect(events.map((row) => [row.name, row.fields])).toEqual([
      [
        "SessionStart",
        { hook_event_name: "SessionStart", source: "startup", model: "claude-opus-5-5", cwd: "/w" },
      ],
    ]);
  });

  it("starts the Judge run for a SessionEnd's session, as the HTTP route does", async () => {
    const t = await team();
    const judge = fakeJudge();
    const { app, clock } = eventsApp({ startJudgeJob: judge.start });
    const { device_token } = await alicesDevice(app, clock, t);
    const session = newSession();

    await sendOnDevice(app, device_token, event(session, "PostToolUse"));
    expect(judge.calls).toEqual([]);
    const res = await sendOnDevice(app, device_token, event(session, "SessionEnd"));

    expect(res.status).toBe(204);
    expect(judge.calls).toEqual([{ sessionId: session, team: t }]);
    const { sessions } = await tables(t);
    expect(sessions[0]?.ended_at).not.toBeNull();
  });

  it("takes the Team and the person from the token alone: a body's Team and a developer header change nothing", async () => {
    const t = await team();
    const other = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    const session = newSession();

    const res = await sendOnDevice(
      app,
      device_token,
      event(session, "PostToolUse", { team: other, team_id: other }),
      { "X-Warden-Developer": "bob" },
    );

    expect(res.status).toBe(204);
    expect(await tables(other)).toEqual(nothingStored);
    await expectStoredUnder(t, session, "alice");
  });

  it("stores no developer for a person with no link, and sets it on their next event once they're linked", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token, link } = await alicesDevice(app, clock, t, null);
    expect(link).toBe("none");
    const session = newSession();

    expect((await sendOnDevice(app, device_token, event(session, "PostToolUse"))).status).toBe(204);
    expect((await tables(t)).sessions.map((row) => row.developer)).toEqual([null]);

    // A second login sends the laptop user, which links Alice; the first Device's token still sends.
    expect((await alicesDevice(app, clock, t)).link).toBe("verified");
    expect((await sendOnDevice(app, device_token, event(session, "PostToolUse"))).status).toBe(204);

    const { sessions, events } = await tables(t);
    expect(sessions.map((row) => row.developer)).toEqual([pseudonymIn(t, "alice")]);
    expect(events).toHaveLength(2);
  });

  // Whom the session's Judge runs are charged to (#1710), with or without a link; the HTTP hook's token names nobody.
  it("keeps the Device's person on the session, linked or not, and none for an HTTP hook event", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t, null);
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const [onDevice, onHook] = [newSession(), newSession()];

    expect((await sendOnDevice(app, device_token, event(onDevice, "PostToolUse"))).status).toBe(
      204,
    );
    expect((await sendOnHook(app, hookToken, event(onHook, "PostToolUse"), "carol")).status).toBe(
      204,
    );

    const persons = new Map((await tables(t)).sessions.map((row) => [row.session_id, row.person]));
    expect(persons).toEqual(
      new Map([
        [onDevice, ALICE],
        [onHook, null],
      ]),
    );
  });
});

describe("POST /api/v1/device/events: refusals", () => {
  it("answers 401 bad_token for no token or an unknown one, storing nothing", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    const unknown = `${t}.${randomBytes(32).toString("base64url")}`;

    for (const token of [null, unknown, device_token.slice(0, -2)]) {
      const res = await sendOnDevice(app, token, event(newSession(), "PostToolUse"));
      expect(res.status).toBe(401);
      expect(codeOf(res)).toBe("bad_token");
    }
    expect(await tables(t)).toEqual(nothingStored);
  });

  it("answers 403 no_laptop_profile for a Device whose person has no Laptop profile, storing nothing", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");

    const res = await sendOnDevice(app, device_token, event(newSession(), "PostToolUse"));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: NO_LAPTOP_PROFILE, code: "no_laptop_profile" });
    expect(await tables(t)).toEqual(nothingStored);
  });

  it("answers 400 for a body that isn't a JSON object or lacks a valid session_id or hook_event_name, and 413 past 1 MiB", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);

    for (const body of [
      "not json",
      "[]",
      "null",
      { hook_event_name: "PostToolUse" },
      { session_id: "has spaces", hook_event_name: "PostToolUse" },
      { session_id: newSession() },
    ]) {
      expect((await sendOnDevice(app, device_token, body)).status).toBe(400);
    }
    const huge = JSON.stringify(
      event(newSession(), "PostToolUse", { tool_response: "x".repeat(HOOK_BODY_LIMIT_BYTES) }),
    );
    expect((await sendOnDevice(app, device_token, huge)).status).toBe(413);
    expect(await tables(t)).toEqual(nothingStored);
  });
});

/** A SafeAgents check of the contract's shape (#1068), flagged with a reason and one signal unless `extra` says else. */
const safeAgentsCheck = (session: string, extra: Record<string, unknown> = {}) =>
  event(session, "SafeAgentsCheck", {
    tool_name: "Bash",
    tool_use_id: "toolu_1",
    safeagents_check: "flagged",
    safeagents_reason: "atif-scan: secrets/aws-key",
    safeagents_signals: [
      { id: "secrets/aws-key", severity: "high", title: "An AWS key in the arguments" },
    ],
    ...extra,
  });

describe("POST /api/v1/device/events: a SafeAgents check (#1068)", () => {
  const metadata = {
    hook_event_name: "SafeAgentsCheck",
    tool_name: "Bash",
    tool_use_id: "toolu_1",
    safeagents_check: "flagged",
    safeagents_signals: [
      { id: "secrets/aws-key", severity: "high", title: "An AWS key in the arguments" },
    ],
  };

  it.each([
    ["metadata", metadata],
    ["details", { ...metadata, safeagents_reason: "atif-scan: secrets/aws-key" }],
    ["content", { ...metadata, safeagents_reason: "atif-scan: secrets/aws-key" }],
  ] as const)(
    "stores it under Alice's link at %s, the reason kept only past metadata",
    async (tier, fields) => {
      const t = await team(tier);
      const { app, clock } = eventsApp();
      const { device_token } = await alicesDevice(app, clock, t);
      const session = newSession();

      const res = await sendOnDevice(app, device_token, safeAgentsCheck(session));

      expect(res).toMatchObject({ status: 204, text: "" });
      await expectStoredUnder(t, session, "alice");
      const { events } = await tables(t);
      expect(events.map((row) => [row.name, row.tool, row.fields])).toEqual([
        ["SafeAgentsCheck", "Bash", fields],
      ]);
    },
  );

  it("stores a suspicious check with no reason and no tool_use_id", async () => {
    const t = await team("details");
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    const session = newSession();
    // Undefined, the field is left out of the JSON body.
    const noToolUse = safeAgentsCheck(session, {
      tool_use_id: undefined,
      safeagents_check: "suspicious",
      safeagents_reason: null,
    });

    expect((await sendOnDevice(app, device_token, noToolUse)).status).toBe(204);
    const { events } = await tables(t);
    expect(events.map((row) => row.fields)).toEqual([
      {
        hook_event_name: "SafeAgentsCheck",
        tool_name: "Bash",
        safeagents_check: "suspicious",
        safeagents_signals: metadata.safeagents_signals,
      },
    ]);
  });

  it.each([
    [
      "a check that's neither flagged nor suspicious",
      { safeagents_check: "passed" },
      'safeagents_check: isn\'t "flagged" or "suspicious"',
    ],
    [
      "a signal missing its id",
      { safeagents_signals: [{ severity: "high", title: "t" }] },
      "safeagents_signals.0.id: is missing",
    ],
    [
      "more than 20 signals",
      {
        safeagents_signals: Array.from({ length: 21 }, () => ({
          id: "i",
          severity: "low",
          title: "t",
        })),
      },
      "safeagents_signals: is over 20 items",
    ],
    [
      "a reason over 1,000 characters",
      { safeagents_reason: "r".repeat(1001) },
      "safeagents_reason: is over 1000 characters",
    ],
    ["no session_id", { session_id: undefined }, "session_id: is missing"],
  ])("answers 400 in the contract's words for %s, storing nothing", async (_name, extra, words) => {
    const t = await team("content");
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);

    const res = await sendOnDevice(app, device_token, safeAgentsCheck(newSession(), extra));

    expect([res.status, res.body]).toEqual([400, { error: words }]);
    expect(await tables(t)).toEqual(nothingStored);
  });

  it("counts a check refused for the Team's limit on its session, and a malformed one not at all", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    await sendAll(EVENTS_PER_MINUTE, () =>
      sendOnDevice(app, device_token, event(newSession(), "PreToolUse")),
    );
    const session = newSession();
    const malformed = newSession();

    const refused = await sendOnDevice(app, device_token, safeAgentsCheck(session));
    const refusedMalformed = await sendOnDevice(
      app,
      device_token,
      safeAgentsCheck(malformed, { safeagents_check: "passed" }),
    );
    clock.at += 60_000;
    const next = await Promise.all([
      sendOnDevice(app, device_token, event(session, "PostToolUse")),
      sendOnDevice(app, device_token, event(malformed, "PostToolUse")),
    ]);

    expect([refused.status, refusedMalformed.status, ...next.map((res) => res.status)]).toEqual([
      429, 429, 204, 204,
    ]);
    const { sessions } = await tables(t);
    expect(Object.fromEntries(sessions.map((row) => [row.session_id, row.refused_events]))).toEqual(
      { [session]: 1, [malformed]: 0 },
    );
  });
});

describe("POST /api/v1/device/events: UserPromptSubmit", () => {
  it.each([
    ["details", false],
    ["content", true],
  ] as const)("at %s, answers 204 and stores it: %s", async (tier, stored) => {
    const t = await team(tier);
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);

    const res = await sendOnDevice(
      app,
      device_token,
      event(newSession(), "UserPromptSubmit", { prompt: "make it pass" }),
    );

    expect(res).toMatchObject({ status: 204, text: "" });
    const { events } = await tables(t);
    expect(events.map((row) => row.name)).toEqual(stored ? ["UserPromptSubmit"] : []);
  });
});

describe("one per-Team limit across the Device route and the HTTP route", () => {
  it("answers the Team's event past its limit in a minute 429 on either route, counted on its session", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    const session = newSession();

    // Half the minute on each route, in events the endpoint takes but doesn't store.
    for (let sent = 0; sent < EVENTS_PER_MINUTE; sent += 2) {
      const pair = await Promise.all([
        sendOnDevice(app, device_token, event(newSession(), "PreToolUse")),
        sendOnHook(app, hookToken, event(newSession(), "PreToolUse"), "carol"),
      ]);
      expect(pair.map((res) => res.status)).toEqual([204, 204]);
    }
    clock.at += 10_000;
    const onDevice = await sendOnDevice(app, device_token, event(session, "PostToolUse"));
    const onHook = await sendOnHook(app, hookToken, event(newSession(), "PostToolUse"), "carol");
    const whileRefused = await tables(t);
    clock.at += 50_000;
    const next = await sendOnDevice(app, device_token, event(session, "PostToolUse"));

    expect([onDevice.status, onDevice.retryAfter, codeOf(onDevice)]).toEqual([
      429,
      "50",
      "rate_limited",
    ]);
    expect([onHook.status, onHook.retryAfter]).toEqual([429, "50"]);
    expect(whileRefused).toEqual(nothingStored);
    expect(next.status).toBe(204);
    const { sessions } = await tables(t);
    expect(sessions.map((row) => [row.session_id, row.refused_events])).toEqual([[session, 1]]);
  });
});

/** Sends `count` events with `send`, 20 at a time, each answered 204. */
async function sendAll(count: number, send: () => Promise<{ status: number }>) {
  for (let sent = 0; sent < count; sent += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, count - sent) }, send));
    expect(batch.map((res) => res.status)).toEqual(Array<number>(batch.length).fill(204));
  }
}

describe("the per-Team limit counts only events the store step would store from that route", () => {
  it("gives the Team's minute back for an HTTP event that stands aside for a Device", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    await sendAll(EVENTS_PER_MINUTE, () =>
      sendOnHook(app, hookToken, event(newSession(), "PostToolUse"), "alice"),
    );
    const session = newSession();

    const res = await sendOnDevice(app, device_token, event(session, "PostToolUse"));

    expect(res.status).toBe(204);
    expect((await tables(t)).sessions.map((row) => row.session_id)).toEqual([session]);
  });

  it("gives the Team's minute back for a UserPromptSubmit the Device route leaves out at its tier", async () => {
    const t = await team("details");
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    await sendAll(EVENTS_PER_MINUTE, () =>
      sendOnDevice(app, device_token, event(newSession(), "UserPromptSubmit", { prompt: "go" })),
    );
    const session = newSession();

    const res = await sendOnDevice(app, device_token, event(session, "PostToolUse"));

    expect(res.status).toBe(204);
    expect((await tables(t)).sessions.map((row) => row.session_id)).toEqual([session]);
  });

  it("counts a Device person's refused event once on its session, not again when the HTTP hook sends it too", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    const { device_token } = await alicesDevice(app, clock, t);
    await sendAll(EVENTS_PER_MINUTE, () =>
      sendOnDevice(app, device_token, event(newSession(), "PreToolUse")),
    );
    const session = newSession();

    const onDevice = await sendOnDevice(app, device_token, event(session, "PostToolUse"));
    const onHook = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");
    clock.at += 60_000;
    const next = await sendOnDevice(app, device_token, event(session, "PostToolUse"));

    expect([onDevice.status, onHook.status, next.status]).toEqual([429, 429, 204]);
    const { sessions } = await tables(t);
    expect(sessions.map((row) => [row.session_id, row.refused_events])).toEqual([[session, 1]]);
  });

  it("counts a refused event once when it comes from a Device whose login's laptop user isn't the person's link (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    const firstLaptop = await twoLaptops(app, clock, t);
    await sendAll(EVENTS_PER_MINUTE, () =>
      sendOnDevice(app, firstLaptop, event(newSession(), "PreToolUse")),
    );
    const session = newSession();

    const onDevice = await sendOnDevice(app, firstLaptop, event(session, "PostToolUse"));
    const onHook = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");
    clock.at += 60_000;
    const next = await sendOnDevice(app, firstLaptop, event(session, "PostToolUse"));

    expect([onDevice.status, onHook.status, next.status]).toEqual([429, 429, 204]);
    const { sessions } = await tables(t);
    expect(sessions.map((row) => [row.session_id, row.refused_events])).toEqual([[session, 1]]);
  });

  it.each([
    ["details", 0],
    ["content", 1],
  ] as const)(
    "at %s, counts a Device route UserPromptSubmit refused for the limit on its session %s times",
    async (tier, counted) => {
      const t = await team(tier);
      const { app, clock } = eventsApp();
      const { device_token } = await alicesDevice(app, clock, t);
      await sendAll(EVENTS_PER_MINUTE, () =>
        sendOnDevice(app, device_token, event(newSession(), "PreToolUse")),
      );
      const session = newSession();

      const refused = await sendOnDevice(
        app,
        device_token,
        event(session, "UserPromptSubmit", { prompt: "go" }),
      );
      clock.at += 60_000;
      const next = await sendOnDevice(app, device_token, event(session, "PostToolUse"));

      expect([refused.status, next.status]).toEqual([429, 204]);
      const { sessions } = await tables(t);
      expect(sessions.map((row) => [row.session_id, row.refused_events])).toEqual([
        [session, counted],
      ]);
    },
  );
});

describe("POST /api/hook/events stands aside for a person whose events come through their Device", () => {
  it("answers 204 and stores nothing for the pseudonym of a person with a Laptop profile and a Device", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    await alicesDevice(app, clock, t);

    const res = await sendOnHook(app, hookToken, event(newSession(), "PostToolUse"), "alice");

    expect(res).toMatchObject({ status: 204, text: "" });
    expect(await tables(t)).toEqual(nothingStored);
  });

  it("stores the event as today for a linked person with a Laptop profile and no Device", async () => {
    const t = await team(undefined, [[BOB, "member"]]);
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, members } = eventsApp();
    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
    const [profile] = await profiles.list(t);
    expect(await profiles.give(t, BOB, profile!.id, ADMIN)).toBe("given");
    const claimed = await members.claimPseudonym({
      team: t,
      userId: BOB,
      pseudonym: pseudonym(PSEUDONYM_KEY, t, "bob"),
    });
    expect(claimed.kind).toBe("linked");
    const session = newSession();

    const res = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "bob");

    expect(res.status).toBe(204);
    await expectStoredUnder(t, session, "bob");
  });

  it("stores the event as today once the person with a Device has lost their Laptop profile", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    await alicesDevice(app, clock, t);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    const session = newSession();

    const res = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");

    expect(res.status).toBe(204);
    await expectStoredUnder(t, session, "alice");
  });

  it("answers 204 and stores nothing for each laptop user a person's Device logins sent, though her link holds only the last (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    await twoLaptops(app, clock, t);

    const asAlice = await sendOnHook(app, hookToken, event(newSession(), "PostToolUse"), "alice");
    const asAlly = await sendOnHook(app, hookToken, event(newSession(), "PostToolUse"), "ally");

    expect([asAlice, asAlly]).toMatchObject([
      { status: 204, text: "" },
      { status: 204, text: "" },
    ]);
    expect(await tables(t)).toEqual(nothingStored);
  });

  it("stores one event, under the person's link, for an event her first laptop sends on its Device and on the hook (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    const firstLaptop = await twoLaptops(app, clock, t);
    const session = newSession();
    const sent = event(session, "PostToolUse", { tool_name: "Bash" });

    const onDevice = await sendOnDevice(app, firstLaptop, sent);
    const onHook = await sendOnHook(app, hookToken, sent, "alice");

    expect([onDevice.status, onHook.status]).toEqual([204, 204]);
    await expectStoredUnder(t, session, "ally");
    expect((await tables(t)).events).toHaveLength(1);
  });

  it.each([
    [
      "a pending claim: Bob typed a link to alice, then Alice's login sent alice",
      async ({ app, clock, members }: EventsApp, t: string) => {
        await typedLink(members, t, BOB, "alice");
        expect((await alicesDevice(app, clock, t, "alice")).link).toBe("pending");
      },
    ],
    [
      "Alice logged in as alice, then as ally elsewhere, then Bob typed a link to alice",
      async ({ app, clock, members }: EventsApp, t: string) => {
        await twoLaptops(app, clock, t);
        await typedLink(members, t, BOB, "alice");
      },
    ],
  ])(
    "stores the event as today for a name another person holds: %s (#917)",
    async (_what, holdIt) => {
      const t = await team(undefined, [[BOB, "member"]]);
      const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
      const wired = eventsApp();
      await holdIt(wired, t);
      const session = newSession();

      const res = await sendOnHook(wired.app, hookToken, event(session, "PostToolUse"), "alice");

      expect(res.status).toBe(204);
      await expectStoredUnder(t, session, "alice");
    },
  );

  it("forgets the name on the person's Devices when an Admin clears her link, and stores its events again (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock, members } = eventsApp();
    await twoLaptops(app, clock, t);
    expect(await devicePseudonyms(t)).toEqual(
      expect.arrayContaining([pseudonymIn(t, "alice"), pseudonymIn(t, "ally")]),
    );

    const cleared = await members.clearPseudonymLink({ team: t, userId: ALICE, actorId: ADMIN });
    const session = newSession();
    const res = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");

    expect(cleared.kind).toBe("cleared");
    expect(await devicePseudonyms(t)).toEqual([null, null]);
    expect(res.status).toBe(204);
    await expectStoredUnder(t, session, "alice");
  });

  it("stores the event for the unheld name a Device's login sent once its person lost their Laptop profile (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    await twoLaptops(app, clock, t);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    const session = newSession();

    const res = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");

    expect(res.status).toBe(204);
    await expectStoredUnder(t, session, "alice");
  });

  it("stores the event as today for a person whose Device's login sent no user name: Warden never learned that laptop's user (#917)", async () => {
    const t = await team();
    const { token: hookToken } = await hookSettings.issueToken(t, { issuedBy: ADMIN });
    const { app, clock } = eventsApp();
    expect((await alicesDevice(app, clock, t, null)).link).toBe("none");
    const session = newSession();

    const res = await sendOnHook(app, hookToken, event(session, "PostToolUse"), "alice");

    expect(res.status).toBe(204);
    await expectStoredUnder(t, session, "alice");
  });
});

// Me's Your sessions says a connected laptop isn't linked yet, for every Role, rather than "connect your laptop" (#1535):
// `GET /api/me/sessions` says whether the person asking has a Device of their own in the Team. Only their own counts.
describe("GET /api/me/sessions: hasDevice, the person's own Device (#1535)", () => {
  /** Gives `userId` the Team's one Laptop profile, Alice's, so they can approve a login. */
  async function giveProfile(t: string, userId: string) {
    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
    const [profile] = await profiles.list(t);
    expect(await profiles.give(t, userId, profile!.id, ADMIN)).toBe("given");
  }

  /** `as`'s own sessions in `t`, answered 200 and parsed. */
  async function mySessions(app: App, t: string, as: string) {
    const res = await call(app, suite.key, "GET", "/api/me/sessions", { as, teamId: t });
    expect(res.status).toBe(200);
    return MeSessionsBody.parse(res.body);
  }

  it.each<[string, string, Role]>([
    ["a Member", ALICE, "member"],
    ["a Lead", BOB, "lead"],
    ["an Admin", ADMIN, "admin"],
  ])(
    "answers hasDevice: true, not linked, to %s with a Device of their own whose login sent no user name",
    async (_, person, role) => {
      const t = await team(undefined, role === "lead" ? [[BOB, "lead"]] : []);
      if (person !== ALICE) await giveProfile(t, person);
      const { app, clock } = eventsApp();
      expect((await issued(suite, app, clock, person, t, "company")).link).toBe("none");

      expect(await mySessions(app, t, person)).toEqual({
        linked: false,
        sessions: [],
        more: false,
        findings: [],
        hasDevice: true,
      });
    },
  );

  it("answers hasDevice: false to everyone else when the Team's only Device is Alice's, and to Alice before it", async () => {
    const t = await team(undefined, [
      [BOB, "lead"],
      [CAROL, "member"],
    ]);
    await giveProfile(t, BOB);
    const { app, clock } = eventsApp();
    expect((await mySessions(app, t, ALICE)).hasDevice).toBe(false);

    await alicesDevice(app, clock, t, null);

    expect((await mySessions(app, t, ALICE)).hasDevice).toBe(true);
    for (const other of [BOB, CAROL, ADMIN]) {
      expect(await mySessions(app, t, other)).toEqual({
        linked: false,
        sessions: [],
        more: false,
        findings: [],
        hasDevice: false,
      });
    }
  });

  it("answers hasDevice with a link too: true for Alice once her Device's login linked her", async () => {
    const t = await team();
    const { app, clock } = eventsApp();
    expect((await alicesDevice(app, clock, t)).link).toBe("verified");

    expect(await mySessions(app, t, ALICE)).toMatchObject({ linked: true, hasDevice: true });
  });
});
