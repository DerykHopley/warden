// A Device's Laptop profile (Guard Local spec #562, story 11; #827): `GET /api/v1/device/profile` takes the Device
// token and answers the allowed orgs of the Laptop profile the Device's person holds, read in the token's Team, so a
// Personal device sends only the agents signed in to one of them. Clerk is a fake membership list; the database is the
// suite's real one, each case with Teams of its own.
import { randomBytes } from "node:crypto";
import { DeviceProfileBody } from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ALICE,
  codeOf,
  device,
  devicesApp,
  type DeviceSuite,
  leave,
  linked,
  ORG_A,
  ORG_B,
  teamWithProfile,
} from "./device-fixtures.ts";
import { testKey } from "./helpers.ts";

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

const profileOf = (app: Parameters<typeof device>[0], token: string | undefined) =>
  device(app, "GET", "/device/profile", { token });

describe("GET /device/profile", () => {
  it("answers 200 with the person's profile's allowed orgs, in lower case", async () => {
    const { app, clock } = devicesApp(suite);
    // The profile is given in upper case; Warden stores and answers it in lower case.
    const t = await teamWithProfile(suite, [ORG_A.toUpperCase(), ORG_B]);
    const { device_token } = await linked(suite, app, clock, t, "personal");
    const answer = await profileOf(app, device_token);
    expect(answer.status).toBe(200);
    const body = DeviceProfileBody.parse(answer.body);
    expect([...body.allowed_orgs].sort()).toEqual([ORG_A, ORG_B].sort());
  });

  it("answers 403 no_laptop_profile when the person no longer holds one", async () => {
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    const laptopProfiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
    expect(await laptopProfiles.takeAway(t, ALICE)).toBe("taken");
    const answer = await profileOf(app, device_token);
    expect(answer.status).toBe(403);
    expect(codeOf(answer)).toBe("no_laptop_profile");
  });

  it.each([
    ["no token", undefined],
    ["an unknown token", `org_x.${randomBytes(32).toString("base64url")}`],
  ])("answers 401 bad_token for %s", async (_name, token) => {
    const { app } = devicesApp(suite);
    const answer = await profileOf(app, token);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token for the token of a person who has left the Team", async () => {
    const { app, clock, inClerk } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    await leave(suite, app, inClerk, t, ALICE);
    const answer = await profileOf(app, device_token);
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers Team A's token with Team A's profile, never Team B's", async () => {
    const { app, clock } = devicesApp(suite);
    const teamA = await teamWithProfile(suite, [ORG_A]);
    const teamB = await teamWithProfile(suite, [ORG_B]);
    const a = await linked(suite, app, clock, teamA);
    const b = await linked(suite, app, clock, teamB);
    expect(DeviceProfileBody.parse((await profileOf(app, a.device_token)).body)).toEqual({
      allowed_orgs: [ORG_A],
    });
    expect(DeviceProfileBody.parse((await profileOf(app, b.device_token)).body)).toEqual({
      allowed_orgs: [ORG_B],
    });
  });
});
