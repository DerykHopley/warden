// A Device's Laptop profile (Guard Local spec #562, story 11; #827, #1093): `GET /api/v1/device/profile` takes the
// Device token and answers the allowed orgs of the Laptop profile the Device's person holds, read in the token's Team,
// so a Personal device sends only the agents signed in to one of them. A Company device's answer also carries the
// profile's Langfuse target (its host and its Application key, opened with the server's profile secrets key); a
// Personal device's never does, and its key isn't opened. Clerk is a fake membership list; the database is the suite's
// real one, each case with Teams of its own.
import { randomBytes, randomUUID } from "node:crypto";
import { DeviceProfileBody, type LaptopProfileCreateBody } from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createLaptopProfiles,
  type LaptopProfileTables,
} from "../src/modules/guard/laptop-profiles.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ALICE,
  BOB,
  codeOf,
  device,
  devicesApp,
  type DeviceSuite,
  issued,
  leave,
  linked,
  ORG_A,
  ORG_B,
  PROFILE_SECRETS_KEY,
  teamWithProfile,
} from "./device-fixtures.ts";
import { ADMIN, call, takeAway, testKey } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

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

/** A Langfuse host and Application key of their own, so no answer or log line can match another case's. */
function targetFields() {
  const id = randomUUID();
  return {
    langfuseHost: `https://langfuse-${id}.example.com`,
    applicationKey: { publicKey: `pk-lf-${id}`, secretKey: `sk-lf-${id}` },
  } satisfies Partial<LaptopProfileCreateBody>;
}

/** The answer's Langfuse target, as the Device API carries `fields`. */
const targetOf = (fields: ReturnType<typeof targetFields>) => ({
  host: fields.langfuseHost,
  public_key: fields.applicationKey.publicKey,
  secret_key: fields.applicationKey.secretKey,
});

/** The Team's only Laptop profile's id. */
async function onlyProfileId(t: string) {
  const [profile, ...more] = await createLaptopProfiles({
    withTeam,
    profileSecretsKey: PROFILE_SECRETS_KEY,
  }).list(t);
  expect(more).toEqual([]);
  return profile!.id;
}

/** An Admin changes the Device's kind. */
async function setKind(
  app: Parameters<typeof device>[0],
  t: string,
  deviceId: string,
  kind: "company" | "personal",
) {
  const changed = await call(app, suite.key, "PUT", `/api/team/devices/${deviceId}/kind`, {
    as: ADMIN,
    teamId: t,
    body: { kind },
  });
  expect(changed.status).toBe(204);
}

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
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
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
    const fieldsA = targetFields();
    const fieldsB = targetFields();
    const teamA = await teamWithProfile(suite, [ORG_A], [], { profile: fieldsA });
    const teamB = await teamWithProfile(suite, [ORG_B], [], { profile: fieldsB });
    const a = await linked(suite, app, clock, teamA);
    const b = await linked(suite, app, clock, teamB);
    expect(DeviceProfileBody.parse((await profileOf(app, a.device_token)).body)).toEqual({
      allowed_orgs: [ORG_A],
      langfuse: targetOf(fieldsA),
    });
    expect(DeviceProfileBody.parse((await profileOf(app, b.device_token)).body)).toEqual({
      allowed_orgs: [ORG_B],
      langfuse: targetOf(fieldsB),
    });
  });
});

describe("GET /device/profile's Langfuse target (#1093)", () => {
  it("answers a Company device its profile's host and Application key, and the same person's Personal device null", async () => {
    const { app, clock } = devicesApp(suite);
    const fields = targetFields();
    const t = await teamWithProfile(suite, [ORG_A], [], { profile: fields });
    const company = await linked(suite, app, clock, t, "company");
    const personal = await linked(suite, app, clock, t, "personal");

    const companyAnswer = await profileOf(app, company.device_token);
    expect(companyAnswer.status).toBe(200);
    expect(DeviceProfileBody.parse(companyAnswer.body)).toEqual({
      allowed_orgs: [ORG_A],
      langfuse: targetOf(fields),
    });

    const personalAnswer = await profileOf(app, personal.device_token);
    expect(personalAnswer.status).toBe(200);
    expect(DeviceProfileBody.parse(personalAnswer.body)).toEqual({
      allowed_orgs: [ORG_A],
      langfuse: null,
    });
    expect(personalAnswer.text).not.toContain(fields.applicationKey.publicKey);
    expect(personalAnswer.text).not.toContain(fields.applicationKey.secretKey);
    expect(personalAnswer.text).not.toContain(fields.langfuseHost);
  });

  it.each(["company", "personal"])(
    "answers a %s device's profile with Cache-Control: no-store",
    async (kind) => {
      const { app, clock } = devicesApp(suite);
      const t = await teamWithProfile(suite, [ORG_A]);
      const { device_token } = await linked(suite, app, clock, t, kind);
      const answer = await profileOf(app, device_token);
      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
    },
  );

  it("follows an Admin's kind change on the next read: Company to Personal drops the target, and back brings it", async () => {
    const { app, clock } = devicesApp(suite);
    const fields = targetFields();
    const t = await teamWithProfile(suite, [ORG_A], [], { profile: fields });
    const laptop = await linked(suite, app, clock, t, "company");
    const langfuseNow = async () =>
      DeviceProfileBody.parse((await profileOf(app, laptop.device_token)).body).langfuse;

    expect(await langfuseNow()).toEqual(targetOf(fields));
    await setKind(app, t, laptop.device_id, "personal");
    expect(await langfuseNow()).toBeNull();
    await setKind(app, t, laptop.device_id, "company");
    expect(await langfuseNow()).toEqual(targetOf(fields));
  });

  it("answers the replaced Application key after an Admin edit gives a new one, keeps it when the edit leaves it out, and never sends it to a host an edit moves to without a new key (#1670)", async () => {
    const { app, clock } = devicesApp(suite, { laptopProfiles: true });
    const first = targetFields();
    const t = await teamWithProfile(suite, [ORG_A], [], { profile: first });
    const id = await onlyProfileId(t);
    const laptop = await linked(suite, app, clock, t, "company");
    const langfuseNow = async () =>
      DeviceProfileBody.parse((await profileOf(app, laptop.device_token)).body).langfuse;
    const [stored] = await createLaptopProfiles({
      withTeam,
      profileSecretsKey: PROFILE_SECRETS_KEY,
    }).list(t);
    const { name, agents, mode, allowedOrgs, langfuseHost } = stored!;
    const whole = { name, agents, mode, allowedOrgs, langfuseHost };
    const edit = (body: unknown) =>
      call(app, suite.key, "PUT", `/api/team/laptop-profiles/${id}`, {
        as: ADMIN,
        teamId: t,
        body,
      });

    const second = targetFields();
    expect((await edit({ ...whole, applicationKey: second.applicationKey })).status).toBe(200);
    expect(await langfuseNow()).toEqual({ ...targetOf(second), host: first.langfuseHost });

    expect((await edit({ ...whole, name: `${name} kept` })).status).toBe(200);
    expect(await langfuseNow()).toEqual({ ...targetOf(second), host: first.langfuseHost });

    const third = targetFields();
    expect((await edit({ ...whole, langfuseHost: third.langfuseHost })).status).toBe(400);
    expect(await langfuseNow()).toEqual({ ...targetOf(second), host: first.langfuseHost });
    expect((await edit({ ...whole, ...third })).status).toBe(200);
    expect(await langfuseNow()).toEqual(targetOf(third));
  });

  it("answers a Company device whose person's profile has no Langfuse a null target, and logs nothing (#1221)", async () => {
    const { app, clock, routeLines } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A], [], {
      profile: { langfuseHost: null, applicationKey: undefined },
    });
    const { device_token } = await linked(suite, app, clock, t, "company");

    const answer = await profileOf(app, device_token);

    expect(answer.status).toBe(200);
    expect(DeviceProfileBody.parse(answer.body)).toEqual({ allowed_orgs: [ORG_A], langfuse: null });
    expect(routeLines).toEqual([]);
  });

  it("answers a null target on the next read after an Admin's edit clears the profile's Langfuse (#1221)", async () => {
    const { app, clock, routeLines } = devicesApp(suite, { laptopProfiles: true });
    const fields = targetFields();
    const t = await teamWithProfile(suite, [ORG_A], [], { profile: fields });
    const id = await onlyProfileId(t);
    const laptop = await linked(suite, app, clock, t, "company");
    const langfuseNow = async () =>
      DeviceProfileBody.parse((await profileOf(app, laptop.device_token)).body).langfuse;
    expect(await langfuseNow()).toEqual(targetOf(fields));
    const [stored] = await createLaptopProfiles({
      withTeam,
      profileSecretsKey: PROFILE_SECRETS_KEY,
    }).list(t);
    const { name, agents, mode, allowedOrgs } = stored!;

    const cleared = await call(app, suite.key, "PUT", `/api/team/laptop-profiles/${id}`, {
      as: ADMIN,
      teamId: t,
      body: { name, agents, mode, allowedOrgs, langfuseHost: null },
    });

    expect(cleared.status).toBe(200);
    expect(await langfuseNow()).toBeNull();
    expect(routeLines).toEqual([]);
  });

  it("answers each person the target of the profile they hold, in a Team with two", async () => {
    const { app, clock } = devicesApp(suite);
    const alices = targetFields();
    const bobs = targetFields();
    const t = await teamWithProfile(suite, [ORG_A], [[BOB, "member"]], { profile: alices });
    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: PROFILE_SECRETS_KEY });
    const created = await profiles.create(
      t,
      laptopProfileInput({ allowedOrgs: [ORG_B], ...bobs }),
      ADMIN,
    );
    if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
    expect(await profiles.give(t, BOB, created.profile.id, ADMIN)).toBe("given");

    const alice = await linked(suite, app, clock, t, "company");
    const bob = await issued(suite, app, clock, BOB, t, "company");
    expect(DeviceProfileBody.parse((await profileOf(app, alice.device_token)).body)).toEqual({
      allowed_orgs: [ORG_A],
      langfuse: targetOf(alices),
    });
    expect(DeviceProfileBody.parse((await profileOf(app, bob.device_token)).body)).toEqual({
      allowed_orgs: [ORG_B],
      langfuse: targetOf(bobs),
    });
  });

  it("answers a Company device's allowed orgs with a null target when this server has no profile secrets key", async () => {
    const { app, clock, routeLines } = devicesApp(suite, { profileSecretsKey: null });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t, "company");
    const answer = await profileOf(app, device_token);
    expect(answer.status).toBe(200);
    expect(DeviceProfileBody.parse(answer.body)).toEqual({ allowed_orgs: [ORG_A], langfuse: null });
    expect(routeLines).toEqual([]);
  });

  it.each([
    ["sealed under another key", async () => {}, randomBytes(32)],
    [
      "whose sealed bytes are spoilt",
      async (t: string) => {
        await withTeam(t, (tx) =>
          tx
            .$extendTables<LaptopProfileTables>()
            .updateTable("laptop_profiles")
            .set({ application_key: randomBytes(64) })
            .execute(),
        );
      },
      PROFILE_SECRETS_KEY,
    ],
  ])(
    "answers a Company device a null target for a key %s, and logs one line naming only the profile",
    async (_name, spoil, sealedWith) => {
      const { app, clock, lines, routeLines } = devicesApp(suite);
      const fields = targetFields();
      const t = await teamWithProfile(suite, [ORG_A], [], { profile: fields, sealedWith });
      await spoil(t);
      const id = await onlyProfileId(t);
      const { device_token } = await linked(suite, app, clock, t, "company");

      const answer = await profileOf(app, device_token);
      expect(answer.status).toBe(200);
      expect(DeviceProfileBody.parse(answer.body)).toEqual({
        allowed_orgs: [ORG_A],
        langfuse: null,
      });
      expect(routeLines).toHaveLength(1);
      expect(JSON.parse(routeLines[0]!)).toMatchObject({ severity: "WARNING", profile: id });
      const logged = [...lines, ...routeLines].join("");
      expect(logged).not.toContain("pk-lf-");
      expect(logged).not.toContain("sk-lf-");
      expect(logged).not.toContain(fields.langfuseHost);
    },
  );

  it("never opens a Personal device's key: one that wouldn't open answers null and logs nothing", async () => {
    const { app, clock, routeLines } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A], [], { sealedWith: randomBytes(32) });
    const { device_token } = await linked(suite, app, clock, t, "personal");
    const answer = await profileOf(app, device_token);
    expect(answer.status).toBe(200);
    expect(DeviceProfileBody.parse(answer.body)).toEqual({ allowed_orgs: [ORG_A], langfuse: null });
    expect(routeLines).toEqual([]);
  });
});
