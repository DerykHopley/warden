// A Device's report (Guard Local spec #562, story 9; #823): `POST /api/v1/device/reports` takes the Device token and
// the report, and reconciles it as one Guard Scan of the Device, where a Claude login outside the Laptop profile's
// allowed orgs is a High Finding. Clerk is a fake membership list; the database is the suite's real one, each case
// with Teams of its own; one test clock drives the Devices store and the limits.
import { randomBytes, randomUUID } from "node:crypto";
import {
  DEVICE_REPORT_BODY_LIMIT_BYTES,
  DeviceApiError,
  DeviceCodeStarted,
  DeviceTokenIssued,
  type Finding,
} from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import type { ClerkOrganizations } from "../src/members.ts";
import { deviceRoutes } from "../src/modules/guard/device-routes.ts";
import { createDevices, type Devices } from "../src/modules/guard/devices.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, noClerk, testApp, testKey } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const ALICE = "user_alice";
const RULE = "guard/device-login-outside-org";
const ORG_A = "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a";
const ORG_B = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const SHA = "a".repeat(64);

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

const findings = () => createFindings({ withTeam, moveRules: MOVE_RULES });
const laptopProfiles = () => createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });

/**
 * The app with the Devices routes on one test clock, and Clerk's membership list as `inClerk` holds it, so a case can
 * let the leave step run. Each app counts its limits afresh. `wrap` swaps parts of the store, so a case can make a
 * call throw.
 */
function reportsApp(wrap: (devices: Devices) => Devices = (devices) => devices) {
  const clock = { at: Date.parse("2026-12-01T09:00:00Z") };
  const now = () => clock.at;
  const inClerk = new Set([ADMIN, ALICE]);
  const clerk: ClerkOrganizations = { ...noClerk, memberIds: async () => [...inClerk] };
  const { app } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    moduleRoutes: [
      deviceRoutes({
        devices: wrap(createDevices({ withTeam, now })),
        findings: findings(),
        behindCloudRun: true,
        now,
      }),
    ],
  });
  return { app, clock, inClerk };
}

/** A Team with its Admin and Alice, a Member given a Laptop profile allowing only `allowedOrgs`. */
async function team(allowedOrgs = [ORG_A]) {
  const t = await newTeam(withTeam, [
    [ADMIN, "admin"],
    [ALICE, "member"],
  ]);
  const created = await laptopProfiles().create(t, laptopProfileInput({ allowedOrgs }), ADMIN);
  if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
  expect(await laptopProfiles().give(t, ALICE, created.profile.id, ADMIN)).toBe("given");
  return t;
}

/** A Device API request with no session: `body` as JSON (or as it is, a string), `token` as the bearer. */
async function device(
  app: App,
  method: string,
  path: string,
  { body, token }: { body?: unknown; token?: string } = {},
) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "203.0.113.7",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
  };
}

/** Alice's Device in `team`, of `kind`: started, approved and polled, with the clock moved past the interval. */
async function linked(app: App, clock: { at: number }, team: string, kind = "company") {
  const start = await device(app, "POST", "/device-codes", { body: { team, kind } });
  const codes = DeviceCodeStarted.parse(start.body);
  const approved = await call(app, key, "POST", "/api/me/device-codes/approve", {
    as: ALICE,
    teamId: team,
    body: { userCode: codes.user_code },
  });
  expect(approved.status).toBe(204);
  clock.at += 5_000;
  const polled = await device(app, "POST", "/device-codes/token", {
    body: { device_code: codes.device_code },
  });
  expect(polled.status).toBe(201);
  return DeviceTokenIssued.parse(polled.body);
}

/** A valid report of `claude-code` signed in to `loginOrg`; `fields` replace any. */
const reportOf = (loginOrg: string | null, fields: Record<string, unknown> = {}) => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.1.1", sha256: SHA },
  safeagents: null,
  plugin: null,
  ...fields,
});

const report = (app: App, token: string | undefined, body: unknown) =>
  device(app, "POST", "/device/reports", { token, body });

/** The refusal's code, read as a DeviceApiError. */
const codeOf = (answer: { body: unknown }) => DeviceApiError.parse(answer.body).code;

/** The Team's Device Findings. */
const deviceFindings = async (team: string): Promise<Finding[]> =>
  (await findings().list(team)).filter((finding) => finding.rule_id === RULE);

/** The Team's Scans, and each one's covered Asset and Rule pairs. */
const scansOf = (team: string) =>
  withTeam(team, async (tx) => {
    const scans = await tx.selectFrom("scans").select(["id", "module", "started_at"]).execute();
    const coverage = await tx
      .selectFrom("scan_coverage")
      .select(["scan_id", "asset_kind", "asset_ref", "rule_id"])
      .execute();
    return scans.map((scan) => ({
      ...scan,
      covers: coverage
        .filter((pair) => pair.scan_id === scan.id)
        .map(({ asset_kind, asset_ref, rule_id }) => ({ asset_kind, asset_ref, rule_id })),
    }));
  });

describe("story 9: a login outside the allowed orgs", () => {
  it("answers 204 and opens one Open High Finding on the Device, at claude-code.login-org, naming the org", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_id, device_token } = await linked(app, clock, t);
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(204);
    expect(answer.body).toBeUndefined();
    const [finding, ...others] = await deviceFindings(t);
    expect(others).toEqual([]);
    expect(finding).toMatchObject({
      module: "guard",
      status: "open",
      severity: "high",
      asset: { kind: "device", ref: device_id },
      location: { kind: "setting", name: "claude-code.login-org" },
    });
    expect(finding?.evidence.summary).toContain(ORG_B);
  });

  it("is Fixed by the Device's next report of an allowed org, and no new one opens", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_B))).status).toBe(204);
    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    const all = await deviceFindings(t);
    expect(all.map((finding) => finding.status)).toEqual(["fixed"]);
  });

  it.each([
    ["an allowed org in upper case", ORG_A.toUpperCase()],
    ["a signed-out agent", null],
  ])("opens no Finding for %s", async (_name, loginOrg) => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    expect((await report(app, device_token, reportOf(loginOrg))).status).toBe(204);
    expect(await deviceFindings(t)).toEqual([]);
  });

  it("opens the same Finding for a Personal device as for a Company device", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_id, device_token } = await linked(app, clock, t, "personal");
    expect((await report(app, device_token, reportOf(ORG_B))).status).toBe(204);
    const [finding] = await deviceFindings(t);
    expect(finding).toMatchObject({
      status: "open",
      severity: "high",
      asset: { kind: "device", ref: device_id },
      location: { kind: "setting", name: "claude-code.login-org" },
    });
  });

  it("opens no Finding for hashes no list knows", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    const hashed = reportOf(ORG_A, {
      safeagents: { sha256: "b".repeat(64) },
      plugin: { sha256: "c".repeat(64) },
    });
    expect((await report(app, device_token, hashed)).status).toBe(204);
    expect(await findings().list(t)).toEqual([]);
  });
});

describe("each accepted report's Scan", () => {
  it("is one Guard Scan covering exactly the Device's Asset and the Device Rule, started when received", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_id, device_token } = await linked(app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    const scans = await scansOf(t);
    expect(scans).toEqual([
      {
        id: expect.any(String),
        module: "guard",
        started_at: new Date(clock.at),
        covers: [{ asset_kind: "device", asset_ref: device_id, rule_id: RULE }],
      },
    ]);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await scansOf(t)).toHaveLength(2);
  });
});

describe("Team isolation", () => {
  it("never opens, changes or fixes another Team's Finding, even for the same agent and org", async () => {
    const { app, clock } = reportsApp();
    const teamA = await team([ORG_A]);
    const teamB = await team([ORG_A]);
    const a = await linked(app, clock, teamA);
    const b = await linked(app, clock, teamB);
    expect((await report(app, b.device_token, reportOf(ORG_B))).status).toBe(204);
    const before = await findings().list(teamB);
    expect(before).toHaveLength(1);

    clock.at += 60_000;
    expect((await report(app, a.device_token, reportOf(ORG_B))).status).toBe(204);
    expect((await deviceFindings(teamA)).map((f) => f.asset.ref)).toEqual([a.device_id]);
    clock.at += 60_000;
    expect((await report(app, a.device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await findings().list(teamB)).toEqual(before);
    expect(await scansOf(teamB)).toHaveLength(1);
  });

  it.each([
    ["a team", { team: "org_other" }],
    ["a device_id", { device_id: randomUUID() }],
  ])("answers 400 for a body carrying %s, with no Scan", async (_name, extra) => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    const answer = await report(app, device_token, reportOf(ORG_B, extra));
    expect(answer.status).toBe(400);
    expect(await scansOf(t)).toEqual([]);
  });
});

describe("a bad report", () => {
  it.each([
    ["a body that isn't JSON", "{"],
    [
      "a missing guard_local",
      Object.fromEntries(
        Object.entries(reportOf(ORG_A)).filter(([field]) => field !== "guard_local"),
      ),
    ],
    ["an unknown field", reportOf(ORG_A, { extra: 1 })],
    ["a sha256 that isn't 64 lower hex", reportOf(ORG_A, { plugin: { sha256: "A".repeat(64) } })],
    ["a login_org that isn't a UUID", reportOf("acme")],
    [
      "a version that isn't x.y.z",
      reportOf(ORG_A, { guard_local: { version: "0.1", sha256: SHA } }),
    ],
    [
      "an agent listed twice",
      reportOf(ORG_A, {
        agents: [
          { agent: "claude-code", login_org: ORG_A },
          { agent: "claude-code", login_org: null },
        ],
      }),
    ],
    [
      "more than 10 agents",
      reportOf(ORG_A, {
        agents: Array.from({ length: 11 }, () => ({ agent: "claude-code", login_org: null })),
      }),
    ],
  ])("answers 400 DeviceApiError for %s, with no Scan", async (_name, body) => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    const answer = await report(app, device_token, body);
    expect(answer.status).toBe(400);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
    expect(await scansOf(t)).toEqual([]);
  });

  it("answers 413 for a body over 16 KiB, with no Scan", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    expect(DEVICE_REPORT_BODY_LIMIT_BYTES).toBe(16 * 1024);
    const padded = (bytes: number) =>
      JSON.stringify(reportOf(ORG_A)).replace("{", `{"pad":"${"x".repeat(bytes)}",`);
    // 8 KiB is read, past device-code login's 4 KiB, and refused for its unknown field.
    expect((await report(app, device_token, padded(8 * 1024))).status).toBe(400);
    const answer = await report(app, device_token, padded(DEVICE_REPORT_BODY_LIMIT_BYTES));
    expect(answer.status).toBe(413);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
    expect(await scansOf(t)).toEqual([]);
  });
});

describe("the Device token", () => {
  it.each([
    ["no token", undefined],
    ["an unknown token", `org_x.${randomBytes(32).toString("base64url")}`],
    ["a malformed token", "not-a-token"],
  ])("answers 401 bad_token for %s", async (_name, token) => {
    const { app } = reportsApp();
    const answer = await report(app, token, reportOf(ORG_B));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
  });

  it("answers 401 bad_token for the token of a person who has left the Team, with no Scan", async () => {
    const { app, clock, inClerk } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    inClerk.delete(ALICE);
    expect(
      (await call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: t })).status,
    ).toBe(200);
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
    expect(await scansOf(t)).toEqual([]);
  });

  it("answers 403 no_laptop_profile once the person's Laptop profile is taken away, with no Scan", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    expect(await laptopProfiles().takeAway(t, ALICE)).toBe("taken");
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(403);
    expect(codeOf(answer)).toBe("no_laptop_profile");
    expect(await scansOf(t)).toEqual([]);
  });
});

describe("the report limits", () => {
  it("answers the 13th report from one Device in an hour 429 rate_limited with Retry-After", async () => {
    const { app, clock } = reportsApp();
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    for (let i = 0; i < 12; i++) {
      expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    }
    const held = await report(app, device_token, reportOf(ORG_A));
    expect(held.status).toBe(429);
    expect(codeOf(held)).toBe("rate_limited");
    expect(held.retryAfter).toBe("3600");
    expect(await scansOf(t)).toHaveLength(12);
  });

  it("takes back the count of a report whose store call threw", async () => {
    const down = { on: false };
    const { app, clock } = reportsApp((devices) => ({
      ...devices,
      allowedOrgs: (team, userId) =>
        down.on
          ? Promise.reject(new Error("The database is down"))
          : devices.allowedOrgs(team, userId),
    }));
    const t = await team([ORG_A]);
    const { device_token } = await linked(app, clock, t);
    for (let i = 0; i < 11; i++) {
      expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    }
    down.on = true;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(500);
    down.on = false;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
  });
});
