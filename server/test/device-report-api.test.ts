// A Device's report (Guard Local spec #562, stories 9 and 10; #823, #824): `POST /api/v1/device/reports` takes the
// Device token and the report, and reconciles it as one Guard Scan of the Device, where a Claude login outside the
// Laptop profile's allowed orgs is a High Finding, and so is a component's hash outside its accepted releases. An
// accepted report also sets the Device's `last_seen_at`. Clerk is a fake membership list; the database is the suite's
// real one, each case with Teams of its own; one test clock drives the Devices store and the limits.
import { randomBytes, randomUUID } from "node:crypto";
import { DEVICE_REPORT_BODY_LIMIT_BYTES, DeviceApiError, type Finding } from "@warden/contracts";
import type { Hono } from "hono";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import { ACCEPTED_RELEASE_HASHES } from "../src/modules/guard/release-hashes.ts";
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
  GUARD_LOCAL_SHA,
  lastSeen,
  leave,
  linked,
  ORG_A,
  ORG_B,
  reportOf,
  teamWithProfile,
} from "./device-fixtures.ts";
import { takeAway, testKey } from "./helpers.ts";

const RULE = "guard/device-login-outside-org";
const HASH_RULE = "guard/device-hash-mismatch";
const FOLDER_RULE = "guard/device-unrouted-claude-folder";
/** A hash no list accepts, with a 13th digit unlike its first 12. */
const OTHER = "0123456789abcdef".repeat(4);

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

/**
 * The app with the Devices routes, as `devicesApp` makes it for this suite, accepting the fixture's Guard Local hash
 * unless `options` give their own list.
 */
const reportsApp = (options?: Parameters<typeof devicesApp>[1]) =>
  devicesApp(suite, { acceptedHashes: ACCEPTING_SHA, ...options });

const report = (app: App, token: string | undefined, body: unknown) =>
  device(app, "POST", "/device/reports", { token, body });

/** The Team's Findings of `rule` (the outside-org Rule's, unless given). */
const deviceFindings = async (team: string, rule = RULE): Promise<Finding[]> =>
  (await findings().list(team)).filter((finding) => finding.rule_id === rule);

/** The Team's hash-mismatch Findings, by Location. */
const hashFindings = async (team: string) =>
  Object.fromEntries(
    (await deviceFindings(team, HASH_RULE)).map((finding) => [
      finding.location.kind === "setting" ? finding.location.name : finding.location.kind,
      finding,
    ]),
  );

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
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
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
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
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
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, reportOf(loginOrg))).status).toBe(204);
    expect(await deviceFindings(t)).toEqual([]);
  });

  it("opens the same Finding for a Personal device as for a Company device", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t, "personal");
    expect((await report(app, device_token, reportOf(ORG_B))).status).toBe(204);
    const [finding] = await deviceFindings(t);
    expect(finding).toMatchObject({
      status: "open",
      severity: "high",
      asset: { kind: "device", ref: device_id },
      location: { kind: "setting", name: "claude-code.login-org" },
    });
  });
});

describe("story 10: a hash outside the accepted releases", () => {
  it("opens one Open High Finding at guard-local.sha256 for an unaccepted Guard Local hash, Fixed when the accepted one is reported", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await findings().list(t)).toEqual([]);

    clock.at += 60_000;
    const tampered = reportOf(ORG_A, { guard_local: { version: "0.1.1", sha256: OTHER } });
    expect((await report(app, device_token, tampered)).status).toBe(204);
    const [finding, ...others] = await findings().list(t);
    expect(others).toEqual([]);
    expect(finding).toMatchObject({
      module: "guard",
      rule_id: HASH_RULE,
      status: "open",
      severity: "high",
      asset: { kind: "device", ref: device_id },
      location: { kind: "setting", name: "guard-local.sha256" },
    });
    const summary = finding?.evidence.summary ?? "";
    expect(summary).toContain("0.1.1");
    expect(summary).toContain(OTHER.slice(0, 12));
    expect(summary).not.toContain(OTHER.slice(0, 13));

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect((await findings().list(t)).map((f) => [f.rule_id, f.status])).toEqual([
      [HASH_RULE, "fixed"],
    ]);
  });

  it("opens a Finding each for SafeAgents and the plugin, and marks both Fixed once they're reported as null", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    const installed = reportOf(ORG_A, {
      safeagents: { sha256: "b".repeat(64) },
      plugin: { sha256: "c".repeat(64) },
    });
    expect((await report(app, device_token, installed)).status).toBe(204);
    const opened = await hashFindings(t);
    expect(Object.keys(opened).sort()).toEqual(["plugin.sha256", "safeagents.sha256"]);
    expect(opened["safeagents.sha256"]).toMatchObject({ status: "open", severity: "high" });
    expect(opened["plugin.sha256"]).toMatchObject({ status: "open", severity: "high" });

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    const after = await hashFindings(t);
    expect(after["safeagents.sha256"]?.status).toBe("fixed");
    expect(after["plugin.sha256"]?.status).toBe("fixed");
    expect(Object.keys(after)).toHaveLength(2);
  });

  it("opens both Rules' Findings from one report, in one Scan", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    const both = reportOf(ORG_B, { guard_local: { version: "0.1.1", sha256: OTHER } });
    expect((await report(app, device_token, both)).status).toBe(204);
    expect(await scansOf(t)).toHaveLength(1);
    const opened = (await findings().list(t)).map((f) => [f.rule_id, f.status]).sort();
    expect(opened).toEqual([
      [HASH_RULE, "open"],
      [RULE, "open"],
    ]);
  });

  it("uses the committed ACCEPTED_RELEASE_HASHES when given no list: a released Guard Local's hash opens no mismatch, any other hash opens one", async () => {
    const released = ACCEPTED_RELEASE_HASHES["guard-local"];
    expect(released.length).toBeGreaterThan(0);
    const { app, clock } = devicesApp(suite);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    for (const sha256 of released) {
      clock.at += 60_000;
      const real = reportOf(ORG_A, { guard_local: { version: "0.2.0", sha256 } });
      expect((await report(app, device_token, real)).status).toBe(204);
      expect(await hashFindings(t)).toEqual({});
    }

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(Object.keys(await hashFindings(t))).toEqual(["guard-local.sha256"]);
  });
});

describe("#1053: other Claude settings folders on a Company device", () => {
  it("opens one Open Medium Finding for a count of 2, Fixed by a report of 0, and once reopened, Fixed by a report without the count", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    const statuses = async () => (await findings().list(t)).map((f) => [f.rule_id, f.status]);

    expect(
      (await report(app, device_token, reportOf(ORG_A, { other_claude_folders: 2 }))).status,
    ).toBe(204);
    const [finding, ...others] = await findings().list(t);
    expect(others).toEqual([]);
    expect(finding).toMatchObject({
      module: "guard",
      rule_id: FOLDER_RULE,
      status: "open",
      severity: "medium",
      asset: { kind: "device", ref: device_id },
      location: { kind: "setting", name: "claude-code.settings-folders" },
    });
    expect(finding?.evidence.summary).toMatch(/\b2\b/);

    clock.at += 60_000;
    expect(
      (await report(app, device_token, reportOf(ORG_A, { other_claude_folders: 0 }))).status,
    ).toBe(204);
    expect(await statuses()).toEqual([[FOLDER_RULE, "fixed"]]);

    clock.at += 60_000;
    expect(
      (await report(app, device_token, reportOf(ORG_A, { other_claude_folders: 1 }))).status,
    ).toBe(204);
    expect(await statuses()).toEqual([[FOLDER_RULE, "open"]]);

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await statuses()).toEqual([[FOLDER_RULE, "fixed"]]);
  });
});

describe("each accepted report's Scan", () => {
  it("is one Guard Scan covering exactly the Device's Asset and every Device Rule, started when received", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    const scans = await scansOf(t);
    expect(
      scans.map((scan) => ({
        ...scan,
        covers: scan.covers.sort((a, b) => a.rule_id.localeCompare(b.rule_id)),
      })),
    ).toEqual([
      {
        id: expect.any(String),
        module: "guard",
        started_at: new Date(clock.at),
        covers: [
          { asset_kind: "device", asset_ref: device_id, rule_id: HASH_RULE },
          { asset_kind: "device", asset_ref: device_id, rule_id: RULE },
          { asset_kind: "device", asset_ref: device_id, rule_id: FOLDER_RULE },
        ],
      },
    ]);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await scansOf(t)).toHaveLength(2);
  });
});

describe("last_seen_at", () => {
  it("is set to an accepted report's time of receipt", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: null });
    clock.at += 60_000;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: new Date(clock.at) });
  });

  it("is left as it was by a 400 report and a 403 no_laptop_profile report", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    const seenAt = new Date(clock.at);

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf("acme"))).status).toBe(400);
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: seenAt });

    clock.at += 60_000;
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    const refused = await report(app, device_token, reportOf(ORG_A));
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe("no_laptop_profile");
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: seenAt });
  });

  it("never moves back to a report's receipt when a heartbeat landed while its Scan waited", async () => {
    const before: { run?: () => Promise<void> } = {};
    const { app, clock } = reportsApp({
      wrapFindings: (findings) => ({
        ...findings,
        scanLocked: async (coverage, work, limits) => {
          await before.run?.();
          return findings.scanLocked(coverage, work, limits);
        },
      }),
    });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_id, device_token } = await linked(suite, app, clock, t);
    const heartbeatAt = { at: 0 };
    before.run = async () => {
      before.run = undefined;
      clock.at += 60_000;
      heartbeatAt.at = clock.at;
      expect((await device(app, "POST", "/device/heartbeat", { token: device_token })).status).toBe(
        204,
      );
    };
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    expect(await lastSeen(suite, t)).toEqual({ [device_id]: new Date(heartbeatAt.at) });
  });
});

describe("Team isolation", () => {
  it("never opens, changes or fixes another Team's Finding, even for the same agent and org", async () => {
    const { app, clock } = reportsApp();
    const teamA = await teamWithProfile(suite, [ORG_A]);
    const teamB = await teamWithProfile(suite, [ORG_A]);
    const a = await linked(suite, app, clock, teamA);
    const b = await linked(suite, app, clock, teamB);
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
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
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
      reportOf(ORG_A, { guard_local: { version: "0.1", sha256: GUARD_LOCAL_SHA } }),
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
    ["other_claude_folders of 101", reportOf(ORG_A, { other_claude_folders: 101 })],
    ['other_claude_folders of "2"', reportOf(ORG_A, { other_claude_folders: "2" })],
  ])("answers 400 DeviceApiError for %s, with no Scan", async (_name, body) => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    const answer = await report(app, device_token, body);
    expect(answer.status).toBe(400);
    expect(DeviceApiError.safeParse(answer.body).success).toBe(true);
    expect(await scansOf(t)).toEqual([]);
  });

  it("answers 413 for a body over 16 KiB, with no Scan", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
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
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    await leave(suite, app, inClerk, t, ALICE);
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
    expect(await scansOf(t)).toEqual([]);
  });

  it("answers 403 no_laptop_profile once the person's Laptop profile is taken away, with no Scan", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(403);
    expect(codeOf(answer)).toBe("no_laptop_profile");
    expect(await scansOf(t)).toEqual([]);
  });
});

describe("a leave or a take-away just before the Scan", () => {
  /** The app, with `before` run just before each Scan reconciles, as a leave committing between them would. */
  function appWithBefore(before: { run?: () => Promise<void> }) {
    return reportsApp({
      wrapFindings: (findings) => ({
        ...findings,
        scanLocked: async (coverage, work, limits) => {
          await before.run?.();
          return findings.scanLocked(coverage, work, limits);
        },
      }),
    });
  }

  it("answers 401 bad_token when the person leaves, with no Scan and no Finding on the Device gone with them", async () => {
    const before: { run?: () => Promise<void> } = {};
    const { app, clock, inClerk } = appWithBefore(before);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    before.run = () => leave(suite, app, inClerk, t, ALICE);
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe("bad_token");
    expect(await scansOf(t)).toEqual([]);
    expect(await findings().list(t)).toEqual([]);
  });

  it("answers 403 no_laptop_profile when the profile is taken away, with no Scan", async () => {
    const before: { run?: () => Promise<void> } = {};
    const { app, clock } = appWithBefore(before);
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    before.run = async () => {
      expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    };
    const answer = await report(app, device_token, reportOf(ORG_B));
    expect(answer.status).toBe(403);
    expect(codeOf(answer)).toBe("no_laptop_profile");
    expect(await scansOf(t)).toEqual([]);
  });
});

describe("the report limits", () => {
  it("answers the 13th report from one Device in an hour 429 rate_limited with Retry-After", async () => {
    const { app, clock } = reportsApp();
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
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
    const { app, clock } = reportsApp({
      wrapFindings: (findings) => ({
        ...findings,
        scanLocked: (coverage, work, limits) =>
          down.on
            ? Promise.reject(new Error("The database is down"))
            : findings.scanLocked(coverage, work, limits),
      }),
    });
    const t = await teamWithProfile(suite, [ORG_A]);
    const { device_token } = await linked(suite, app, clock, t);
    for (let i = 0; i < 11; i++) {
      expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
    }
    down.on = true;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(500);
    down.on = false;
    expect((await report(app, device_token, reportOf(ORG_A))).status).toBe(204);
  });
});
