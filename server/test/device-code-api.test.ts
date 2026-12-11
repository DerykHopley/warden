// Device-code login (Guard Local spec #562, slice 4, #790; stories 6 and 18): a laptop starts a login for its Team,
// a person in the Team approves its user code, and the laptop's poll gets its own Device token, which `GET
// /api/v1/device` checks. The leave step deletes a leaver's Devices. Clerk is a fake membership list; the database is
// the suite's real one, each case with Teams of its own; one test clock drives the store and the limits.
import { randomUUID } from "node:crypto";
import {
  DEVICE_CODE_BODY_LIMIT_BYTES,
  DeviceApiError,
  DeviceBody,
  DeviceCodeStarted,
  DeviceTokenIssued,
  MembersBody,
  TeamDevicesBody,
} from "@warden/contracts";
import type { Hono } from "hono";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import type { ClerkOrganizations } from "../src/members.ts";
import { NO_LAPTOP_PROFILE } from "../src/modules/guard/device-routes.ts";
import type { DeviceTables } from "../src/modules/guard/devices.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ACCEPTING_SHA,
  ALICE,
  BOB,
  CAROL,
  codeOf,
  device,
  devicesApp,
  type DeviceSuite,
  issued,
  lastSeen,
  leave,
  leaving,
  pseudonymIn,
  reportOf,
} from "./device-fixtures.ts";
import {
  ADMIN,
  call,
  heldOpen,
  leftRow,
  makeLaptopProfile,
  newTeam,
  takeAway,
  testKey,
  waitUntilBlockedBy,
} from "./helpers.ts";

/** The user code's alphabet: no 0, O, 1, I or L. */
const USER_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const HASH = /^[0-9a-f]{64}$/;

let pool: pg.Pool;
let withTeam: WithTeam;
let suite: DeviceSuite;

beforeAll(async () => {
  const { privateKey: key, publicPem } = await testKey();
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  suite = { key, publicPem, withTeam };
});

afterAll(async () => {
  await pool.end();
});

type App = Hono<AppEnv>;

/** Throws while `down.on` holds, as a store call does when the database is unreachable. */
const unlessDown = <T>(down: { on: boolean }, call: () => Promise<T>) =>
  down.on ? Promise.reject(new Error("The database is down")) : call();

/**
 * A Team with its Admin, Alice, Bob and Carol, all Members but the Admin, each given the Team's one Laptop profile
 * (#809), so each may approve a code; or, with `profiled`, only those.
 */
async function team(profiled = [ADMIN, ALICE, BOB, CAROL]) {
  const t = await newTeam(withTeam, [
    [ADMIN, "admin"],
    [ALICE, "member"],
    [BOB, "member"],
    [CAROL, "member"],
  ]);
  await makeLaptopProfile(withTeam, t, profiled);
  return t;
}

const start = (app: App, team: string, kind = "company", from?: string) =>
  device(app, "POST", "/device-codes", { body: { team, kind }, from });

/** A started login's codes. */
async function started(app: App, team: string, kind = "company") {
  const answer = await start(app, team, kind);
  expect(answer.status).toBe(201);
  return DeviceCodeStarted.parse(answer.body);
}

const poll = (app: App, deviceCode: string, from?: string) =>
  device(app, "POST", "/device-codes/token", { body: { device_code: deviceCode }, from });

const approve = (app: App, as: string, team: string, userCode: string) =>
  call(app, suite.key, "POST", "/api/me/device-codes/approve", {
    as,
    teamId: team,
    body: { userCode },
  });

const whoAmI = (app: App, token?: string) => device(app, "GET", "/device", { token });

const deviceRows = (team: string) =>
  withTeam(team, (tx) =>
    tx.$extendTables<DeviceTables>().selectFrom("devices").selectAll().orderBy("user_id").execute(),
  );

const requestRows = (team: string) =>
  withTeam(team, (tx) =>
    tx.$extendTables<DeviceTables>().selectFrom("device_code_requests").selectAll().execute(),
  );

/** How long a person's membership answer is kept (`MEMBERSHIP_CHECK_SECONDS`), in the test clock's milliseconds. */
const MEMBERSHIP_MS = 60_000;

/** A Claude org outside every Laptop profile `team` makes, whose allowed org is a fresh UUID. */
const ORG_OUTSIDE = randomUUID();

/** The five routes behind the Device token (#1160), each as `METHOD /path`. */
const TOKEN_ROUTES = [
  "GET /device",
  "GET /device/profile",
  "POST /device/heartbeat",
  "POST /device/reports",
  "POST /device/events",
] as const;

/** Each token route's answer to `token`, in `TOKEN_ROUTES`' order: the route, its status, and a refusal's code. */
async function onEveryTokenRoute(app: App, token: string) {
  const bodies: Record<(typeof TOKEN_ROUTES)[number], unknown> = {
    "GET /device": undefined,
    "GET /device/profile": undefined,
    "POST /device/heartbeat": undefined,
    "POST /device/reports": reportOf(ORG_OUTSIDE),
    "POST /device/events": { session_id: `sess-${randomUUID()}`, hook_event_name: "SessionStart" },
  };
  const answers: [string, number, string | undefined][] = [];
  for (const route of TOKEN_ROUTES) {
    const [method, path] = route.split(" ") as [string, string];
    const answer = await device(app, method, path, { token, body: bodies[route] });
    answers.push([route, answer.status, answer.status < 300 ? undefined : codeOf(answer)]);
  }
  return answers;
}

/** `devicesApp`'s Clerk fake with each one-person read (`invitedRole`) written to `asked`, by person (#1160). */
const countingClerk =
  (asked: string[]) =>
  (clerk: ClerkOrganizations): ClerkOrganizations => ({
    ...clerk,
    invitedRole: (organizationId, userId) => {
      asked.push(userId);
      return clerk.invitedRole(organizationId, userId);
    },
  });

/** The reason on a Finding's latest history row. */
const latestReason = async (team: string, findingId: string) =>
  (
    await withTeam(team, (tx) =>
      tx
        .selectFrom("finding_history")
        .select("reason")
        .where("finding_id", "=", findingId)
        .orderBy("at", "desc")
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow(),
    )
  ).reason;

describe("starting a device-code login", () => {
  it("answers 201 with a device code, a XXXX-XXXX user code, a 600 s expiry and a 5 s interval", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    const answer = await start(app, t);
    expect(answer.status).toBe(201);
    const codes = DeviceCodeStarted.parse(answer.body);
    expect(codes.user_code).toMatch(USER_CODE);
    expect(codes.device_code).toMatch(new RegExp(`^${t}\\.[A-Za-z0-9_-]{43}$`));
    expect(codes.expires_in).toBe(600);
    expect(codes.interval).toBe(5);
  });

  it.each([
    ["an unknown kind", { team: "org_x", kind: "work" }],
    ["a team with a dot", { team: "org.x", kind: "company" }],
    ["a team with a space", { team: "org x", kind: "company" }],
    ["a missing team", { kind: "company" }],
    ["a body that isn't JSON", "{"],
  ])("answers 400 DeviceApiError for %s", async (_name, body) => {
    const { app } = devicesApp(suite);
    const answer = await device(app, "POST", "/device-codes", { body });
    expect(answer.status).toBe(400);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
  });

  it("answers 404 no_such_team for a well-formed Team that doesn't exist, writing nothing", async () => {
    const { app } = devicesApp(suite);
    const missing = `org_${randomUUID()}`;
    const answer = await start(app, missing);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_team");
    expect(await requestRows(missing)).toEqual([]);
    const teams = await withTeam(missing, (tx) => tx.selectFrom("teams").select("id").execute());
    expect(teams).toEqual([]);
  });
});

describe("the login, end to end (story 6)", () => {
  it("answers 202 with no body before approval", async () => {
    const { app } = devicesApp(suite);
    const codes = await started(app, await team());
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(202);
    expect(answer.text).toBe("");
  });

  it("approves a user code typed lower case without its hyphen, issues the token, and the token names the Device", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    const typed = codes.user_code.replace("-", "").toLowerCase();
    const approved = await approve(app, ALICE, t, typed);
    expect(approved.status).toBe(204);
    expect(approved.text).toBe("");

    clock.at += 5_000;
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(201);
    const { device_id, device_token } = DeviceTokenIssued.parse(answer.body);

    const me = await whoAmI(app, device_token);
    expect(me.status).toBe(200);
    expect(DeviceBody.parse(me.body)).toEqual({ device_id, kind: "company", last_seen_at: null });
  });

  it("gives the Device to the person who approved, in the Team they approved in", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const { device_id } = await issued(suite, app, clock, BOB, t, "personal");
    const rows = await deviceRows(t);
    expect(rows).toEqual([
      expect.objectContaining({ id: device_id, team_id: t, user_id: BOB, kind: "personal" }),
    ]);
  });

  it("stores only 64-hex hashes, and logs no code or token", async () => {
    const { app, lines, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    const [request] = await requestRows(t);
    expect(request!.device_code_hash).toMatch(HASH);
    expect(request!.user_code_hash).toMatch(HASH);
    const secrets = [codes.device_code, codes.user_code, codes.user_code.replace("-", "")];
    expect(Object.values(request!).filter((value) => secrets.includes(String(value)))).toEqual([]);

    clock.at += 5_000;
    const { device_token } = DeviceTokenIssued.parse((await poll(app, codes.device_code)).body);
    const [row] = await deviceRows(t);
    expect(row!.token_hash).toMatch(HASH);
    expect(Object.values(row!)).not.toContain(device_token);

    expect((await whoAmI(app, device_token)).status).toBe(200);
    const log = lines.join("\n");
    for (const secret of [...secrets, device_token, device_token.split(".")[1]!]) {
      expect(log).not.toContain(secret);
    }
  });
});

/** A laptop user name no log line or stored value would hold by chance. */
const LAPTOP_USER = "ada-lovelace-7f3q";

/** A login for `t` started with `userName` as the laptop user (none when undefined), approved by `as`, then polled. */
async function logIn(app: App, clock: { at: number }, as: string, t: string, userName?: string) {
  const answer = await device(app, "POST", "/device-codes", {
    body: { team: t, kind: "company", ...(userName === undefined ? {} : { user_name: userName }) },
  });
  expect(answer.status).toBe(201);
  const codes = DeviceCodeStarted.parse(answer.body);
  expect((await approve(app, as, t, codes.user_code)).status).toBe(204);
  clock.at += 5_000;
  return { codes, polled: await poll(app, codes.device_code) };
}

/** As `logIn`, the poll answering 201: its DeviceTokenIssued. */
async function loggedIn(app: App, clock: { at: number }, as: string, t: string, userName?: string) {
  const { polled } = await logIn(app, clock, as, t, userName);
  expect(polled.status).toBe(201);
  return DeviceTokenIssued.parse(polled.body);
}

/** `as` types `userName` as their laptop user on Me: a typed link. */
async function typeLink(app: App, as: string, t: string, userName: string) {
  const answer = await call(app, suite.key, "PUT", "/api/me/pseudonym", {
    as,
    teamId: t,
    body: { userName },
  });
  expect(answer.status).toBe(201);
}

const linkRows = (t: string) =>
  withTeam(t, (tx) =>
    tx
      .selectFrom("pseudonym_links")
      .select(["user_id", "pseudonym", "verified", "linked_by"])
      .orderBy("user_id")
      .execute(),
  );

const claimRows = (t: string) =>
  withTeam(t, (tx) =>
    tx
      .selectFrom("pseudonym_link_claims")
      .select(["user_id", "pseudonym"])
      .orderBy("user_id")
      .execute(),
  );

const logRows = (t: string) =>
  withTeam(t, (tx) =>
    tx
      .selectFrom("pseudonym_link_log")
      .select(["user_id", "kind", "held_by", "actor_id"])
      .orderBy("id")
      .execute(),
  );

describe("the laptop user at login (story 7, #804)", () => {
  it("stores only its 64-hex pseudonym on the request, never the name, and logs no name", async () => {
    const { app, lines, clock } = devicesApp(suite);
    const t = await team();
    const answer = await device(app, "POST", "/device-codes", {
      body: { team: t, kind: "company", user_name: LAPTOP_USER },
    });
    expect(answer.status).toBe(201);
    const [request] = await requestRows(t);
    expect(request!.pseudonym).toBe(pseudonymIn(t, LAPTOP_USER));
    expect(request!.pseudonym).toMatch(HASH);
    expect(Object.values(request!).map(String).join(" ")).not.toContain(LAPTOP_USER);

    const codes = DeviceCodeStarted.parse(answer.body);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;
    expect((await poll(app, codes.device_code)).status).toBe(201);
    expect(lines.join("\n")).not.toContain(LAPTOP_USER);
  });

  it.each([
    ["no user_name", undefined],
    ["an empty user_name", ""],
    ["the literal $USER", "$USER"],
  ])("stores no pseudonym for %s, and still answers 201", async (_name, userName) => {
    const { app } = devicesApp(suite);
    const t = await team();
    const answer = await device(app, "POST", "/device-codes", {
      body: {
        team: t,
        kind: "company",
        ...(userName === undefined ? {} : { user_name: userName }),
      },
    });
    expect(answer.status).toBe(201);
    expect((await requestRows(t)).map((row) => row.pseudonym)).toEqual([null]);
  });

  it("stores none on an app with no pseudonym key, answers 201, and its issue answers link none", async () => {
    const { app, clock } = devicesApp(suite, { linking: false });
    const t = await team();
    const { codes, polled } = await logIn(app, clock, ALICE, t, LAPTOP_USER);
    expect(codes.user_code).toMatch(USER_CODE);
    expect(polled.status).toBe(201);
    expect(DeviceTokenIssued.parse(polled.body).link).toBe("none");
    expect(await linkRows(t)).toEqual([]);
    expect(await logRows(t)).toEqual([]);
  });
});

describe("the login link, made when the Device is issued (story 7, #804)", () => {
  it("gives the approver a verified link to an unheld pseudonym, replacing their own other link and their pending claim", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    await typeLink(app, ALICE, t, "alice-old");
    await loggedIn(app, clock, BOB, t, "bob");
    // Alice's login as "bob" waits as a pending claim.
    expect((await loggedIn(app, clock, ALICE, t, "bob")).link).toBe("pending");
    expect(await claimRows(t)).toHaveLength(1);

    const issued = await loggedIn(app, clock, ALICE, t, LAPTOP_USER);
    expect(issued.link).toBe("verified");
    expect(await linkRows(t)).toEqual([
      { user_id: ALICE, pseudonym: pseudonymIn(t, LAPTOP_USER), verified: true, linked_by: ALICE },
      { user_id: BOB, pseudonym: pseudonymIn(t, "bob"), verified: true, linked_by: BOB },
    ]);
    expect(await claimRows(t)).toEqual([]);
    expect((await logRows(t)).filter((row) => row.user_id === ALICE)).toEqual([
      { user_id: ALICE, kind: "login_pending", held_by: BOB, actor_id: ALICE },
      { user_id: ALICE, kind: "login_linked", held_by: null, actor_id: ALICE },
    ]);
    expect((await deviceRows(t)).map((row) => row.user_id)).toEqual([ALICE, ALICE, BOB]);
  });

  it("marks the approver's typed link to the same pseudonym verified, keeping one link", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    await typeLink(app, ALICE, t, LAPTOP_USER);
    expect((await loggedIn(app, clock, ALICE, t, LAPTOP_USER)).link).toBe("verified");
    expect(await linkRows(t)).toEqual([
      { user_id: ALICE, pseudonym: pseudonymIn(t, LAPTOP_USER), verified: true, linked_by: ALICE },
    ]);
    expect(await logRows(t)).toEqual([
      { user_id: ALICE, kind: "login_linked", held_by: ALICE, actor_id: ALICE },
    ]);
  });

  it.each([
    [
      "typed",
      (app: App, _clock: { at: number }, t: string) => typeLink(app, BOB, t, LAPTOP_USER),
      false,
    ],
    [
      "verified",
      (app: App, clock: { at: number }, t: string) => loggedIn(app, clock, BOB, t, LAPTOP_USER),
      true,
    ],
  ])(
    "leaves a pseudonym another person holds (%s) and both people's links as they were, sets a pending claim, and still issues the Device",
    async (_held, holdIt, verified) => {
      const { app, clock } = devicesApp(suite);
      const t = await team();
      await holdIt(app, clock, t);
      await typeLink(app, ALICE, t, "alice-own");
      const before = await linkRows(t);
      expect(before).toEqual([
        {
          user_id: ALICE,
          pseudonym: pseudonymIn(t, "alice-own"),
          verified: false,
          linked_by: ALICE,
        },
        { user_id: BOB, pseudonym: pseudonymIn(t, LAPTOP_USER), verified, linked_by: BOB },
      ]);
      const logged = (await logRows(t)).length;

      const issued = await loggedIn(app, clock, ALICE, t, LAPTOP_USER);
      expect(issued.link).toBe("pending");
      expect(await linkRows(t)).toEqual(before);
      expect(await claimRows(t)).toEqual([
        { user_id: ALICE, pseudonym: pseudonymIn(t, LAPTOP_USER) },
      ]);
      expect((await logRows(t)).slice(logged)).toEqual([
        { user_id: ALICE, kind: "login_pending", held_by: BOB, actor_id: ALICE },
      ]);
      expect(await deviceRows(t)).toContainEqual(
        expect.objectContaining({ id: issued.device_id, user_id: ALICE }),
      );
    },
  );

  it("replaces the approver's pending claim with a newer one rather than adding one", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    await typeLink(app, BOB, t, "bob");
    await typeLink(app, CAROL, t, "carol");
    expect((await loggedIn(app, clock, ALICE, t, "bob")).link).toBe("pending");
    expect((await loggedIn(app, clock, ALICE, t, "carol")).link).toBe("pending");
    expect(await claimRows(t)).toEqual([{ user_id: ALICE, pseudonym: pseudonymIn(t, "carol") }]);
  });

  it("makes no link, no claim and no log row for a request with no pseudonym, and answers link none", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    expect((await loggedIn(app, clock, ALICE, t)).link).toBe("none");
    expect(await linkRows(t)).toEqual([]);
    expect(await claimRows(t)).toEqual([]);
    expect(await logRows(t)).toEqual([]);
    expect(await deviceRows(t)).toHaveLength(1);
  });

  it.each([
    ["verified", undefined, LAPTOP_USER, LAPTOP_USER],
    ["pending", BOB, LAPTOP_USER, LAPTOP_USER],
    ["none", undefined, undefined, null],
  ] as const)(
    "keeps on the issued Device the pseudonym of the laptop user its login sent, its link %s (#917)",
    async (link, holder, userName, kept) => {
      const { app, clock } = devicesApp(suite);
      const t = await team();
      // Another person holds the name first, so Alice's claim on it waits for an Admin.
      if (holder !== undefined) await loggedIn(app, clock, holder, t, LAPTOP_USER);

      const issued = await loggedIn(app, clock, ALICE, t, userName);

      expect(issued.link).toBe(link);
      const [row] = (await deviceRows(t)).filter((device) => device.id === issued.device_id);
      expect(row!.pseudonym).toBe(kept === null ? null : pseudonymIn(t, kept));
    },
  );

  it("makes no Device when the link write throws, and keeps the request for the next poll", async () => {
    const down = { on: true };
    const { app, clock } = devicesApp(suite, {
      wrapLink: (link) => (tx, claim) => unlessDown(down, () => link(tx, claim)),
    });
    const t = await team();
    const { codes, polled } = await logIn(app, clock, ALICE, t, LAPTOP_USER);
    expect(polled.status).toBe(500);
    expect(await deviceRows(t)).toEqual([]);
    expect(await requestRows(t)).toHaveLength(1);
    expect(await linkRows(t)).toEqual([]);
    expect(await logRows(t)).toEqual([]);

    down.on = false;
    clock.at += 5_000;
    const again = await poll(app, codes.device_code);
    expect(again.status).toBe(201);
    expect(DeviceTokenIssued.parse(again.body).link).toBe("verified");
    expect(await deviceRows(t)).toHaveLength(1);
  });

  it("lets the table decide two claims at once on one unheld pseudonym: the loser's claim is pending, never an error", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = DeviceCodeStarted.parse(
      (
        await device(app, "POST", "/device-codes", {
          body: { team: t, kind: "company", user_name: LAPTOP_USER },
        })
      ).body,
    );
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;

    // Bob's claim on the same pseudonym, made and not yet committed when Alice's poll writes hers.
    const gate = await heldOpen(
      t,
      "insert into pseudonym_links (team_id, user_id, pseudonym, verified, linked_by) values ($1, $2, $3, true, $2)",
      [t, BOB, pseudonymIn(t, LAPTOP_USER)],
    );
    try {
      const polled = poll(app, codes.device_code);
      await gate.queued(1);
      await gate.end("commit");
      const answer = await polled;
      expect(answer.status).toBe(201);
      expect(DeviceTokenIssued.parse(answer.body).link).toBe("pending");
      expect(await claimRows(t)).toEqual([
        { user_id: ALICE, pseudonym: pseudonymIn(t, LAPTOP_USER) },
      ]);
      expect(await logRows(t)).toEqual([
        { user_id: ALICE, kind: "login_pending", held_by: BOB, actor_id: ALICE },
      ]);
    } finally {
      await gate.end("rollback");
    }
  });

  it.each([
    [
      "an Admin's clear deletes it",
      "delete from pseudonym_links where team_id = $1 and user_id = $2",
      (t: string) => [t, ALICE],
    ],
    [
      "her other login moves it to another pseudonym",
      "update pseudonym_links set pseudonym = $3 where team_id = $1 and user_id = $2",
      (t: string) => [t, ALICE, pseudonymIn(t, "alice-other")],
    ],
  ])(
    "links the approver's own pseudonym, never another, when %s while the poll writes (#804 review)",
    async (_what, change, values) => {
      const { app, clock } = devicesApp(suite);
      const t = await team();
      await typeLink(app, ALICE, t, LAPTOP_USER);
      const codes = await startedAs(app, t, LAPTOP_USER);
      expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
      clock.at += 5_000;

      const answer = await whileUncommitted(t, change, values(t), () =>
        poll(app, codes.device_code),
      );
      expect(answer.status).toBe(201);
      expect(DeviceTokenIssued.parse(answer.body).link).toBe("verified");
      expect(await linkRows(t)).toEqual([
        {
          user_id: ALICE,
          pseudonym: pseudonymIn(t, LAPTOP_USER),
          verified: true,
          linked_by: ALICE,
        },
      ]);
      expect(await logRows(t)).toEqual([
        { user_id: ALICE, kind: "login_linked", held_by: null, actor_id: ALICE },
      ]);
    },
  );

  it("waits for an Admin's clear of the holder's link, then links the approver rather than leaving a claim on a name nobody holds (#804 review)", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    await typeLink(app, BOB, t, LAPTOP_USER);
    const codes = await startedAs(app, t, LAPTOP_USER);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;

    const answer = await whileUncommitted(
      t,
      "delete from pseudonym_links where team_id = $1 and user_id = $2",
      [t, BOB],
      () => poll(app, codes.device_code),
    );
    expect(answer.status).toBe(201);
    expect(DeviceTokenIssued.parse(answer.body).link).toBe("verified");
    expect(await linkRows(t)).toEqual([
      { user_id: ALICE, pseudonym: pseudonymIn(t, LAPTOP_USER), verified: true, linked_by: ALICE },
    ]);
    expect(await claimRows(t)).toEqual([]);
    expect(await logRows(t)).toEqual([
      { user_id: ALICE, kind: "login_linked", held_by: null, actor_id: ALICE },
    ]);
  });
});

/** A login for `t` started with `userName` as its laptop user: its codes. */
async function startedAs(app: App, t: string, userName: string) {
  const answer = await device(app, "POST", "/device-codes", {
    body: { team: t, kind: "company", user_name: userName },
  });
  expect(answer.status).toBe(201);
  return DeviceCodeStarted.parse(answer.body);
}

/**
 * Runs `statement` in Team `t` in a transaction of its own, starts `act`, and commits once `act` waits on it (or has
 * already finished, never having waited): `act`'s answer.
 */
async function whileUncommitted<T>(
  t: string,
  statement: string,
  values: unknown[],
  act: () => Promise<T>,
): Promise<T> {
  const gate = await heldOpen(t, statement, values);
  try {
    const acted = act();
    await gate.queued(1, acted);
    await gate.end("commit");
    return await acted;
  } finally {
    await gate.end("rollback");
  }
}

describe("a code that isn't live", () => {
  it("answers 404 no_such_code once its token was issued", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    await approve(app, ALICE, t, codes.user_code);
    clock.at += 5_000;
    expect((await poll(app, codes.device_code)).status).toBe(201);
    clock.at += 5_000;
    const again = await poll(app, codes.device_code);
    expect(again.status).toBe(404);
    expect(codeOf(again)).toBe("no_such_code");
    expect(await requestRows(t)).toEqual([]);
  });

  it.each([
    ["a well-formed code no start gave", (t: string) => `${t}.${"A".repeat(43)}`],
    ["a malformed code", () => "nonsense"],
  ])("answers 404 no_such_code for %s", async (_name, code) => {
    const { app } = devicesApp(suite);
    const answer = await poll(app, code(await team()));
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("answers 404 no_such_code past expires_in, and deletes the request", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    clock.at += 600_000;
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect(await requestRows(t)).toEqual([]);
  });

  it("is refused on approve once expired", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    clock.at += 600_000;
    const answer = await approve(app, ALICE, t, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("is deleted by the Team's next start once expired", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const old = await started(app, t);
    clock.at += 600_000;
    const fresh = await started(app, t);
    expect(await requestRows(t)).toHaveLength(1);
    expect((await poll(app, old.device_code)).status).toBe(404);
    expect((await poll(app, fresh.device_code)).status).toBe(202);
  });
});

it("answers one of two polls at once on an approved code with 201 and the other 404, making one Device", async () => {
  const { app, clock } = devicesApp(suite);
  const t = await team();
  const codes = await started(app, t);
  await approve(app, ALICE, t, codes.user_code);
  clock.at += 5_000;
  const answers = await Promise.all([poll(app, codes.device_code), poll(app, codes.device_code)]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([201, 404]);
  expect(codeOf(answers.find((answer) => answer.status === 404)!)).toBe("no_such_code");
  expect(await deviceRows(t)).toHaveLength(1);
});

describe("approving", () => {
  it("refuses a code started for another Team with 404 no_such_code, leaving it unapproved", async () => {
    const { app } = devicesApp(suite);
    const [a, b] = [await team(), await team()];
    const codes = await started(app, a);
    const answer = await approve(app, ALICE, b, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect((await requestRows(a)).map((row) => row.approved_by)).toEqual([null]);
  });

  // The code is read before the profile, so /device tells someone in the wrong Team that, not to ask for a profile.
  it("refuses another Team's code with 404 no_such_code for a person with no Laptop profile too", async () => {
    const { app } = devicesApp(suite);
    const [a, b] = [await team(), await team([ADMIN])];
    const codes = await started(app, a);
    const answer = await approve(app, ALICE, b, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("refuses Bob's approval of Alice's code with 409 already_approved, and takes Alice's again with 204", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    const bob = await approve(app, BOB, t, codes.user_code);
    expect(bob.status).toBe(409);
    expect(codeOf(bob)).toBe("already_approved");
    expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([ALICE]);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([ALICE]);
  });

  // #809: a person approves a code only with a Laptop profile, which says what their laptop's Guard Local does.
  it("refuses a person with no Laptop profile with 403 no_laptop_profile, leaving the code unapproved and pending", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team([ADMIN, BOB]);
    const codes = await started(app, t);

    const refused = await approve(app, ALICE, t, codes.user_code);

    expect(refused.status).toBe(403);
    expect(DeviceApiError.parse(refused.body)).toEqual({
      error:
        "You don't have a Laptop profile in this Team. Ask your Admin to give you one on People, then approve the code again.",
      code: "no_laptop_profile",
    });
    expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([null]);
    clock.at += 5_000;
    expect((await poll(app, codes.device_code)).status).toBe(202);

    // With a profile, the same approval goes through.
    await makeLaptopProfile(withTeam, t, [ALICE]);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([ALICE]);
  });

  it("refuses a code already theirs once their Laptop profile is taken away, with 403 no_laptop_profile", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");

    const again = await approve(app, ALICE, t, codes.user_code);

    expect(again.status).toBe(403);
    expect(codeOf(again)).toBe("no_laptop_profile");
  });

  it("takes turns with an Admin taking the approver's profile away: the approval waits, then answers 403 no_laptop_profile", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);

    // The Admin's take-away, left open: it holds Alice's assignment row until it commits.
    const gate = await heldOpen(
      t,
      "delete from laptop_profile_assignments where team_id = $1 and user_id = $2",
      [t, ALICE],
    );
    try {
      const approved = approve(app, ALICE, t, codes.user_code);
      await gate.queued(1);
      await gate.end("commit");

      const answer = await approved;
      expect(answer.status).toBe(403);
      expect(codeOf(answer)).toBe("no_laptop_profile");
      expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([null]);
    } finally {
      await gate.end("rollback");
    }
  }, 10_000);

  it("doesn't count a no-profile refusal toward the wrong-code limit", async () => {
    const { app } = devicesApp(suite);
    const t = await team([ADMIN]);
    const codes = await started(app, t);
    for (let i = 0; i < 12; i++) {
      expect(codeOf(await approve(app, CAROL, t, codes.user_code))).toBe("no_laptop_profile");
    }

    await makeLaptopProfile(withTeam, t, [CAROL]);
    expect((await approve(app, CAROL, t, codes.user_code)).status).toBe(204);
  });

  it("answers the app's usual 401 with no session", async () => {
    const { app } = devicesApp(suite);
    const res = await app.request("/api/me/device-codes/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userCode: "ABCD-EFGH" }),
    });
    expect(res.status).toBe(401);
  });

  it("answers 400 for a body with no userCode", async () => {
    const { app } = devicesApp(suite);
    const answer = await call(app, suite.key, "POST", "/api/me/device-codes/approve", {
      as: ALICE,
      teamId: await team(),
      body: { code: "ABCD-EFGH" },
    });
    expect(answer.status).toBe(400);
  });
});

describe("the limits, each a 429 DeviceApiError with Retry-After", () => {
  it("holds the 11th start from one address in a minute, two addresses in one IPv6 /64 counted as one", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    for (let i = 0; i < 10; i++) {
      const from = i % 2 === 0 ? "2001:db8:5:6::1" : "2001:db8:5:6::2";
      expect((await start(app, t, "company", from)).status).toBe(201);
    }
    const held = await start(app, t, "company", "2001:db8:5:6::3");
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("60");
  });

  it("holds the 31st start for one Team in an hour, from one address (#1669)", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    for (let i = 0; i < 30; i++) {
      if (i > 0 && i % 10 === 0) clock.at += 60_000;
      expect((await start(app, t, "company", "198.51.100.7")).status).toBe(201);
    }
    clock.at += 60_000;
    const held = await start(app, t, "company", "198.51.100.7");
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("3420");
    expect((await start(app, await team(), "company", "198.51.100.7")).status).toBe(201);
  });

  it("lets a Team's start from another address through after 30 unapproved from one (#1669)", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    for (let i = 0; i < 30; i++) {
      if (i > 0 && i % 10 === 0) clock.at += 60_000;
      expect((await start(app, t, "company", "198.51.100.7")).status).toBe(201);
    }
    clock.at += 60_000;
    expect((await start(app, t, "company", "198.51.100.7")).status).toBe(429);
    expect((await start(app, t, "company", "203.0.113.9")).status).toBe(201);
  });

  it("answers slow_down to a second poll on one code within the interval", async () => {
    const { app, clock } = devicesApp(suite);
    const codes = await started(app, await team());
    expect((await poll(app, codes.device_code)).status).toBe(202);
    clock.at += 4_000;
    const held = await poll(app, codes.device_code);
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("slow_down");
    expect(held.retryAfter).toBe("1");
    clock.at += 1_000;
    expect((await poll(app, codes.device_code)).status).toBe(202);
  });

  it("holds the 121st poll from one address in a minute", async () => {
    const { app } = devicesApp(suite);
    const unknown = `${await team()}.${"B".repeat(43)}`;
    for (let i = 0; i < 120; i++) expect((await poll(app, unknown)).status).toBe(404);
    const held = await poll(app, unknown);
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("60");
  });

  it("holds a person's approval after 10 refused in 10 minutes, a real code too", async () => {
    const { app } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    for (let i = 0; i < 10; i++) {
      expect((await approve(app, CAROL, t, "ZZZZ-ZZZZ")).status).toBe(404);
    }
    const held = await approve(app, CAROL, t, codes.user_code);
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("600");
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
  });

  it("holds an address after 20 refused Device tokens in a minute, a good token too, before any database read", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const { device_token } = await issued(suite, app, clock, ALICE, t);
    const unknown = `${t}.${"D".repeat(43)}`;
    for (let i = 0; i < 20; i++) {
      expect((await whoAmI(app, unknown)).status).toBe(401);
    }
    const held = await device(app, "GET", "/device", { token: device_token });
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("60");
    const elsewhere = await device(app, "GET", "/device", {
      token: device_token,
      from: "198.51.100.9",
    });
    expect(elsewhere.status).toBe(200);
  });

  it("gives a Team's start back when the store throws, so 30 failed starts hold no count", async () => {
    const down = { on: true };
    const { app, clock } = devicesApp(suite, {
      wrap: (devices) => ({
        ...devices,
        start: (team, kind) => unlessDown(down, () => devices.start(team, kind)),
      }),
    });
    const t = await team();
    for (let i = 0; i < 30; i++) {
      if (i > 0 && i % 10 === 0) clock.at += 60_000;
      expect((await start(app, t, "company", "198.51.100.7")).status).toBe(500);
    }
    clock.at += 60_000;
    down.on = false;
    expect((await start(app, t, "company", "198.51.100.7")).status).toBe(201);
  });

  it("gives a person's approval back when the store throws, so 10 failed approvals hold no count", async () => {
    const down = { on: true };
    const { app } = devicesApp(suite, {
      wrap: (devices) => ({
        ...devices,
        approve: (team, userId, userCode) =>
          unlessDown(down, () => devices.approve(team, userId, userCode)),
      }),
    });
    const t = await team();
    const codes = await started(app, t);
    for (let i = 0; i < 10; i++) {
      expect((await approve(app, CAROL, t, codes.user_code)).status).toBe(500);
    }
    down.on = false;
    expect((await approve(app, CAROL, t, codes.user_code)).status).toBe(204);
  });
});

describe("a body over the limit", () => {
  const padded = (fields: Record<string, unknown>) =>
    JSON.stringify({ ...fields, pad: "x".repeat(DEVICE_CODE_BODY_LIMIT_BYTES) });

  it.each([
    ["the start", "/device-codes", (t: string) => padded({ team: t, kind: "company" })],
    ["the poll", "/device-codes/token", (t: string) => padded({ device_code: `${t}.x` })],
  ])("answers 413 DeviceApiError on %s", async (_name, path, body) => {
    const { app } = devicesApp(suite);
    const answer = await device(app, "POST", path, { body: body(await team()) });
    expect(answer.status).toBe(413);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
  });
});

describe("GET /api/v1/device's token check", () => {
  it.each([
    ["no Authorization header", () => undefined],
    ["a malformed token", () => "nonsense"],
    ["a well-formed unknown token", (t: string) => `${t}.${"C".repeat(43)}`],
  ])("answers 401 bad_token for %s", async (_name, token) => {
    const { app } = devicesApp(suite);
    const answer = await whoAmI(app, token(await team()));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token for Team A's token with its Team part changed to Team B's", async () => {
    const { app, clock } = devicesApp(suite);
    const [a, b] = [await team(), await team()];
    const { device_token } = await issued(suite, app, clock, ALICE, a);
    // Team B with a Device of its own, so its rows aren't empty.
    await issued(suite, app, clock, ALICE, b);
    const swapped = `${b}.${device_token.split(".")[1]}`;
    const answer = await whoAmI(app, swapped);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("a Device whose person has no profile is refused until they're given one (#870)", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const { device_id, device_token } = await issued(suite, app, clock, ALICE, t);
    const rows = await deviceRows(t);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");

    const refused = await whoAmI(app, device_token);
    expect(refused.status).toBe(403);
    expect(DeviceApiError.parse(refused.body)).toEqual({
      error: NO_LAPTOP_PROFILE,
      code: "no_laptop_profile",
    });
    // The Device and its token are kept.
    expect(await deviceRows(t)).toEqual(rows);

    await makeLaptopProfile(withTeam, t, [ALICE]);
    const me = await whoAmI(app, device_token);
    expect(me.status).toBe(200);
    expect(DeviceBody.parse(me.body)).toEqual({ device_id, kind: "company", last_seen_at: null });
  });
});

describe("a take-away before the laptop's poll (#870)", () => {
  it("a code approved before a take-away issues no Device", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await startedAs(app, t, LAPTOP_USER);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");

    clock.at += 5_000;
    const refused = await poll(app, codes.device_code);
    expect(refused.status).toBe(403);
    expect(DeviceApiError.parse(refused.body)).toEqual({
      error:
        "Your Laptop profile was taken away before this laptop was linked. Ask your Admin to give you one on People, then run `guard-local login` again.",
      code: "no_laptop_profile",
    });
    expect(await deviceRows(t)).toEqual([]);
    expect(await requestRows(t)).toEqual([]);
    expect(await linkRows(t)).toEqual([]);
    expect(await claimRows(t)).toEqual([]);

    // The code is used up, even once she's given a profile again.
    await makeLaptopProfile(withTeam, t, [ALICE]);
    clock.at += 5_000;
    const again = await poll(app, codes.device_code);
    expect(again.status).toBe(404);
    expect(codeOf(again)).toBe("no_such_code");
  });
});

/** Starts a login for `t` that names `replaces` as the laptop's earlier Device (#875): its answer. */
const startReplacing = (app: App, t: string, replaces: string) =>
  device(app, "POST", "/device-codes", {
    body: { team: t, kind: "company", replaces_device_id: replaces },
  });

/** A login for `t` that names `replaces` as the Device it replaces, started and approved by `as`: its codes. */
async function approvedReplacing(
  app: App,
  clock: { at: number },
  as: string,
  t: string,
  replaces: string,
) {
  const answer = await startReplacing(app, t, replaces);
  expect(answer.status).toBe(201);
  const codes = DeviceCodeStarted.parse(answer.body);
  expect((await approve(app, as, t, codes.user_code)).status).toBe(204);
  clock.at += 5_000;
  return codes;
}

/** The poll's answer, issued: its DeviceTokenIssued. */
async function issuedBy(app: App, deviceCode: string) {
  const polled = await poll(app, deviceCode);
  expect(polled.status).toBe(201);
  return DeviceTokenIssued.parse(polled.body);
}

/** The Team's Devices as an Admin lists them on People: each one's id and person. */
async function listedDevices(app: App, t: string) {
  const listed = await call(app, suite.key, "GET", "/api/team/devices", { as: ADMIN, teamId: t });
  expect(listed.status).toBe(200);
  return TeamDevicesBody.parse(listed.body).devices.map(({ id, userId }) => ({ id, userId }));
}

describe("a laptop that logs in again (story 8, #875)", () => {
  it("takes turns with an Admin's clear of the approver's link while her login replaces her earlier Device, never a deadlock (#917)", async () => {
    const own = poolAs("warden_app", inject("testDatabase"));
    const clearer = await own.connect();
    const armed = { on: false };
    let cleared: Promise<unknown> = Promise.resolve();
    let t = "";
    const { app, clock } = devicesApp(suite, {
      // Just before the issue claims the login's pseudonym, the Admin's clear of Alice's link (the link's delete, then
      // the clear log's insert, whose trigger forgets the name on her Devices) runs in a transaction of its own, and
      // commits once it has run or waits on the poll.
      wrapLink: (link) => async (tx, claim) => {
        if (!armed.on) return link(tx, claim);
        armed.on = false;
        await clearer.query("begin");
        await clearer.query("select set_config('warden.team_id', $1, true)", [t]);
        await clearer.query("delete from pseudonym_links where team_id = $1 and user_id = $2", [
          t,
          ALICE,
        ]);
        cleared = clearer
          .query(
            "insert into pseudonym_link_clears (team_id, user_id, cleared_by) values ($1, $2, $3)",
            [t, ALICE, ADMIN],
          )
          .then(() => clearer.query("commit"));
        await waitUntilBlockedBy(tx, cleared);
        return link(tx, claim);
      },
    });
    try {
      t = await team();
      const first = await loggedIn(app, clock, ALICE, t, LAPTOP_USER);
      const answer = await device(app, "POST", "/device-codes", {
        body: {
          team: t,
          kind: "company",
          user_name: LAPTOP_USER,
          replaces_device_id: first.device_id,
        },
      });
      const codes = DeviceCodeStarted.parse(answer.body);
      expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
      clock.at += 5_000;
      armed.on = true;

      const polled = await poll(app, codes.device_code);

      await expect(cleared).resolves.toBeDefined();
      expect(polled.status).toBe(201);
      const second = DeviceTokenIssued.parse(polled.body);
      expect(second.link).toBe("verified");
      expect((await deviceRows(t)).map((row) => [row.id, row.pseudonym])).toEqual([
        [second.device_id, pseudonymIn(t, LAPTOP_USER)],
      ]);
    } finally {
      await clearer.query("rollback").catch(() => undefined);
      clearer.release();
      await own.end();
    }
  });

  it("a login that names the person's earlier Device replaces it", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const first = await issued(suite, app, clock, ALICE, t);

    const codes = await approvedReplacing(app, clock, ALICE, t, first.device_id);
    const second = await issuedBy(app, codes.device_code);

    expect(await listedDevices(app, t)).toEqual([{ id: second.device_id, userId: ALICE }]);
    const old = await whoAmI(app, first.device_token);
    expect(old.status).toBe(401);
    expect(codeOf(old)).toBe("bad_token");
    expect((await whoAmI(app, second.device_token)).status).toBe(200);
  });

  it.each([
    ["Bob's Device in the same Team", (bobs: string) => bobs],
    ["an unknown UUID", () => randomUUID()],
    ["another Team's Device", (_bobs: string, otherTeams: string) => otherTeams],
  ])("a login never deletes a Device that isn't the approver's: %s", async (_name, replaces) => {
    const { app, clock } = devicesApp(suite);
    const [t, other] = [await team(), await team()];
    const bobs = await issued(suite, app, clock, BOB, t);
    const otherTeams = await issued(suite, app, clock, ALICE, other);
    const [rows, otherRows] = [await deviceRows(t), await deviceRows(other)];

    const codes = await approvedReplacing(
      app,
      clock,
      ALICE,
      t,
      replaces(bobs.device_id, otherTeams.device_id),
    );
    const alices = await issuedBy(app, codes.device_code);

    // Bob's Device stays his, and the new one is Alice's, the approver's.
    expect(await listedDevices(app, t)).toEqual([
      { id: alices.device_id, userId: ALICE },
      { id: bobs.device_id, userId: BOB },
    ]);
    expect(await deviceRows(t)).toEqual(expect.arrayContaining(rows));
    expect(await deviceRows(other)).toEqual(otherRows);
    expect((await whoAmI(app, bobs.device_token)).status).toBe(200);
    expect((await whoAmI(app, otherTeams.device_token)).status).toBe(200);
  });

  it("a replacement is checked at the start and acted on only at issue", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const first = await issued(suite, app, clock, ALICE, t);
    const rows = await deviceRows(t);

    // Not a UUID: refused at the start, and nothing started.
    const refused = await startReplacing(app, t, "laptop-1");
    expect(refused.status).toBe(400);
    expect(await requestRows(t)).toEqual([]);

    // Kept on the request until the poll; a pending poll deletes nothing.
    const answer = await startReplacing(app, t, first.device_id);
    expect(answer.status).toBe(201);
    const codes = DeviceCodeStarted.parse(answer.body);
    expect((await requestRows(t)).map((request) => request.replaces_device_id)).toEqual([
      first.device_id,
    ]);
    expect((await poll(app, codes.device_code)).status).toBe(202);
    expect(await deviceRows(t)).toEqual(rows);

    // Approved, then her profile taken away: the poll is refused no_laptop_profile and deletes nothing.
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    clock.at += 5_000;
    const noProfile = await poll(app, codes.device_code);
    expect(noProfile.status).toBe(403);
    expect(codeOf(noProfile)).toBe("no_laptop_profile");
    expect(await deviceRows(t)).toEqual(rows);
  });

  it.each([
    [
      // The old Device's row held `for share` by another session: the report locks it `for key share`, then queues
      // on it to mark it seen; the replacing poll's delete then queues behind both, and goes once the report commits.
      "the report first: the poll waits for it, then deletes the old Device",
      "select 1 from devices where id = $1 for share",
      (_t: string, old: string) => [old],
      { first: "report", report: 204 },
    ],
    [
      // The Team's Findings lock held by another session: the replacing poll queues on it first (#886), then the
      // report, before reading its Device; the poll is issued, and the report then finds no Device.
      "the poll first: the report, waiting for the Team's Findings lock, then finds no Device",
      "select pg_advisory_xact_lock(hashtextextended($1::text, 0))",
      (t: string) => [t],
      { first: "poll", report: 401 },
    ],
  ] as const)(
    "a replacing poll and a report on the old Device take turns: %s",
    async (_name, statement, values, expected) => {
      const { app, clock } = devicesApp(suite, { acceptedHashes: ACCEPTING_SHA });
      const t = await team();
      const old = await issued(suite, app, clock, ALICE, t);
      const codes = await approvedReplacing(app, clock, ALICE, t, old.device_id);

      const gate = await heldOpen(t, statement, values(t, old.device_id));
      const acts = {
        report: () =>
          device(app, "POST", "/device/reports", { token: old.device_token, body: reportOf(null) }),
        poll: () => poll(app, codes.device_code),
      };
      let answers: [Awaited<ReturnType<typeof poll>>, Awaited<ReturnType<typeof poll>>];
      try {
        const first = acts[expected.first]();
        await gate.queued(1);
        // The second queues behind the first: on the Team's Findings lock, which a poll takes first too (#886).
        const second = acts[expected.first === "report" ? "poll" : "report"]();
        await gate.queued(2);
        await gate.end("rollback");
        const [one, two] = await Promise.all([first, second]);
        answers = expected.first === "report" ? [one, two] : [two, one];
      } finally {
        await gate.end("rollback");
      }

      const [reported, polled] = answers;
      expect(reported.status).toBe(expected.report);
      expect(polled.status).toBe(201);
      const { device_id } = DeviceTokenIssued.parse(polled.body);
      expect((await deviceRows(t)).map((row) => row.id)).toEqual([device_id]);
    },
  );
});

describe("a person leaving the Team (story 18)", () => {
  it("deletes their Devices, so their token answers 401, and keeps another person's", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    const bobs = await issued(suite, app, clock, BOB, t);
    await leave(suite, app, inClerk, t, ALICE);
    const refused = await whoAmI(app, alices.device_token);
    expect(refused.status).toBe(401);
    expect(codeOf(refused)).toBe("bad_token");
    expect((await deviceRows(t)).map((row) => row.user_id)).toEqual([BOB]);
    expect((await whoAmI(app, bobs.device_token)).status).toBe(200);
  });

  it("deletes a request they approved, so its poll answers 404 no_such_code", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    await leave(suite, app, inClerk, t, ALICE);
    expect(await requestRows(t)).toEqual([]);
    clock.at += 5_000;
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect(await deviceRows(t)).toEqual([]);
  });

  it("takes turns with a poll on a code they approved, never a deadlock: the poll answers 404 no_such_code", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;

    // The leave step's delete, in two steps: it locks Alice's member row, then deletes it, and its cascade reaches the
    // request. A poll arriving between the two must wait for the member row before it locks the request.
    const leaver = poolAs("warden_app", inject("testDatabase"));
    const client = await leaver.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('warden.team_id', $1, true)", [t]);
      await client.query(
        "select 1 from team_members where team_id = $1 and user_id = $2 for update",
        [t, ALICE],
      );
      const polled = poll(app, codes.device_code);
      await waitUntilBlockedBy(client);
      await client.query("delete from team_members where team_id = $1 and user_id = $2", [
        t,
        ALICE,
      ]);
      await client.query("commit");
      const answer = await polled;
      expect(answer.status).toBe(404);
      expect(codeOf(answer)).toBe("no_such_code");
      expect(await deviceRows(t)).toEqual([]);
      expect(await requestRows(t)).toEqual([]);
    } finally {
      client.release();
      await leaver.end();
    }
  });

  it("lets a poll holding the leaver's row finish, then drops them, never an error: the poll answers 201, the leave step 200, and nothing of theirs stays (#851)", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const codes = await startedAs(app, t, LAPTOP_USER);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;

    // The request held by another session, so Alice's poll waits on it holding the Team's Findings lock and her member
    // row; the leave step then queues behind the poll, on the Findings lock its close takes before her row (#1063).
    const gate = await heldOpen(t, "select 1 from device_code_requests for update", []);
    let answers: [Awaited<ReturnType<typeof poll>>, Awaited<ReturnType<typeof leaving>>];
    try {
      const polled = poll(app, codes.device_code);
      await gate.queued(1);
      const listed = leaving(suite, app, inClerk, t, [ALICE]);
      await gate.queued(2);
      await gate.end("rollback");
      answers = await Promise.all([polled, listed]);
    } finally {
      await gate.end("rollback");
    }

    const [polled, listed] = answers;
    expect(polled.status).toBe(201);
    expect(listed.status).toBe(200);
    expect(await deviceRows(t)).toEqual([]);
    expect(await linkRows(t)).toEqual([]);
    expect(await claimRows(t)).toEqual([]);
    const refused = await whoAmI(app, DeviceTokenIssued.parse(polled.body).device_token);
    expect(refused.status).toBe(401);
  });

  it("refuses a leaver's token on all five token routes with 401 bad_token, with nobody reading People, and keeps another person's (#1160)", async () => {
    const { app, clock, inClerk } = devicesApp(suite, { acceptedHashes: ACCEPTING_SHA });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    const bobs = await issued(suite, app, clock, BOB, t);
    inClerk.delete(ALICE);
    clock.at += MEMBERSHIP_MS;

    const refused = await onEveryTokenRoute(app, alices.device_token);
    expect(refused).toEqual(TOKEN_ROUTES.map((route) => [route, 401, "bad_token"]));
    const served = await onEveryTokenRoute(app, bobs.device_token);
    expect(served.map(([route, status]) => [route, status])).toEqual(
      TOKEN_ROUTES.map((route) => [route, route.startsWith("GET") ? 200 : 204]),
    );
  });

  it("runs the leave step at a leaver's first refused request: their Device, the requests they approved and their Open Findings go, with no People read (#1160)", async () => {
    const { app, clock, inClerk, findings } = devicesApp(suite, { acceptedHashes: ACCEPTING_SHA });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    const bobs = await issued(suite, app, clock, BOB, t);
    // A login to an org outside her profile opens a Finding on her Device; a code she approved waits for its poll.
    const reported = await device(app, "POST", "/device/reports", {
      token: alices.device_token,
      body: reportOf(ORG_OUTSIDE),
    });
    expect(reported.status).toBe(204);
    const [open] = (await findings.list(t)).filter((f) => f.asset.ref === alices.device_id);
    expect(open?.status).toBe("open");
    expect((await approve(app, ALICE, t, (await started(app, t)).user_code)).status).toBe(204);
    inClerk.delete(ALICE);
    clock.at += MEMBERSHIP_MS;

    const refused = await whoAmI(app, alices.device_token);
    expect({ status: refused.status, code: codeOf(refused) }).toEqual({
      status: 401,
      code: "bad_token",
    });
    expect((await deviceRows(t)).map((row) => row.id)).toEqual([bobs.device_id]);
    expect(await requestRows(t)).toEqual([]);
    expect((await findings.list(t)).filter((f) => f.asset.ref === alices.device_id)).toMatchObject([
      { id: open!.id, status: "fixed" },
    ]);
    expect(await latestReason(t, open!.id)).toBe(
      `Device ${alices.device_id}: its person left the Team, so no later report can fix it`,
    );
    expect(
      await withTeam(t, (tx) =>
        tx.selectFrom("team_members").select("user_id").where("user_id", "=", ALICE).execute(),
      ),
    ).toEqual([]);
  });

  it("stops a leaver's Device within 60 seconds of the answer it was served on (#1160)", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    clock.at += MEMBERSHIP_MS;
    expect((await whoAmI(app, alices.device_token)).status).toBe(200);
    const askedAt = clock.at;
    inClerk.delete(ALICE);

    clock.at = askedAt + MEMBERSHIP_MS - 1_000;
    expect((await whoAmI(app, alices.device_token)).status).toBe(200);
    clock.at = askedAt + MEMBERSHIP_MS;
    const refused = await whoAmI(app, alices.device_token);
    expect({ status: refused.status, code: codeOf(refused) }).toEqual({
      status: 401,
      code: "bad_token",
    });
  });

  it("asks Clerk about a person at most once a minute: 10 heartbeats and a profile read make one call (#1160)", async () => {
    const asked: string[] = [];
    const { app, clock } = devicesApp(suite, {
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: (organizationId, userId) => {
          asked.push(userId);
          return clerk.invitedRole(organizationId, userId);
        },
      }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    clock.at += MEMBERSHIP_MS;
    asked.length = 0;

    for (let beat = 0; beat < 10; beat += 1) {
      const answer = await device(app, "POST", "/device/heartbeat", { token: alices.device_token });
      expect(answer.status).toBe(204);
      clock.at += 5_000;
    }
    expect(
      (await device(app, "GET", "/device/profile", { token: alices.device_token })).status,
    ).toBe(200);
    expect(asked).toEqual([ALICE]);
  });

  it("answers 503 membership_unchecked while Clerk can't be read and no answer is kept, storing nothing; a kept answer under a minute old is still served (#1160)", async () => {
    const down = { on: false };
    const { app, clock, memberLines } = devicesApp(suite, {
      acceptedHashes: ACCEPTING_SHA,
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: (organizationId, userId) =>
          down.on
            ? Promise.reject(new Error("Clerk is down"))
            : clerk.invitedRole(organizationId, userId),
      }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    const bobs = await issued(suite, app, clock, BOB, t);
    clock.at += MEMBERSHIP_MS;
    expect((await whoAmI(app, bobs.device_token)).status).toBe(200);
    down.on = true;

    for (const [method, path, body] of [
      ["POST", "/device/heartbeat", undefined],
      ["POST", "/device/reports", reportOf(ORG_OUTSIDE)],
      ["GET", "/device/profile", undefined],
    ] as const) {
      const answer = await device(app, method, path, { token: alices.device_token, body });
      expect({
        status: answer.status,
        code: codeOf(answer),
        retryAfter: answer.retryAfter,
      }).toEqual({ status: 503, code: "membership_unchecked", retryAfter: "60" });
    }
    expect((await lastSeen(suite, t))[alices.device_id]).toBeNull();
    expect(await withTeam(t, (tx) => tx.selectFrom("scans").select("id").execute())).toEqual([]);
    expect(memberLines.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ team: t }),
    );

    // Bob's answer was kept a moment ago, so his Device goes on as Clerk's blip changes nothing.
    expect(
      (await device(app, "POST", "/device/heartbeat", { token: bobs.device_token })).status,
    ).toBe(204);
  });

  it("answers 503 membership_unchecked when Clerk doesn't answer within its timeout (#1160)", async () => {
    const hangs = { on: false };
    const { app, clock } = devicesApp(suite, {
      clerkTimeoutMs: 50,
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: (organizationId, userId) =>
          hangs.on ? new Promise(() => {}) : clerk.invitedRole(organizationId, userId),
      }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    clock.at += MEMBERSHIP_MS;
    hangs.on = true;
    const answer = await whoAmI(app, alices.device_token);
    expect({ status: answer.status, code: codeOf(answer), retryAfter: answer.retryAfter }).toEqual({
      status: 503,
      code: "membership_unchecked",
      retryAfter: "60",
    });
  });

  it("refuses a leaver's approval with 403 no_team, with nobody reading People, leaving the code unapproved (#1160)", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const codes = await started(app, t);
    inClerk.delete(ALICE);
    const refused = await approve(app, ALICE, t, codes.user_code);
    expect({ status: refused.status, body: refused.body }).toEqual({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    clock.at += 5_000;
    expect((await poll(app, codes.device_code)).status).toBe(202);
  });

  it("asks Clerk afresh at each approval and keeps nothing from it: a person who leaves just after approving is refused at the token's first use, and a Device's kept answer never lets a leaver approve (#1160)", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    inClerk.delete(ALICE);
    const refused = await whoAmI(app, alices.device_token);
    expect({ status: refused.status, code: codeOf(refused) }).toEqual({
      status: 401,
      code: "bad_token",
    });

    const bobs = await issued(suite, app, clock, BOB, t);
    clock.at += MEMBERSHIP_MS;
    expect((await whoAmI(app, bobs.device_token)).status).toBe(200);
    inClerk.delete(BOB);
    const codes = await started(app, t);
    expect((await approve(app, BOB, t, codes.user_code)).status).toBe(403);
  });

  it("refuses an approval with 503 membership_unchecked while Clerk can't be read, leaving the code unapproved (#1160)", async () => {
    const { app, clock } = devicesApp(suite, {
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: () => Promise.reject(new Error("Clerk is down")),
      }),
    });
    const t = await team();
    const codes = await started(app, t);
    const refused = await approve(app, ALICE, t, codes.user_code);
    expect({
      status: refused.status,
      code: DeviceApiError.parse(refused.body).code,
      retryAfter: refused.retryAfter,
    }).toEqual({ status: 503, code: "membership_unchecked", retryAfter: "60" });
    clock.at += 5_000;
    expect((await poll(app, codes.device_code)).status).toBe(202);
  });

  it("checks an approval's body and the wrong-code limit before asking Clerk: a held person, a junk body and an oversized one make no Clerk call (#1160)", async () => {
    const asked: string[] = [];
    const { app } = devicesApp(suite, { wrapClerk: countingClerk(asked) });
    const t = await team();
    const codes = await started(app, t);
    for (let i = 0; i < 10; i++) {
      expect((await approve(app, CAROL, t, "ZZZZ-ZZZZ")).status).toBe(404);
    }
    asked.length = 0;

    expect((await approve(app, CAROL, t, codes.user_code)).status).toBe(429);
    const approveBody = (body: unknown) =>
      call(app, suite.key, "POST", "/api/me/device-codes/approve", { as: ALICE, teamId: t, body });
    expect((await approveBody({ userCode: 5 })).status).toBe(400);
    expect((await approveBody({ userCode: "x".repeat(DEVICE_CODE_BODY_LIMIT_BYTES) })).status).toBe(
      413,
    );
    expect(asked).toEqual([]);
  });

  it("asks Clerk about one person's approvals at most 20 times a minute: the 21st is held with 429 rate_limited before Clerk, a real code too (#1160)", async () => {
    const asked: string[] = [];
    const { app, clock } = devicesApp(suite, { wrapClerk: countingClerk(asked) });
    const t = await team();
    const codes = await started(app, t);
    for (let i = 0; i < 20; i++) {
      expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    }
    const held = await approve(app, ALICE, t, codes.user_code);
    expect({
      status: held.status,
      code: DeviceApiError.parse(held.body).code,
      retryAfter: held.retryAfter,
    }).toEqual({ status: 429, code: "rate_limited", retryAfter: "60" });
    expect(asked).toHaveLength(20);
    clock.at += 60_000;
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
  });

  it("never counts an approval refused in a Clerk outage as a wrong code: 10 of them leave the person's approvals open (#1160)", async () => {
    const down = { on: true };
    const { app } = devicesApp(suite, {
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: (organizationId, userId) =>
          down.on
            ? Promise.reject(new Error("Clerk is down"))
            : clerk.invitedRole(organizationId, userId),
      }),
    });
    const t = await team();
    const codes = await started(app, t);
    for (let i = 0; i < 10; i++) {
      expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(503);
    }
    down.on = false;
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
  });

  it("keeps an unreadable answer for 10 seconds, still answering 503, so a Clerk outage costs one call per person in that time (#1160)", async () => {
    const asked: string[] = [];
    const down = { on: false };
    const { app, clock } = devicesApp(suite, {
      wrapClerk: (clerk) =>
        countingClerk(asked)({
          ...clerk,
          invitedRole: (organizationId, userId) =>
            down.on
              ? Promise.reject(new Error("Clerk is down"))
              : clerk.invitedRole(organizationId, userId),
        }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    clock.at += MEMBERSHIP_MS;
    down.on = true;
    asked.length = 0;

    const heartbeat = () =>
      device(app, "POST", "/device/heartbeat", { token: alices.device_token });
    const together = await Promise.all([
      heartbeat(),
      heartbeat(),
      whoAmI(app, alices.device_token),
    ]);
    expect(together.map((answer) => answer.status)).toEqual([503, 503, 503]);
    clock.at += 9_999;
    expect((await heartbeat()).status).toBe(503);
    expect(asked).toEqual([ALICE]);

    clock.at += 1;
    expect((await heartbeat()).status).toBe(503);
    expect(asked).toEqual([ALICE, ALICE]);
    down.on = false;
    clock.at += 10_000;
    expect((await heartbeat()).status).toBe(204);
  });

  it("lets a fresh approval's answer replace a kept left: a person Clerk lists again gets their Devices back at once, the new one too (#1160)", async () => {
    const away = { on: false };
    const { app, clock } = devicesApp(suite, {
      wrapClerk: (clerk) => ({
        ...clerk,
        invitedRole: (organizationId, userId) =>
          away.on && userId === ALICE
            ? Promise.resolve(null)
            : clerk.invitedRole(organizationId, userId),
      }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    clock.at += MEMBERSHIP_MS;
    // Clerk's one-person read says she's gone, but the list the leave step reads still holds her (she's rejoined, or it
    // lags), so nothing is dropped and the `left` is kept.
    away.on = true;
    expect((await whoAmI(app, alices.device_token)).status).toBe(401);
    expect((await deviceRows(t)).map((row) => row.id)).toContain(alices.device_id);
    away.on = false;

    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;
    const polled = await poll(app, codes.device_code);
    expect(polled.status).toBe(201);
    const fresh = DeviceTokenIssued.parse(polled.body);
    expect((await whoAmI(app, fresh.device_token)).status).toBe(200);
    expect((await whoAmI(app, alices.device_token)).status).toBe(200);
  });

  it("still refuses a leaver's token with 401 bad_token when the leave step's database work throws, logging it with the Team (#1160)", async () => {
    const { app, clock, inClerk, memberLines } = devicesApp(suite, {
      wrap: (devices) => ({
        ...devices,
        closeLeaversDevices: () => Promise.reject(new Error("deadlock detected")),
      }),
    });
    const t = await team();
    const alices = await issued(suite, app, clock, ALICE, t);
    inClerk.delete(ALICE);
    clock.at += MEMBERSHIP_MS;

    const refused = await whoAmI(app, alices.device_token);
    expect({ status: refused.status, code: codeOf(refused) }).toEqual({
      status: 401,
      code: "bad_token",
    });
    expect(memberLines.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({
        team: t,
        severity: "ERROR",
        message: expect.stringContaining("leave step") as unknown,
      }),
    );
  });

  it("drops two leavers while the second's poll links them to the first's pseudonym, never a deadlock (#851)", async () => {
    // Without the leave step's close (#1063): it takes the Team's Findings lock before any row, as the poll does, so
    // with it the two take turns on that lock and never reach the rows #851's lock keeps in order.
    const { app, clock, inClerk } = devicesApp(suite, { closesLeavers: false });
    const t = await team();
    await typeLink(app, ALICE, t, LAPTOP_USER);
    const codes = await startedAs(app, t, LAPTOP_USER);
    expect((await approve(app, BOB, t, codes.user_code)).status).toBe(204);
    clock.at += 5_000;

    // Bob's member row held `for share` by another session, and the leave step queued on it. Without #851's lock, the
    // step deletes Alice first (she sorts first), her link with her, then queues on Bob's row; Bob's poll takes his row
    // alongside the gate, then queues on Alice's deleted link, so `queued(2)` sees both, and ending the gate deadlocks
    // them. With the lock, the step queues on Bob's row before any delete; the poll reads Alice's link and finishes,
    // so `queued(2, polled)` returns because the poll settled.
    const gate = await heldOpen(t, "select 1 from team_members where user_id = $1 for share", [
      BOB,
    ]);
    let answers: [Awaited<ReturnType<typeof poll>>, Awaited<ReturnType<typeof leaving>>];
    try {
      const listed = leaving(suite, app, inClerk, t, [ALICE, BOB]);
      await gate.queued(1);
      const polled = poll(app, codes.device_code);
      await gate.queued(2, polled);
      await gate.end("rollback");
      answers = await Promise.all([polled, listed]);
    } finally {
      await gate.end("rollback");
    }

    const [polled, listed] = answers;
    if (polled.status === 201) {
      expect(["pending", "verified"]).toContain(DeviceTokenIssued.parse(polled.body).link);
    } else {
      expect({ status: polled.status, code: codeOf(polled) }).toEqual({
        status: 404,
        code: "no_such_code",
      });
    }
    expect(listed.status).toBe(200);
    const listedIds = MembersBody.parse(listed.body).members.map((member) => member.userId);
    expect(listedIds).not.toContain(ALICE);
    expect(listedIds).not.toContain(BOB);
    expect(
      await withTeam(t, (tx) =>
        tx.selectFrom("team_members").select("user_id").orderBy("user_id").execute(),
      ),
    ).toEqual([{ user_id: ADMIN }, { user_id: CAROL }]);
    expect(await deviceRows(t)).toEqual([]);
    expect(await linkRows(t)).toEqual([]);
    expect(await claimRows(t)).toEqual([]);
    expect(await requestRows(t)).toEqual([]);
    expect(
      await withTeam(t, (tx) =>
        tx
          .selectFrom("role_history")
          .select(["user_id", "role_before", "role_after", "change", "actor_id"])
          .where("change", "=", "left")
          .orderBy("user_id")
          .execute(),
      ),
    ).toEqual([leftRow(ALICE, "member"), leftRow(BOB, "member")]);
  });
});

it("keeps each Team to its own Devices and requests (ADR 0006)", async () => {
  const { app, clock } = devicesApp(suite);
  const [a, b] = [await team(), await team()];
  await issued(suite, app, clock, ALICE, a);
  await started(app, a);
  const seen = await withTeam(b, async (tx) => ({
    devices: await tx.$extendTables<DeviceTables>().selectFrom("devices").selectAll().execute(),
    requests: await tx
      .$extendTables<DeviceTables>()
      .selectFrom("device_code_requests")
      .selectAll()
      .execute(),
  }));
  expect(seen).toEqual({ devices: [], requests: [] });
  expect(await deviceRows(a)).toHaveLength(1);
  expect(await requestRows(a)).toHaveLength(1);
});
