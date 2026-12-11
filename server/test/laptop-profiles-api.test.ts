// A Team's Laptop profiles at the API (Guard Local spec #562, story 1; #807): an Admin creates, edits and lists them
// through `/api/team/laptop-profiles`, with the Application key sealed at rest and never answered. Leads and Members
// can't, another Team's profile is a 404, and with no WARDEN_PROFILE_SECRETS_KEY writes answer 503 while the list
// still answers. On the suite's shared database, each case with a Team of its own.
import { randomBytes, randomUUID } from "node:crypto";
import {
  LaptopProfile,
  LaptopProfileRefusalBody,
  LaptopProfilesBody,
  MeLaptopProfileBody,
  NoTeamBody,
  type ApplicationKey,
  type LaptopProfileEditBody,
} from "@warden/contracts";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings } from "../src/findings/index.ts";
import {
  LAPTOP_PROFILES_PATH,
  laptopProfileRoutes,
  MY_LAPTOP_PROFILE_PATH,
} from "../src/modules/guard/laptop-profile-routes.ts";
import {
  createLaptopProfiles,
  profileWithLangfuseOf,
  type LaptopProfileTables,
} from "../src/modules/guard/laptop-profiles.ts";
import { openApplicationKey } from "../src/modules/guard/profile-secrets.ts";
import { createStandingAcceptances } from "../src/modules/guard/standing-acceptances.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, sessionToken, testApp, testKey } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const LEAD = "user_lead";
const MEMBER = "user_member";
const SECRETS_KEY = randomBytes(32);
const SAME_ORG = randomUUID();

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(() => pool.end());

/** The app with the Laptop profiles routes, sealing with `profileSecretsKey` (undefined: not set up). */
const profilesApp = (
  { profileSecretsKey }: { profileSecretsKey: Buffer | undefined } = {
    profileSecretsKey: SECRETS_KEY,
  },
) =>
  testApp({
    publicPem,
    withTeam,
    moduleRoutes: [
      laptopProfileRoutes({
        laptopProfiles: createLaptopProfiles({ withTeam, profileSecretsKey }),
        standingAcceptances: createStandingAcceptances({ withTeam }),
        findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
      }),
    ],
  }).app;

const newProfilesTeam = () =>
  newTeam(withTeam, [
    [ADMIN, "admin"],
    [LEAD, "lead"],
    [MEMBER, "member"],
  ]);

/** A fresh Application key pair, each half unique to the case. */
const applicationKey = () => ({
  publicKey: `pk-lf-${randomUUID()}`,
  secretKey: `sk-lf-${randomUUID()}`,
});

/** A Laptop profile an Admin would send, with a name unique to the case unless given, and a Langfuse target. */
const profileBody = (
  over: Partial<LaptopProfileEditBody> = {},
): LaptopProfileEditBody & { applicationKey: ApplicationKey } => ({
  name: `Laptops ${randomUUID()}`,
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: [randomUUID()],
  langfuseHost: "https://cloud.langfuse.com",
  applicationKey: applicationKey(),
  ...over,
});

/** The Team's laptop_profiles rows, oldest first, read as that Team. */
const profileRows = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .$extendTables<LaptopProfileTables>()
      .selectFrom("laptop_profiles")
      .selectAll()
      .orderBy("created_at")
      .orderBy("id")
      .execute(),
  );

async function create(
  app: ReturnType<typeof profilesApp>,
  team: string,
  body: unknown = profileBody(),
) {
  return call(app, key, "POST", LAPTOP_PROFILES_PATH, { as: ADMIN, teamId: team, body });
}

describe("an Admin's Laptop profiles", () => {
  it("are created, listed oldest first and edited, and no answer or stored row holds the Application key", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const first = profileBody({ name: "  Contractors  ", mode: "block" });
    const second = profileBody({
      name: "Staff",
      allowedOrgs: [randomUUID(), randomUUID()],
      langfuseHost: "https://langfuse.example.com",
    });

    const created = await create(app, team, first);
    expect(created.status).toBe(201);
    const one = LaptopProfile.parse(created.body);
    expect(one).toEqual({
      id: one.id,
      name: "Contractors",
      agents: ["claude-code"],
      mode: "block",
      allowedOrgs: first.allowedOrgs,
      langfuseHost: "https://cloud.langfuse.com",
    });
    const two = LaptopProfile.parse((await create(app, team, second)).body);

    const listed = await call(app, key, "GET", LAPTOP_PROFILES_PATH, { as: ADMIN, teamId: team });
    expect(listed.status).toBe(200);
    expect(LaptopProfilesBody.parse(listed.body)).toMatchObject({
      profiles: [one, two],
      standingAcceptances: [],
    });

    const edited = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${one.id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...first, name: "Contractors (EU)", mode: "flag", applicationKey: undefined },
    });
    expect(edited.status).toBe(200);
    expect(LaptopProfile.parse(edited.body)).toEqual({
      ...one,
      name: "Contractors (EU)",
      mode: "flag",
    });

    const answers = [created.text, listed.text, edited.text];
    for (const text of answers) {
      for (const secret of ["pk-lf-", "sk-lf-", "applicationKey", "application_key"]) {
        expect(text).not.toContain(secret);
      }
    }

    const rows = await profileRows(team);
    expect(rows.map((row) => row.name)).toEqual(["Contractors (EU)", "Staff"]);
    for (const [row, body] of [
      [rows[0], first],
      [rows[1], second],
    ] as const) {
      const stored = row?.application_key?.toString("latin1") ?? "";
      expect(stored).not.toContain(body.applicationKey.publicKey);
      expect(stored).not.toContain(body.applicationKey.secretKey);
      for (const text of answers) {
        expect(text).not.toContain(row?.application_key?.toString("base64"));
        expect(text).not.toContain(row?.application_key?.toString("hex"));
      }
    }
    expect(rows[0]?.created_by).toBe(ADMIN);
    expect(rows[0]?.updated_by).toBe(ADMIN);
  });

  it("keep the stored pair when an edit leaves the Application key out, and seal a new one when it's given", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const [before] = await profileRows(team);
    const edit = (applicationKey?: ApplicationKey) =>
      call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
        as: ADMIN,
        teamId: team,
        body: { ...body, name: `${body.name} renamed`, applicationKey },
      });

    expect((await edit()).status).toBe(200);
    const [kept] = await profileRows(team);
    expect(kept?.application_key?.equals(before?.application_key ?? Buffer.alloc(0))).toBe(true);
    expect(
      openApplicationKey(
        SECRETS_KEY,
        { team, profile: id },
        kept?.application_key ?? Buffer.alloc(0),
      ),
    ).toEqual(body.applicationKey);

    const fresh = applicationKey();
    expect((await edit(fresh)).status).toBe(200);
    const [replaced] = await profileRows(team);
    expect(
      openApplicationKey(
        SECRETS_KEY,
        { team, profile: id },
        replaced?.application_key ?? Buffer.alloc(0),
      ),
    ).toEqual(fresh);
  });

  // #1670: a key meant for one Langfuse host never goes to another without being entered again.
  it("refuse an edit that moves the Langfuse host with no new Application key, and keep the profile as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const before = await profileRows(team);

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: {
        ...body,
        name: `${body.name} moved`,
        langfuseHost: "https://langfuse.example.com",
        applicationKey: undefined,
      },
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "applicationKey: is needed with a Langfuse host" });
    expect(await profileRows(team)).toEqual(before);
    expect(before[0]).toMatchObject({ langfuse_host: body.langfuseHost });
  });

  it("take an edit that moves the Langfuse host with a new Application key, which the profile's laptops then get for the new host", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: SECRETS_KEY });
    expect(await profiles.give(team, MEMBER, id, ADMIN)).toBe("given");
    const fresh = applicationKey();

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, langfuseHost: "https://langfuse.example.com", applicationKey: fresh },
    });

    expect(res.status).toBe(200);
    expect(LaptopProfile.parse(res.body).langfuseHost).toBe("https://langfuse.example.com");
    // What a heartbeat reads for the profile's laptops: the new host, with the new key opened under the profile.
    const read = await withTeam(team, (tx) => profileWithLangfuseOf(tx, MEMBER));
    expect(read?.langfuse).toMatchObject({ profileId: id, host: "https://langfuse.example.com" });
    expect(
      openApplicationKey(
        SECRETS_KEY,
        { team, profile: id },
        read?.langfuse?.sealedKey ?? Buffer.alloc(0),
      ),
    ).toEqual(fresh);
  });

  it("seal a new pair under the stored id when an edit names the profile in capitals", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const fresh = applicationKey();

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id.toUpperCase()}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, applicationKey: fresh },
    });

    expect(res.status).toBe(200);
    expect(LaptopProfile.parse(res.body).id).toBe(id);
    const [row] = await profileRows(team);
    expect(
      openApplicationKey(
        SECRETS_KEY,
        { team, profile: id },
        row?.application_key ?? Buffer.alloc(0),
      ),
    ).toEqual(fresh);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an empty name", { name: "   " }, "name"],
    ["a name over 80 characters", { name: "n".repeat(81) }, "name"],
    ["a name holding a NUL", { name: "a\0b" }, "name"],
    ["an agent Guard Local doesn't watch", { agents: ["cursor"] }, "agents"],
    ["no agents", { agents: [] }, "agents"],
    ["a mode that isn't flag or block", { mode: "warn" }, "mode"],
    ["no allowed orgs", { allowedOrgs: [] }, "allowedOrgs"],
    [
      "21 allowed orgs",
      { allowedOrgs: Array.from({ length: 21 }, () => randomUUID()) },
      "allowedOrgs",
    ],
    ["an allowed org that isn't a UUID", { allowedOrgs: ["acme"] }, "allowedOrgs"],
    [
      "the same allowed org twice, once in capitals",
      { allowedOrgs: [SAME_ORG, SAME_ORG.toUpperCase()] },
      "allowedOrgs",
    ],
    ["an http:// Langfuse host", { langfuseHost: "http://cloud.langfuse.com" }, "langfuseHost"],
    [
      "a Langfuse host with a path",
      { langfuseHost: "https://cloud.langfuse.com/api" },
      "langfuseHost",
    ],
    ["a Langfuse host that isn't a URL", { langfuseHost: "not a url" }, "langfuseHost"],
    [
      "a public key without its prefix",
      { applicationKey: { publicKey: "lf-1", secretKey: "sk-lf-1" } },
      "applicationKey.publicKey",
    ],
    [
      "a secret key without its prefix",
      { applicationKey: { publicKey: "pk-lf-1", secretKey: "lf-1" } },
      "applicationKey.secretKey",
    ],
    [
      "a public key over 256 characters",
      { applicationKey: { publicKey: `pk-lf-${"a".repeat(251)}`, secretKey: "sk-lf-1" } },
      "applicationKey.publicKey",
    ],
    [
      "a secret key over 256 characters",
      { applicationKey: { publicKey: "pk-lf-1", secretKey: `sk-lf-${"a".repeat(251)}` } },
      "applicationKey.secretKey",
    ],
    ["no Application key on a create", { applicationKey: undefined }, "applicationKey"],
  ])("refuse %s with a 400 naming the field, and write nothing", async (_name, over, field) => {
    const app = profilesApp();
    const team = await newProfilesTeam();

    const res = await create(app, team, { ...profileBody(), ...over });

    expect(res.status).toBe(400);
    // The field, or one item of it (`allowedOrgs.0`).
    expect((res.body as { error: string }).error).toMatch(
      new RegExp(`^${field.replace(".", "\\.")}(\\.\\d+)?: `),
    );
    expect(await profileRows(team)).toEqual([]);
  });

  it("refuse a bad field on an edit with a 400 naming it, and leave the profile as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const [before] = await profileRows(team);

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, langfuseHost: "http://cloud.langfuse.com" },
    });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toMatch(/^langfuseHost: /);
    expect(await profileRows(team)).toEqual([before]);
  });

  it("refuse a Langfuse host that isn't a URL on an edit with a 400 naming it, and leave the profile as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const [before] = await profileRows(team);

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, langfuseHost: "not a url" },
    });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toMatch(/^langfuseHost: /);
    expect(await profileRows(team)).toEqual([before]);
  });

  it("refuse a name holding a NUL on an edit with a 400 naming it, and leave the profile as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const [before] = await profileRows(team);

    const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, name: "a\0b" },
    });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe(
      "name: holds a NUL character, which Warden can't store",
    );
    expect(await profileRows(team)).toEqual([before]);
  });

  it("refuse a name the Team already uses, on a create or an edit, with a 409 name_taken", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    await create(app, team, profileBody({ name: "Contractors" }));
    const staff = profileBody({ name: "Staff" });
    const { id } = LaptopProfile.parse((await create(app, team, staff)).body);

    const taken = await create(app, team, profileBody({ name: " contractors " }));
    const renamed = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...staff, name: "Contractors" },
    });

    for (const res of [taken, renamed]) {
      expect(res.status).toBe(409);
      expect(LaptopProfileRefusalBody.parse(res.body).code).toBe("name_taken");
    }
    expect((await profileRows(team)).map((row) => row.name)).toEqual(["Contractors", "Staff"]);
  });

  it("stop at 20 in a Team: the 21st is a 409 too_many_profiles", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    for (let i = 0; i < 20; i++) expect((await create(app, team)).status).toBe(201);

    const res = await create(app, team);

    expect(res.status).toBe(409);
    expect(LaptopProfileRefusalBody.parse(res.body).code).toBe("too_many_profiles");
    expect(await profileRows(team)).toHaveLength(20);
  });

  it("answer 404 to an edit of an unknown id, a malformed one, or another Team's, and change nothing", async () => {
    const app = profilesApp();
    const [teamA, teamB] = [await newProfilesTeam(), await newProfilesTeam()];
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, teamA, body)).body);
    const before = await profileRows(teamA);

    for (const target of [id, randomUUID(), "not-a-uuid"]) {
      const res = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${target}`, {
        as: ADMIN,
        teamId: teamB,
        body: { ...body, name: "Taken over" },
      });
      expect(res.status).toBe(404);
    }

    expect(await profileRows(teamA)).toEqual(before);
    expect(await profileRows(teamB)).toEqual([]);
  });

  it("are the Admin's alone: a Lead or a Member gets 403 on every route, and nothing is written", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const before = await profileRows(team);

    for (const as of [LEAD, MEMBER]) {
      const list = await call(app, key, "GET", LAPTOP_PROFILES_PATH, { as, teamId: team });
      const made = await call(app, key, "POST", LAPTOP_PROFILES_PATH, {
        as,
        teamId: team,
        body: profileBody(),
      });
      const edited = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
        as,
        teamId: team,
        body: { ...body, name: "Mine now" },
      });
      expect([list.status, made.status, edited.status]).toEqual([403, 403, 403]);
      expect(list.text).not.toContain(body.name);
    }

    expect(await profileRows(team)).toEqual(before);
  });
});

/** `PUT /api/team/laptop-profiles/:id` as the Admin in `team`. */
const edit = (app: ReturnType<typeof profilesApp>, team: string, id: string, body: unknown) =>
  call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, { as: ADMIN, teamId: team, body });

/** A Laptop profile an Admin would send with no Langfuse: a null host and no Application key. */
const noLangfuseBody = (over: Partial<LaptopProfileEditBody> = {}): LaptopProfileEditBody => {
  const body: LaptopProfileEditBody = profileBody({ langfuseHost: null, ...over });
  delete body.applicationKey;
  return body;
};

// A Laptop profile's Langfuse target is optional: a host and an Application key, or neither (#1221).
describe("a Laptop profile with no Langfuse (#1221)", () => {
  it("is created with a null host and no key, listed so, and stored with both columns null", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();

    const created = await create(app, team, noLangfuseBody());

    expect(created.status).toBe(201);
    const profile = LaptopProfile.parse(created.body);
    expect(profile.langfuseHost).toBeNull();
    const listed = await call(app, key, "GET", LAPTOP_PROFILES_PATH, { as: ADMIN, teamId: team });
    expect(LaptopProfilesBody.parse(listed.body).profiles).toEqual([profile]);
    const [row] = await profileRows(team);
    expect(row).toMatchObject({ langfuse_host: null, application_key: null });
  });

  it.each<[string, () => unknown, string]>([
    [
      "a host with no key",
      () => ({ ...profileBody(), applicationKey: undefined }),
      "applicationKey: is needed with a Langfuse host",
    ],
    [
      "a key with a null host",
      () => profileBody({ langfuseHost: null }),
      "langfuseHost: is needed with an Application key",
    ],
  ])(
    "refuses a create with %s with a 400 naming the field, and stores nothing",
    async (_name, body, error) => {
      const app = profilesApp();
      const team = await newProfilesTeam();

      const res = await create(app, team, body());

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error });
      expect(await profileRows(team)).toEqual([]);
    },
  );

  it("is what an edit with a null host makes of a profile with Langfuse: both columns cleared", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);

    const res = await edit(app, team, id, {
      ...body,
      langfuseHost: null,
      applicationKey: undefined,
    });

    expect(res.status).toBe(200);
    expect(LaptopProfile.parse(res.body).langfuseHost).toBeNull();
    const [row] = await profileRows(team);
    expect(row).toMatchObject({ langfuse_host: null, application_key: null });
  });

  it("refuses an edit giving a host with no key to a profile with none, with the create's words, and keeps it as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = noLangfuseBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const before = await profileRows(team);

    const res = await edit(app, team, id, {
      ...body,
      name: "Renamed",
      langfuseHost: "https://cloud.langfuse.com",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "applicationKey: is needed with a Langfuse host" });
    expect(await profileRows(team)).toEqual(before);
  });

  it("refuses an edit giving a key with a null host at langfuseHost, and keeps the profile as it was", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const before = await profileRows(team);

    const res = await edit(app, team, id, {
      ...body,
      langfuseHost: null,
      applicationKey: applicationKey(),
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "langfuseHost: is needed with an Application key" });
    expect(await profileRows(team)).toEqual(before);
  });

  it("gets a Langfuse target back from an edit with a host and a key", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const body = noLangfuseBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const fresh = applicationKey();

    const res = await edit(app, team, id, {
      ...body,
      langfuseHost: "https://langfuse.example.com",
      applicationKey: fresh,
    });

    expect(res.status).toBe(200);
    expect(LaptopProfile.parse(res.body).langfuseHost).toBe("https://langfuse.example.com");
    const [row] = await profileRows(team);
    expect(
      openApplicationKey(
        SECRETS_KEY,
        { team, profile: id },
        row?.application_key ?? Buffer.alloc(0),
      ),
    ).toEqual(fresh);
  });

  it("answers 404 to an edit of an unknown id, whatever its Langfuse halves", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();

    for (const body of [noLangfuseBody(), { ...profileBody(), applicationKey: undefined }]) {
      expect((await edit(app, team, randomUUID(), body)).status).toBe(404);
    }
    expect(await profileRows(team)).toEqual([]);
  });
});

/** `PUT /api/team/members/:userId/laptop-profile` as `as` (the Admin by default) in `team`. */
const assign = (
  app: ReturnType<typeof profilesApp>,
  team: string,
  userId: string,
  body: unknown,
  as = ADMIN,
) =>
  call(app, key, "PUT", `/api/team/members/${userId}/laptop-profile`, { as, teamId: team, body });

/** The list's assignments, as the Admin reads them. */
async function listedAssignments(app: ReturnType<typeof profilesApp>, team: string) {
  const listed = await call(app, key, "GET", LAPTOP_PROFILES_PATH, { as: ADMIN, teamId: team });
  expect(listed.status).toBe(200);
  return LaptopProfilesBody.parse(listed.body).assignments;
}

/** The Team's laptop_profile_assignments rows, by person, read as that Team. */
const assignmentRows = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .$extendTables<LaptopProfileTables>()
      .selectFrom("laptop_profile_assignments")
      .selectAll()
      .orderBy("user_id")
      .execute(),
  );

describe("giving a person a Laptop profile (story 2)", () => {
  it("gives, moves and takes away a person's profile, and the list's assignments follow each step", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const one = LaptopProfile.parse((await create(app, team)).body);
    const two = LaptopProfile.parse((await create(app, team)).body);
    expect(await listedAssignments(app, team)).toEqual([]);

    expect((await assign(app, team, MEMBER, { laptopProfileId: one.id })).status).toBe(204);
    expect((await assign(app, team, LEAD, { laptopProfileId: one.id })).status).toBe(204);
    expect(await listedAssignments(app, team)).toEqual([
      { userId: LEAD, laptopProfileId: one.id },
      { userId: MEMBER, laptopProfileId: one.id },
    ]);
    const [, given] = await assignmentRows(team);
    expect(given).toMatchObject({ user_id: MEMBER, given_by: ADMIN });

    expect((await assign(app, team, MEMBER, { laptopProfileId: two.id })).status).toBe(204);
    expect(await listedAssignments(app, team)).toEqual([
      { userId: LEAD, laptopProfileId: one.id },
      { userId: MEMBER, laptopProfileId: two.id },
    ]);

    expect((await assign(app, team, MEMBER, { laptopProfileId: null })).status).toBe(204);
    expect(await listedAssignments(app, team)).toEqual([{ userId: LEAD, laptopProfileId: one.id }]);
    // Taking away a profile the person no longer has is done already.
    expect((await assign(app, team, MEMBER, { laptopProfileId: null })).status).toBe(204);
    expect(await listedAssignments(app, team)).toEqual([{ userId: LEAD, laptopProfileId: one.id }]);
  });

  // Setup's give (#1247): from a stale tab, it never replaces a profile given since the list was read.
  it("answers 409 profile_held to a give only if none is held, to a person holding another, and keeps their profile", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const one = LaptopProfile.parse((await create(app, team)).body);
    const two = LaptopProfile.parse((await create(app, team)).body);
    expect((await assign(app, team, ADMIN, { laptopProfileId: one.id })).status).toBe(204);
    const before = await assignmentRows(team);

    const res = await assign(app, team, ADMIN, { laptopProfileId: two.id, onlyIfNoneHeld: true });

    expect(res.status).toBe(409);
    expect(LaptopProfileRefusalBody.parse(res.body)).toEqual({
      error: "This person already has a Laptop profile",
      code: "profile_held",
    });
    expect(await assignmentRows(team)).toEqual(before);
    expect(await listedAssignments(app, team)).toEqual([
      { userId: ADMIN, laptopProfileId: one.id },
    ]);
  });

  it("gives a profile only if none is held to a person holding none, as a give does", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const { id } = LaptopProfile.parse((await create(app, team)).body);

    const res = await assign(app, team, ADMIN, { laptopProfileId: id, onlyIfNoneHeld: true });

    expect(res.status).toBe(204);
    expect(await listedAssignments(app, team)).toEqual([{ userId: ADMIN, laptopProfileId: id }]);
    const [given] = await assignmentRows(team);
    expect(given).toMatchObject({ user_id: ADMIN, given_by: ADMIN });
  });

  it("answers 204 to a give only if none is held of the profile the person already holds, and changes nothing", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const { id } = LaptopProfile.parse((await create(app, team)).body);
    expect((await assign(app, team, MEMBER, { laptopProfileId: id })).status).toBe(204);
    const before = await assignmentRows(team);

    // In upper case too: Postgres stores the id in lower case.
    for (const laptopProfileId of [id, id.toUpperCase()]) {
      const res = await assign(app, team, MEMBER, { laptopProfileId, onlyIfNoneHeld: true });
      expect(res.status).toBe(204);
    }
    expect(await assignmentRows(team)).toEqual(before);
  });

  it("answers 404 No such member for a person not in the Team, or an id that can be no stored one, and writes nothing", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const { id } = LaptopProfile.parse((await create(app, team)).body);

    // A blank id is no member either (#809 review: it was a 500).
    for (const userId of ["user_nobody", "user_%00", "%20", "%20%09"]) {
      for (const laptopProfileId of [id, null]) {
        const res = await assign(app, team, userId, { laptopProfileId });
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "No such member" });
      }
    }
    expect(await assignmentRows(team)).toEqual([]);
  });

  it("answers 404 with the no-such-profile words for an unknown profile or another Team's, and changes nothing", async () => {
    const app = profilesApp();
    const [team, other] = [await newProfilesTeam(), await newProfilesTeam()];
    const { id } = LaptopProfile.parse((await create(app, team)).body);
    const { id: theirs } = LaptopProfile.parse((await create(app, other)).body);
    expect((await assign(app, team, MEMBER, { laptopProfileId: id })).status).toBe(204);
    const before = await assignmentRows(team);

    for (const laptopProfileId of [randomUUID(), theirs]) {
      const res = await assign(app, team, MEMBER, { laptopProfileId });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "No such Laptop profile in your Team" });
    }
    expect(await assignmentRows(team)).toEqual(before);
    expect(await assignmentRows(other)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["no body", undefined],
    ["a profile id that isn't a UUID", { laptopProfileId: "not-a-uuid" }],
    ["no laptopProfileId", {}],
    ["a field it doesn't take", { laptopProfileId: null, role: "admin" }],
    // #1247: a take-away has nothing to guard, and the field is true when sent.
    ["onlyIfNoneHeld with a take-away", { laptopProfileId: null, onlyIfNoneHeld: true }],
    ["onlyIfNoneHeld false", { laptopProfileId: randomUUID(), onlyIfNoneHeld: false }],
  ])("refuses %s with a 400, and writes nothing", async (_name, body) => {
    const app = profilesApp();
    const team = await newProfilesTeam();

    const res = await assign(app, team, MEMBER, body);

    expect(res.status).toBe(400);
    expect(typeof (res.body as { error: unknown }).error).toBe("string");
    expect(await assignmentRows(team)).toEqual([]);
  });

  it("is the Admin's alone: a Lead or a Member gets 403, and nothing is written", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const { id } = LaptopProfile.parse((await create(app, team)).body);
    expect((await assign(app, team, LEAD, { laptopProfileId: id })).status).toBe(204);
    const before = await assignmentRows(team);

    for (const as of [LEAD, MEMBER]) {
      for (const [userId, laptopProfileId] of [
        [as, id],
        [LEAD, null],
      ] as const) {
        expect((await assign(app, team, userId, { laptopProfileId }, as)).status).toBe(403);
      }
    }

    expect(await assignmentRows(team)).toEqual(before);
  });

  it("keeps a profile someone holds: Postgres refuses its delete until it's taken away", async () => {
    const app = profilesApp();
    const team = await newProfilesTeam();
    const { id } = LaptopProfile.parse((await create(app, team)).body);
    expect((await assign(app, team, MEMBER, { laptopProfileId: id })).status).toBe(204);
    const deleteIt = () =>
      withTeam(team, (tx) =>
        tx.$extendTables<LaptopProfileTables>().deleteFrom("laptop_profiles").execute(),
      );

    await expect(deleteIt()).rejects.toMatchObject({
      code: "23503",
      constraint: "laptop_profile_assignments_profile",
    });
    expect(await profileRows(team)).toHaveLength(1);

    expect((await assign(app, team, MEMBER, { laptopProfileId: null })).status).toBe(204);
    await deleteIt();
    expect(await profileRows(team)).toEqual([]);
  });
});

/** `GET /api/me/laptop-profile` as `as` in `team`. */
const myProfile = (app: ReturnType<typeof profilesApp>, team: string, as: string) =>
  call(app, key, "GET", MY_LAPTOP_PROFILE_PATH, { as, teamId: team });

describe("whether I have a Laptop profile (story 4; #910)", () => {
  it("answers each person whether they have one in the session's Team only, and nothing of the profile", async () => {
    const app = profilesApp();
    const [team, other] = [await newProfilesTeam(), await newProfilesTeam()];
    const { id } = LaptopProfile.parse((await create(app, team)).body);
    expect((await assign(app, team, MEMBER, { laptopProfileId: id })).status).toBe(204);

    const answers = [];
    for (const [as, inTeam] of [
      [MEMBER, team],
      [LEAD, team],
      [ADMIN, team],
      [MEMBER, other],
    ] as const) {
      const res = await myProfile(app, inTeam, as);
      expect(res.status).toBe(200);
      // Strict: a profile id, name, mode or key in the answer fails the parse.
      answers.push(MeLaptopProfileBody.parse(res.body).hasLaptopProfile);
    }
    expect(answers).toEqual([true, false, false, false]);
  });

  it("answers a request with no Team 403 no_team", async () => {
    const res = await profilesApp().request(MY_LAPTOP_PROFILE_PATH, {
      headers: { Authorization: `Bearer ${await sessionToken(key, MEMBER)}` },
    });

    expect(res.status).toBe(403);
    expect(NoTeamBody.parse(await res.json()).code).toBe("no_team");
  });
});

describe("the Laptop profiles store", () => {
  // #1221 review: the body's schema refuses half a Langfuse first, so only a caller that skips it reaches the check;
  // the store then answers the edit's typed refusal, not a thrown 23514.
  it.each<[string, Record<string, unknown>]>([
    [
      "a host with no key",
      { langfuseHost: "https://cloud.langfuse.com", applicationKey: undefined },
    ],
    ["a key with a null host", { langfuseHost: null, applicationKey: applicationKey() }],
  ])(
    "answers a create given %s past the body's schema application_key_needed, and stores nothing",
    async (_name, halves) => {
      const team = await newProfilesTeam();
      const store = createLaptopProfiles({ withTeam, profileSecretsKey: SECRETS_KEY });

      const result = await store.create(
        team,
        { ...profileBody(), ...halves } as unknown as Parameters<typeof store.create>[1],
        ADMIN,
      );

      expect(result).toEqual({ kind: "application_key_needed" });
      expect(await profileRows(team)).toEqual([]);
    },
  );

  it("dates a profile from when it's made, after the Team's create lock, so oldest first is the order they were made", async () => {
    const team = await newProfilesTeam();
    const lock = `laptop_profiles:${team}`;
    // Its own pool, as the store's create takes one of the suite's two connections and waits on the lock.
    const side = poolAs("warden_app", inject("testDatabase"));
    const holder = await side.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [lock]);
      const pending = createLaptopProfiles({ withTeam, profileSecretsKey: SECRETS_KEY }).create(
        team,
        laptopProfileInput(),
        ADMIN,
      );
      // Wait until the create's transaction has begun and waits on the lock.
      for (;;) {
        const waiting = await side.query(
          `select 1 from pg_locks where locktype = 'advisory' and not granted
             and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
          [lock],
        );
        if (waiting.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const released = (await holder.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]
        ?.at;
      await holder.query("commit");

      expect((await pending).kind).toBe("created");
      const [row] = await profileRows(team);
      expect(row?.created_at.getTime()).toBeGreaterThanOrEqual(released?.getTime() ?? Infinity);
      expect(row?.updated_at).toEqual(row?.created_at);
    } finally {
      holder.release();
      await side.end();
    }
  });
});

describe("a server with no WARDEN_PROFILE_SECRETS_KEY", () => {
  it("answers 503 profiles_not_set_up to a create or an edit, writes nothing, and still lists", async () => {
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(profilesApp(), team, body)).body);
    const before = await profileRows(team);
    const app = profilesApp({ profileSecretsKey: undefined });

    // Each with an Application key to seal: one with none has nothing to seal, and is taken (below).
    const made = await create(app, team);
    const edited = await call(app, key, "PUT", `${LAPTOP_PROFILES_PATH}/${id}`, {
      as: ADMIN,
      teamId: team,
      body: { ...body, name: "Renamed", applicationKey: applicationKey() },
    });
    for (const res of [made, edited]) {
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        error: "Laptop profiles aren't set up here",
        code: "profiles_not_set_up",
      });
    }
    expect(await profileRows(team)).toEqual(before);

    const listed = await call(app, key, "GET", LAPTOP_PROFILES_PATH, { as: ADMIN, teamId: team });
    expect(listed.status).toBe(200);
    expect(LaptopProfilesBody.parse(listed.body).profiles.map((profile) => profile.id)).toEqual([
      id,
    ]);
  });

  // #1221 review: only an Application key needs sealing, so a write with none to seal is taken here.
  it("creates a profile with no Langfuse, and edits it, with nothing to seal", async () => {
    const team = await newProfilesTeam();
    const app = profilesApp({ profileSecretsKey: undefined });
    const body = noLangfuseBody();

    const created = await create(app, team, body);
    expect(created.status).toBe(201);
    const { id } = LaptopProfile.parse(created.body);
    const edited = await edit(app, team, id, { ...body, name: "Renamed" });

    expect(edited.status).toBe(200);
    expect(LaptopProfile.parse(edited.body)).toMatchObject({ name: "Renamed", langfuseHost: null });
    const [row] = await profileRows(team);
    expect(row).toMatchObject({ name: "Renamed", langfuse_host: null, application_key: null });
  });

  it("edits a profile with Langfuse when the edit keeps its stored key or drops it, as neither seals one", async () => {
    const team = await newProfilesTeam();
    const body = profileBody();
    const { id } = LaptopProfile.parse((await create(profilesApp(), team, body)).body);
    const [stored] = await profileRows(team);
    const app = profilesApp({ profileSecretsKey: undefined });

    // The same host: an edit moving it needs a new key (#1670).
    const kept = await edit(app, team, id, { ...body, name: "Kept", applicationKey: undefined });
    expect(kept.status).toBe(200);
    const [afterKeep] = await profileRows(team);
    expect(afterKeep).toMatchObject({
      name: "Kept",
      langfuse_host: body.langfuseHost,
      application_key: stored?.application_key,
    });

    const dropped = await edit(app, team, id, {
      ...body,
      name: "Dropped",
      langfuseHost: null,
      applicationKey: undefined,
    });
    expect(dropped.status).toBe(200);
    const [afterDrop] = await profileRows(team);
    expect(afterDrop).toMatchObject({
      name: "Dropped",
      langfuse_host: null,
      application_key: null,
    });
  });

  it("still refuses an edit giving a host with no key to a profile with none, with the create's words", async () => {
    const team = await newProfilesTeam();
    const app = profilesApp({ profileSecretsKey: undefined });
    const body = noLangfuseBody();
    const { id } = LaptopProfile.parse((await create(app, team, body)).body);
    const before = await profileRows(team);

    const res = await edit(app, team, id, { ...body, langfuseHost: "https://cloud.langfuse.com" });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "applicationKey: is needed with a Langfuse host" });
    expect(await profileRows(team)).toEqual(before);
  });
});
