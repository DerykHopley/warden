// A Device's heartbeat (Guard Local spec #562, story 10; #824): `POST /api/v1/device/heartbeat` takes the Device token
// and no body, sets the Device's `last_seen_at` to the routes' clock, and is never a Scan. `GET /api/v1/device` answers
// that time. Clerk is a fake membership list; the database is the suite's real one, each case with Teams of its own;
// one test clock drives the Devices store and the limits.
import { randomBytes } from "node:crypto";
import { DeviceApiError, DeviceBody } from "@warden/contracts";
import type { Hono } from "hono";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import { NO_LAPTOP_PROFILE } from "../src/modules/guard/device-routes.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ACCEPTING_SHA,
  ALICE,
  codeOf,
  device,
  devicesApp,
  type DeviceSuite,
  lastSeen,
  leave,
  linked,
  ORG_A,
  ORG_B,
  reportOf,
  teamWithProfile,
} from "./device-fixtures.ts";
import { makeLaptopProfile, testKey } from "./helpers.ts";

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

const findings = () => createFindings({ withTeam, moveRules: MOVE_RULES });

const heartbeat = (app: App, token: string | undefined, body?: unknown) =>
  device(app, "POST", "/device/heartbeat", { token, body });

/** `GET /api/v1/device`'s answer, read as a DeviceBody. */
async function whoAmI(app: App, token: string) {
  const answer = await device(app, "GET", "/device", { token });
  expect(answer.status).toBe(200);
  return DeviceBody.parse(answer.body);
}

/** How many Scans the Team has. */
const scanCount = async (team: string) =>
  (await withTeam(team, (tx) => tx.selectFrom("scans").select("id").execute())).length;

describe("a heartbeat", () => {
  it("answers 204 with no body, and GET /device then answers the clock's time as last_seen_at", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect((await whoAmI(app, device_token)).last_seen_at).toBeNull();

    clock.at += 60_000;
    const answer = await heartbeat(app, device_token);
    expect(answer.status).toBe(204);
    expect(answer.text).toBe("");
    const seenAt = new Date(clock.at).toISOString();
    clock.at += 60_000;
    expect(await whoAmI(app, device_token)).toEqual({
      device_id,
      kind: "company",
      last_seen_at: seenAt,
    });
    // Reading it isn't being seen.
    clock.at += 60_000;
    expect((await whoAmI(app, device_token)).last_seen_at).toBe(seenAt);
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: new Date(seenAt) });
  });

  it("ignores a body sent with it, even one that isn't JSON", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    expect((await heartbeat(app, device_token, "{")).status).toBe(204);
    expect((await heartbeat(app, device_token, { team: "org_other" })).status).toBe(204);
    expect((await whoAmI(app, device_token)).last_seen_at).toBe(new Date(clock.at).toISOString());
  });

  it("makes no Scan and changes no Finding", async () => {
    const { app, clock } = devicesApp(suite, { acceptedHashes: ACCEPTING_SHA });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    const report = await device(app, "POST", "/device/reports", {
      token: device_token,
      body: reportOf(ORG_B),
    });
    expect(report.status).toBe(204);
    const before = await findings().list(t);
    expect(before).toHaveLength(1);

    clock.at += 60_000;
    expect((await heartbeat(app, device_token)).status).toBe(204);
    expect(await scanCount(t)).toBe(1);
    expect(await findings().list(t)).toEqual(before);
  });
});

describe("the Device token", () => {
  it.each([
    ["no token", undefined],
    ["an unknown token", `org_x.${randomBytes(32).toString("base64url")}`],
  ])("answers 401 bad_token for %s", async (_name, token) => {
    const { app } = devicesApp(suite);
    const answer = await heartbeat(app, token);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token for the token of a person who has left the Team", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    await leave(suite, app, inClerk, t, ALICE);
    const answer = await heartbeat(app, device_token);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token, writing nothing, when the Device goes in a leave after the token check", async () => {
    const before: { run?: () => Promise<void> } = {};
    const { app, clock, inClerk } = devicesApp(suite, {
      wrap: (devices) => ({
        ...devices,
        seen: async (seenDevice, at) => {
          await before.run?.();
          return devices.seen(seenDevice, at);
        },
      }),
    });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    before.run = () => leave(suite, app, inClerk, t, ALICE);
    const answer = await heartbeat(app, device_token);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
    expect(await lastSeen(suite, t)).toEqual({});
  });
});

describe("a Device whose person has no Laptop profile (#870)", () => {
  it("a Device whose person has no profile is refused until they're given one", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    clock.at += 60_000;
    expect((await heartbeat(app, device_token)).status).toBe(204);
    const seen = await lastSeen(suite, t);
    expect(seen).toEqual({ [device_id]: new Date(clock.at) });
    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: undefined });
    expect(await profiles.takeAway(t, ALICE)).toBe("taken");

    clock.at += 60_000;
    for (const refused of [
      await heartbeat(app, device_token),
      await device(app, "GET", "/device", { token: device_token }),
    ]) {
      expect(refused.status).toBe(403);
      expect(DeviceApiError.parse(refused.body)).toEqual({
        error: NO_LAPTOP_PROFILE,
        code: "no_laptop_profile",
      });
    }
    expect(await lastSeen(suite, t)).toEqual(seen);

    // Given a profile again, the same token works again.
    await makeLaptopProfile(withTeam, t, [ALICE]);
    expect((await heartbeat(app, device_token)).status).toBe(204);
    expect(await whoAmI(app, device_token)).toEqual({
      device_id,
      kind: "company",
      last_seen_at: new Date(clock.at).toISOString(),
    });
  });
});

describe("Team isolation", () => {
  it("never sets last_seen_at on another Team's Device", async () => {
    const { app, clock } = devicesApp(suite);
    const teamA = await teamWithProfile(suite, [ORG_A]);
    const teamB = await teamWithProfile(suite, [ORG_A]);
    const a = await linked(suite, app, clock, teamA);
    const b = await linked(suite, app, clock, teamB);
    clock.at += 60_000;
    expect((await heartbeat(app, a.device_token)).status).toBe(204);
    expect(await lastSeen(suite, teamA)).toEqual({ [a.device_id]: new Date(clock.at) });
    expect(await lastSeen(suite, teamB)).toEqual({ [b.device_id]: null });
  });
});

describe("the heartbeat limits", () => {
  it("answers the 61st heartbeat from one Device in an hour 429 rate_limited with Retry-After", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    for (let i = 0; i < 60; i++) {
      expect((await heartbeat(app, device_token)).status).toBe(204);
    }
    const held = await heartbeat(app, device_token);
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("3600");
  });

  it("takes back the count of a heartbeat whose store call threw", async () => {
    const down = { on: false };
    const { app, clock } = devicesApp(suite, {
      wrap: (devices) => ({
        ...devices,
        seen: (seenDevice, at) =>
          down.on
            ? Promise.reject(new Error("The database is down"))
            : devices.seen(seenDevice, at),
      }),
    });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    for (let i = 0; i < 59; i++) {
      expect((await heartbeat(app, device_token)).status).toBe(204);
    }
    down.on = true;
    expect((await heartbeat(app, device_token)).status).toBe(500);
    down.on = false;
    expect((await heartbeat(app, device_token)).status).toBe(204);
  });
});
