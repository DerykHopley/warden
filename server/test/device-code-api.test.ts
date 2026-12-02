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
} from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import type { ClerkOrganizations } from "../src/members.ts";
import { deviceRoutes } from "../src/modules/guard/device-routes.ts";
import { createDevices, type Devices, type DeviceTables } from "../src/modules/guard/devices.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, makeLaptopProfile, newTeam, noClerk, testApp, testKey } from "./helpers.ts";

const ALICE = "user_alice";
const BOB = "user_bob";
const CAROL = "user_carol";

/** The user code's alphabet: no 0, O, 1, I or L. */
const USER_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const HASH = /^[0-9a-f]{64}$/;

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
});

type App = Hono<AppEnv>;

/**
 * The app with the Devices routes on one test clock, and Clerk's membership list as `inClerk` holds it, so a case can
 * drop a person and let the leave step run. Each app counts its limits afresh. `wrap` swaps parts of the store, so a
 * case can make a call throw.
 */
function devicesApp(wrap: (devices: Devices) => Devices = (devices) => devices) {
  const clock = { at: Date.parse("2026-12-01T09:00:00Z") };
  const now = () => clock.at;
  const inClerk = new Set([ADMIN, ALICE, BOB, CAROL]);
  const clerk: ClerkOrganizations = { ...noClerk, memberIds: async () => [...inClerk] };
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    moduleRoutes: [
      deviceRoutes({
        devices: wrap(createDevices({ withTeam, now })),
        findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
        behindCloudRun: true,
        now,
      }),
    ],
  });
  return { app, lines, clock, inClerk };
}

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

/** Guard's Laptop profiles store, as an Admin's routes use it, to take a profile away. */
const laptopProfiles = () => createLaptopProfiles({ withTeam, profileSecretsKey: undefined });

/** A Device API request with no session: `body` as JSON (or as it is, a string), `token` as the bearer. */
async function device(
  app: App,
  method: string,
  path: string,
  { body, token, from = "203.0.113.7" }: { body?: unknown; token?: string; from?: string } = {},
) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": from,
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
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
  call(app, key, "POST", "/api/me/device-codes/approve", {
    as,
    teamId: team,
    body: { userCode },
  });

const whoAmI = (app: App, token?: string) => device(app, "GET", "/device", { token });

/** The refusal's code, read as a DeviceApiError. */
const codeOf = (answer: { body: unknown }) => DeviceApiError.parse(answer.body).code;

/** A Device for `as` in `team`: started, approved and polled, with the clock moved past the interval. */
async function issued(app: App, clock: { at: number }, as: string, team: string, kind = "company") {
  const codes = await started(app, team, kind);
  expect((await approve(app, as, team, codes.user_code)).status).toBe(204);
  clock.at += 5_000;
  const answer = await poll(app, codes.device_code);
  expect(answer.status).toBe(201);
  return DeviceTokenIssued.parse(answer.body);
}

const deviceRows = (team: string) =>
  withTeam(team, (tx) =>
    tx.$extendTables<DeviceTables>().selectFrom("devices").selectAll().orderBy("user_id").execute(),
  );

const requestRows = (team: string) =>
  withTeam(team, (tx) =>
    tx.$extendTables<DeviceTables>().selectFrom("device_code_requests").selectAll().execute(),
  );

/** Lets the leave step run: Clerk no longer lists `who`, then the Admin lists the Team's people. */
async function leave(app: App, inClerk: Set<string>, team: string, who: string): Promise<void> {
  inClerk.delete(who);
  expect(
    (await call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: team })).status,
  ).toBe(200);
}

describe("starting a device-code login", () => {
  it("answers 201 with a device code, a XXXX-XXXX user code, a 600 s expiry and a 5 s interval", async () => {
    const { app } = devicesApp();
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
    const { app } = devicesApp();
    const answer = await device(app, "POST", "/device-codes", { body });
    expect(answer.status).toBe(400);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
  });

  it("answers 404 no_such_team for a well-formed Team that doesn't exist, writing nothing", async () => {
    const { app } = devicesApp();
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
    const { app } = devicesApp();
    const codes = await started(app, await team());
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(202);
    expect(answer.text).toBe("");
  });

  it("approves a user code typed lower case without its hyphen, issues the token, and the token names the Device", async () => {
    const { app, clock } = devicesApp();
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
    expect(DeviceBody.parse(me.body)).toEqual({ device_id, kind: "company" });
  });

  it("gives the Device to the person who approved, in the Team they approved in", async () => {
    const { app, clock } = devicesApp();
    const t = await team();
    const { device_id } = await issued(app, clock, BOB, t, "personal");
    const rows = await deviceRows(t);
    expect(rows).toEqual([
      expect.objectContaining({ id: device_id, team_id: t, user_id: BOB, kind: "personal" }),
    ]);
  });

  it("stores only 64-hex hashes, and logs no code or token", async () => {
    const { app, lines, clock } = devicesApp();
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

describe("a code that isn't live", () => {
  it("answers 404 no_such_code once its token was issued", async () => {
    const { app, clock } = devicesApp();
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
    const { app } = devicesApp();
    const answer = await poll(app, code(await team()));
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("answers 404 no_such_code past expires_in, and deletes the request", async () => {
    const { app, clock } = devicesApp();
    const t = await team();
    const codes = await started(app, t);
    clock.at += 600_000;
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect(await requestRows(t)).toEqual([]);
  });

  it("is refused on approve once expired", async () => {
    const { app, clock } = devicesApp();
    const t = await team();
    const codes = await started(app, t);
    clock.at += 600_000;
    const answer = await approve(app, ALICE, t, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("is deleted by the Team's next start once expired", async () => {
    const { app, clock } = devicesApp();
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
  const { app, clock } = devicesApp();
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
    const { app } = devicesApp();
    const [a, b] = [await team(), await team()];
    const codes = await started(app, a);
    const answer = await approve(app, ALICE, b, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect((await requestRows(a)).map((row) => row.approved_by)).toEqual([null]);
  });

  // The code is read before the profile, so /device tells someone in the wrong Team that, not to ask for a profile.
  it("refuses another Team's code with 404 no_such_code for a person with no Laptop profile too", async () => {
    const { app } = devicesApp();
    const [a, b] = [await team(), await team([ADMIN])];
    const codes = await started(app, a);
    const answer = await approve(app, ALICE, b, codes.user_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
  });

  it("refuses Bob's approval of Alice's code with 409 already_approved, and takes Alice's again with 204", async () => {
    const { app } = devicesApp();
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
    const { app, clock } = devicesApp();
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
    const { app } = devicesApp();
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    expect(await laptopProfiles().takeAway(t, ALICE)).toBe("taken");

    const again = await approve(app, ALICE, t, codes.user_code);

    expect(again.status).toBe(403);
    expect(codeOf(again)).toBe("no_laptop_profile");
  });

  it("takes turns with an Admin taking the approver's profile away: the approval waits, then answers 403 no_laptop_profile", async () => {
    const { app } = devicesApp();
    const t = await team();
    const codes = await started(app, t);

    // The Admin's take-away, left open: it holds Alice's assignment row until it commits.
    const admin = poolAs("warden_app", inject("testDatabase"));
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('warden.team_id', $1, true)", [t]);
      await client.query(
        "delete from laptop_profile_assignments where team_id = $1 and user_id = $2",
        [t, ALICE],
      );
      const approved = approve(app, ALICE, t, codes.user_code);
      await waitUntilBlockedBy(client);
      await client.query("commit");

      const answer = await approved;
      expect(answer.status).toBe(403);
      expect(codeOf(answer)).toBe("no_laptop_profile");
      expect((await requestRows(t)).map((row) => row.approved_by)).toEqual([null]);
    } finally {
      client.release(true);
      await admin.end();
    }
  }, 10_000);

  it("doesn't count a no-profile refusal toward the wrong-code limit", async () => {
    const { app } = devicesApp();
    const t = await team([ADMIN]);
    const codes = await started(app, t);
    for (let i = 0; i < 12; i++) {
      expect(codeOf(await approve(app, CAROL, t, codes.user_code))).toBe("no_laptop_profile");
    }

    await makeLaptopProfile(withTeam, t, [CAROL]);
    expect((await approve(app, CAROL, t, codes.user_code)).status).toBe(204);
  });

  it("answers the app's usual 401 with no session", async () => {
    const { app } = devicesApp();
    const res = await app.request("/api/me/device-codes/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userCode: "ABCD-EFGH" }),
    });
    expect(res.status).toBe(401);
  });

  it("answers 400 for a body with no userCode", async () => {
    const { app } = devicesApp();
    const answer = await call(app, key, "POST", "/api/me/device-codes/approve", {
      as: ALICE,
      teamId: await team(),
      body: { code: "ABCD-EFGH" },
    });
    expect(answer.status).toBe(400);
  });
});

describe("the limits, each a 429 DeviceApiError with Retry-After", () => {
  it("holds the 11th start from one address in a minute, two addresses in one IPv6 /64 counted as one", async () => {
    const { app } = devicesApp();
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

  it("holds the 31st start for one Team in an hour, from different addresses", async () => {
    const { app } = devicesApp();
    const t = await team();
    for (let i = 0; i < 30; i++) {
      expect((await start(app, t, "company", `198.51.100.${i}`)).status).toBe(201);
    }
    const held = await start(app, t, "company", "198.51.100.200");
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("3600");
    expect((await start(app, await team(), "company", "198.51.100.201")).status).toBe(201);
  });

  it("answers slow_down to a second poll on one code within the interval", async () => {
    const { app, clock } = devicesApp();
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
    const { app } = devicesApp();
    const unknown = `${await team()}.${"B".repeat(43)}`;
    for (let i = 0; i < 120; i++) expect((await poll(app, unknown)).status).toBe(404);
    const held = await poll(app, unknown);
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("60");
  });

  it("holds a person's approval after 10 refused in 10 minutes, a real code too", async () => {
    const { app } = devicesApp();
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
    const { app, clock } = devicesApp();
    const t = await team();
    const { device_token } = await issued(app, clock, ALICE, t);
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
    const { app } = devicesApp((devices) => ({
      ...devices,
      start: (team, kind) => unlessDown(down, () => devices.start(team, kind)),
    }));
    const t = await team();
    for (let i = 0; i < 30; i++) {
      expect((await start(app, t, "company", `198.51.100.${i}`)).status).toBe(500);
    }
    down.on = false;
    expect((await start(app, t, "company", "198.51.100.200")).status).toBe(201);
  });

  it("gives a person's approval back when the store throws, so 10 failed approvals hold no count", async () => {
    const down = { on: true };
    const { app } = devicesApp((devices) => ({
      ...devices,
      approve: (team, userId, userCode) =>
        unlessDown(down, () => devices.approve(team, userId, userCode)),
    }));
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
    const { app } = devicesApp();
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
    const { app } = devicesApp();
    const answer = await whoAmI(app, token(await team()));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token for Team A's token with its Team part changed to Team B's", async () => {
    const { app, clock } = devicesApp();
    const [a, b] = [await team(), await team()];
    const { device_token } = await issued(app, clock, ALICE, a);
    // Team B with a Device of its own, so its rows aren't empty.
    await issued(app, clock, ALICE, b);
    const swapped = `${b}.${device_token.split(".")[1]}`;
    const answer = await whoAmI(app, swapped);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });
});

describe("a person leaving the Team (story 18)", () => {
  it("deletes their Devices, so their token answers 401, and keeps another person's", async () => {
    const { app, clock, inClerk } = devicesApp();
    const t = await team();
    const alices = await issued(app, clock, ALICE, t);
    const bobs = await issued(app, clock, BOB, t);
    await leave(app, inClerk, t, ALICE);
    const refused = await whoAmI(app, alices.device_token);
    expect(refused.status).toBe(401);
    expect(codeOf(refused)).toBe("bad_token");
    expect((await deviceRows(t)).map((row) => row.user_id)).toEqual([BOB]);
    expect((await whoAmI(app, bobs.device_token)).status).toBe(200);
  });

  it("deletes a request they approved, so its poll answers 404 no_such_code", async () => {
    const { app, clock, inClerk } = devicesApp();
    const t = await team();
    const codes = await started(app, t);
    expect((await approve(app, ALICE, t, codes.user_code)).status).toBe(204);
    await leave(app, inClerk, t, ALICE);
    expect(await requestRows(t)).toEqual([]);
    clock.at += 5_000;
    const answer = await poll(app, codes.device_code);
    expect(answer.status).toBe(404);
    expect(codeOf(answer)).toBe("no_such_code");
    expect(await deviceRows(t)).toEqual([]);
  });

  it("takes turns with a poll on a code they approved, never a deadlock: the poll answers 404 no_such_code", async () => {
    const { app, clock } = devicesApp();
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
});

/** Resolves once `check` holds, checking every 10 ms for up to 5 s. */
async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 500; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Gave up waiting after 5 s");
}

/** Resolves once another backend waits on a lock `client`'s open transaction holds. */
async function waitUntilBlockedBy(client: pg.PoolClient): Promise<void> {
  const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
  await waitUntil(async () => {
    const blocked = await client.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [rows[0]!.pid],
    );
    return blocked.rows[0]!.n > 0;
  });
}

it("keeps each Team to its own Devices and requests (ADR 0006)", async () => {
  const { app, clock } = devicesApp();
  const [a, b] = [await team(), await team()];
  await issued(app, clock, ALICE, a);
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
