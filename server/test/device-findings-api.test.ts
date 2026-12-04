// A Device's Findings when no later report can reach it (Guard Local spec #562, story 8; #886, #1063): the Device
// replaced by a later login (#875), its person's Laptop profile taken away by an Admin, or its person leaving the Team
// (the leave step deletes it). Each Open or Accepted Finding on it
// is Fixed, with the person whose action it was as its Actor and a reason naming the Device and the cause; a False
// positive stays. A later report that sees it reopens it, as any Fixed one. One app holds the Device API, the
// device-code approval and the Laptop profiles routes on the same Findings; the database is the suite's real one, each
// case with Teams of its own.
import { randomBytes } from "node:crypto";
import {
  DeviceCodeStarted,
  DeviceTokenIssued,
  MembersBody,
  OverviewBody,
  StandingAcceptance,
  TeamDevicesBody,
  type Finding,
} from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { ClerkOrganizations } from "../src/members.ts";
import { LAPTOP_PROFILES_PATH } from "../src/modules/guard/laptop-profile-routes.ts";
import {
  createLaptopProfiles,
  type LaptopProfileTables,
} from "../src/modules/guard/laptop-profiles.ts";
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
  leave,
  leaving,
  ORG_A,
  ORG_B,
  reportOf,
} from "./device-fixtures.ts";
import { ADMIN, call, heldOpen, newTeam, testKey } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const RULE = "guard/device-login-outside-org";
const HASH_RULE = "guard/device-hash-mismatch";
const FOLDER_RULE = "guard/device-unrouted-claude-folder";
/** A Guard Local hash no list accepts: a report of it raises a hash mismatch. */
const OTHER_GUARD_LOCAL = {
  guard_local: { version: "0.1.1", sha256: "0123456789abcdef".repeat(4) },
};
const REASON = "Contractors sign in to their client's org";
const DAY_MS = 24 * 60 * 60 * 1000;

let pool: pg.Pool;
let withTeam: WithTeam;
let suite: DeviceSuite;

beforeAll(async () => {
  const { privateKey: key, publicPem } = await testKey();
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  suite = { key, publicPem, withTeam };
});

afterAll(() => pool.end());

/** The history row's reason for a Finding on `device` a close Fixed, `because` this. */
const closed = (device: string, because: string) =>
  `Device ${device}: ${because}, so no later report can fix it`;

/** The history row's reason for a Finding on `device` a re-stand reopened, out of `acceptance`, `because` this. */
const uncovered = (device: string, because: string, acceptance: string) =>
  `Device ${device}: ${because}, so Standing acceptance ${acceptance} no longer covers it`;

/** The history row's reason for a change a Standing acceptance made. */
const coveredBy = (acceptance: { id: string; reason: string }) =>
  `Standing acceptance ${acceptance.id}: ${acceptance.reason}`;

const KIND_TO_COMPANY = "its kind was changed to company";
const LEFT = "its person left the Team";
const TAKEN_AWAY = "their Laptop profile was taken away";
const PROFILE_GIVEN = "its person was given another Laptop profile";

/**
 * A Team with its Admin, Alice and Bob (Members, each given their own Laptop profile allowing only ORG_A) and Carol (a
 * Lead, with none), and the app with the Device API and the Laptop profiles routes on one test clock and one Findings.
 * `clerk` adds Clerk calls to its membership list.
 */
async function world(clerk: Partial<ClerkOrganizations> = {}) {
  const { app, clock, findings, inClerk } = devicesApp(suite, {
    acceptedHashes: ACCEPTING_SHA,
    laptopProfiles: true,
    clerk,
  });
  const team = await newTeam(withTeam, [
    [ADMIN, "admin"],
    [ALICE, "member"],
    [BOB, "member"],
    [CAROL, "lead"],
  ]);
  const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
  const profileOf = async (person: string) => {
    const created = await profiles.create(
      team,
      laptopProfileInput({ allowedOrgs: [ORG_A] }),
      ADMIN,
    );
    if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
    expect(await profiles.give(team, person, created.profile.id, ADMIN)).toBe("given");
    return created.profile.id;
  };
  const p = await profileOf(ALICE);
  const q = await profileOf(BOB);

  const newDevice = async (as: string, kind: "company" | "personal" = "company") => {
    const { device_id, device_token } = await issued(suite, app, clock, as, team, kind);
    return { id: device_id, token: device_token };
  };

  /** A report from `from`, a minute after the last, signed in to `loginOrg`, `fields` replacing any: its answer. */
  const reporting = (from: { token: string }, loginOrg: string, fields = {}) => {
    clock.at += 60_000;
    return device(app, "POST", "/device/reports", {
      token: from.token,
      body: reportOf(loginOrg, fields),
    });
  };
  const report = async (from: { token: string }, loginOrg: string, fields = {}) =>
    expect((await reporting(from, loginOrg, fields)).status).toBe(204);

  /** The Admin sets a Standing acceptance in `profile`: the acceptance. */
  const standing = async (
    profile: string,
    over: { ruleId?: string; deviceKind: "company" | "personal"; reason?: string; days?: number },
  ) => {
    const set = await call(
      app,
      suite.key,
      "POST",
      `${LAPTOP_PROFILES_PATH}/${profile}/standing-acceptances`,
      {
        as: ADMIN,
        teamId: team,
        body: {
          ruleId: over.ruleId ?? RULE,
          deviceKind: over.deviceKind,
          reason: over.reason ?? REASON,
          reviewAt: inDays(over.days ?? 30),
        },
      },
    );
    expect(set.status).toBe(201);
    return StandingAcceptance.parse(set.body);
  };

  /** `as` changes the kind of the Device `on`, in `teamId`: its answer. */
  const setKind = (
    on: { id: string },
    kind: "company" | "personal",
    { as = ADMIN, teamId = team }: { as?: string; teamId?: string } = {},
  ) =>
    call(app, suite.key, "PUT", `/api/team/devices/${on.id}/kind`, {
      as,
      teamId,
      body: { kind },
    });

  /** A login by `as` naming `replaces` as the laptop's earlier Device, started and approved: its device code. */
  const approvedLogin = async (as: string, replaces?: string) => {
    const started = await device(app, "POST", "/device-codes", {
      body: {
        team,
        kind: "company",
        ...(replaces === undefined ? {} : { replaces_device_id: replaces }),
      },
    });
    expect(started.status).toBe(201);
    const codes = DeviceCodeStarted.parse(started.body);
    const approved = await call(app, suite.key, "POST", "/api/me/device-codes/approve", {
      as,
      teamId: team,
      body: { userCode: codes.user_code },
    });
    expect(approved.status).toBe(204);
    clock.at += 5_000;
    return codes.device_code;
  };
  const polling = (deviceCode: string) =>
    device(app, "POST", "/device-codes/token", { body: { device_code: deviceCode } });
  /** The poll's answer, issued: the new Device. */
  const issuedBy = async (deviceCode: string) => {
    const polled = await polling(deviceCode);
    expect(polled.status).toBe(201);
    const { device_id, device_token } = DeviceTokenIssued.parse(polled.body);
    return { id: device_id, token: device_token };
  };

  /** `as` puts `laptopProfileId` on `userId` (null takes theirs away), in `teamId`: its answer. */
  const assign = (
    userId: string,
    laptopProfileId: string | null,
    { as = ADMIN, teamId = team }: { as?: string; teamId?: string } = {},
  ) =>
    call(app, suite.key, "PUT", `/api/team/members/${userId}/laptop-profile`, {
      as,
      teamId,
      body: { laptopProfileId },
    });

  /** The Team's one Finding under `rule` (the outside-org Rule unless given) on `on`. */
  const findingOn = async (on: { id: string }, rule = RULE): Promise<Finding> => {
    const found = (await findings.list(team)).filter(
      (f) => f.rule_id === rule && f.asset.kind === "device" && f.asset.ref === on.id,
    );
    expect(found).toHaveLength(1);
    return found[0] as Finding;
  };

  /** The Finding's history rows, oldest first. */
  const historyOf = (finding: { id: string }) =>
    withTeam(team, (tx) =>
      tx
        .selectFrom("finding_history")
        .select([
          "status_before",
          "status_after",
          "actor_kind",
          "actor_id",
          "reason",
          "standing_acceptance_id",
        ])
        .where("finding_id", "=", finding.id)
        .orderBy("at")
        .orderBy("id")
        .execute(),
    );

  /** Every Finding of the Team and every history row, for a case that expects nothing to change. */
  const everything = async () => ({
    findings: await findings.list(team),
    history: await withTeam(team, (tx) =>
      tx.selectFrom("finding_history").selectAll().orderBy("id").execute(),
    ),
  });

  /** Every Finding on `on`, of any Rule. */
  const findingsOn = async (on: { id: string }) =>
    (await findings.list(team)).filter((f) => f.asset.kind === "device" && f.asset.ref === on.id);

  return {
    app,
    clock,
    findings,
    inClerk,
    team,
    p,
    q,
    newDevice,
    reporting,
    report,
    standing,
    setKind,
    approvedLogin,
    polling,
    issuedBy,
    assign,
    findingOn,
    findingsOn,
    historyOf,
    everything,
  };
}

/** `days` from now, on a whole second, as the API answers a date-time. */
const inDays = (days: number) =>
  new Date(Math.ceil(Date.now() / 1000) * 1000 + days * DAY_MS)
    .toISOString()
    .replace(/\.000Z$/, "Z");

describe("story 8: a Device no later report can reach (#886)", () => {
  it("a replaced Device's Findings are Fixed with a named reason", async () => {
    const w = await world();
    const old = await w.newDevice(ALICE);
    await w.report(old, ORG_B);
    const opened = await w.findingOn(old);
    expect(opened.status).toBe("open");

    const replacing = await w.issuedBy(await w.approvedLogin(ALICE, old.id));

    expect(await w.findingOn(old)).toMatchObject({
      status: "fixed",
      accepted_reason: null,
      accepted_until: null,
      unconfirmed_fix: null,
    });
    expect((await w.historyOf(opened)).at(-1)).toEqual({
      status_before: "open",
      status_after: "fixed",
      actor_kind: "person",
      actor_id: ALICE,
      reason: closed(old.id, `a later login replaced it with Device ${replacing.id}`),
      standing_acceptance_id: null,
    });
  });

  it("a take-away Fixes the person's Device Findings, and a report after a give reopens them", async () => {
    const w = await world();
    const [open, leads, standing, falsePositive] = [
      await w.newDevice(ALICE, "personal"),
      await w.newDevice(ALICE),
      await w.newDevice(ALICE),
      await w.newDevice(ALICE),
    ];
    const bobs = await w.newDevice(BOB);
    for (const laptop of [open, leads, falsePositive, bobs]) await w.report(laptop, ORG_B);
    const lead = { kind: "person" as const, id: CAROL };
    await w.findings.accept(w.team, (await w.findingOn(leads)).id, {
      actor: lead,
      reason: "The Lead's own reason",
      until: inDays(7),
    });
    await w.findings.markFalsePositive(w.team, (await w.findingOn(falsePositive)).id, {
      actor: lead,
      reason: "Not a login at all",
    });
    const set = await call(
      w.app,
      suite.key,
      "POST",
      `${LAPTOP_PROFILES_PATH}/${w.p}/standing-acceptances`,
      {
        as: ADMIN,
        teamId: w.team,
        body: { ruleId: RULE, deviceKind: "company", reason: REASON, reviewAt: inDays(30) },
      },
    );
    expect(set.status).toBe(201);
    const acceptance = StandingAcceptance.parse(set.body);
    await w.report(standing, ORG_B);
    const before = {
      open: await w.findingOn(open),
      leads: await w.findingOn(leads),
      standing: await w.findingOn(standing),
      falsePositive: await w.findingOn(falsePositive),
      bobs: await w.findingOn(bobs),
    };
    expect(
      [before.open, before.leads, before.standing, before.falsePositive].map((f) => f.status),
    ).toEqual(["open", "accepted", "accepted", "false_positive"]);
    expect(before.standing.accepted_reason).toBe(REASON);
    const falsePositiveHistory = await w.historyOf(before.falsePositive);

    expect((await w.assign(ALICE, null)).status).toBe(204);

    for (const [finding, on] of [
      [before.open, open],
      [before.leads, leads],
      [before.standing, standing],
    ] as const) {
      expect(await w.findingOn(on)).toMatchObject({
        status: "fixed",
        accepted_reason: null,
        accepted_until: null,
        unconfirmed_fix: null,
      });
      expect((await w.historyOf(finding)).at(-1)).toEqual({
        status_before: finding.status,
        status_after: "fixed",
        actor_kind: "person",
        actor_id: ADMIN,
        reason: closed(on.id, "their Laptop profile was taken away"),
        standing_acceptance_id: null,
      });
    }
    expect(await w.findingOn(falsePositive)).toEqual(before.falsePositive);
    expect(await w.historyOf(before.falsePositive)).toEqual(falsePositiveHistory);
    expect(await w.findingOn(bobs)).toEqual(before.bobs);

    // Given her profile back, her Device's next report that sees it reopens it under the Standing acceptance in force.
    expect((await w.assign(ALICE, w.p)).status).toBe(204);
    expect((await w.findingOn(standing)).status).toBe("fixed");
    await w.report(standing, ORG_B);
    expect(await w.findingOn(standing)).toMatchObject({
      status: "accepted",
      accepted_reason: REASON,
      accepted_until: acceptance.reviewAt,
    });
    expect((await w.historyOf(before.standing)).at(-1)).toMatchObject({
      status_before: "fixed",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      standing_acceptance_id: acceptance.id,
    });
  });

  it.each([
    [
      "a take-away of a profile the person doesn't hold",
      async (w: Awaited<ReturnType<typeof world>>) => {
        const carols = await giveAndReport(w, CAROL);
        // Her assignment gone outside the route, so the take-away finds nothing to take.
        await withTeam(w.team, (tx) =>
          tx
            .$extendTables<LaptopProfileTables>()
            .deleteFrom("laptop_profile_assignments")
            .where("user_id", "=", CAROL)
            .execute(),
        );
        return async () => {
          expect((await w.assign(CAROL, null)).status).toBe(204);
          return carols;
        };
      },
    ],
    [
      "a poll that names no earlier Device",
      async (w: Awaited<ReturnType<typeof world>>) => {
        const alices = await w.newDevice(ALICE);
        await w.report(alices, ORG_B);
        const deviceCode = await w.approvedLogin(ALICE);
        return async () => {
          await w.issuedBy(deviceCode);
          return alices;
        };
      },
    ],
    [
      "a poll that names another person's Device",
      async (w: Awaited<ReturnType<typeof world>>) => {
        const bobs = await w.newDevice(BOB);
        await w.report(bobs, ORG_B);
        const deviceCode = await w.approvedLogin(ALICE, bobs.id);
        return async () => {
          await w.issuedBy(deviceCode);
          return bobs;
        };
      },
    ],
  ])("a change that leaves the Device reachable closes nothing: %s", async (_name, arrange) => {
    const w = await world();
    const act = await arrange(w);
    const before = await w.everything();

    const reachable = await act();

    expect(await w.everything()).toEqual(before);
    expect((await w.findingOn(reachable)).status).toBe("open");
  });

  it.each([
    ["the report first: the poll then closes what it left", "report", { report: 204 }],
    ["the poll first: the report then finds no Device", "poll", { report: 401 }],
  ] as const)(
    "a replacing poll and a report on the old Device take turns: %s",
    async (_name, first, expected) => {
      const w = await world();
      const old = await w.newDevice(ALICE);
      await w.report(old, ORG_B);
      const opened = await w.findingOn(old);
      const deviceCode = await w.approvedLogin(ALICE, old.id);

      // The Team's Findings lock, held by another session: each queues on it, in the order started, before it locks a
      // row; a deadlock would fail one of them with a 500.
      const gate = await heldOpen(
        w.team,
        "select pg_advisory_xact_lock(hashtextextended($1::text, 0))",
        [w.team],
      );
      const acts = { report: () => w.reporting(old, ORG_B), poll: () => w.polling(deviceCode) };
      let answers: { report: { status: number }; poll: { status: number; body: unknown } };
      try {
        const firstAct = acts[first]();
        await gate.queued(1);
        const secondAct = acts[first === "report" ? "poll" : "report"]();
        await gate.queued(2);
        await gate.end("rollback");
        const [one, two] = await Promise.all([firstAct, secondAct]);
        answers = first === "report" ? { report: one, poll: two } : { report: two, poll: one };
      } finally {
        await gate.end("rollback");
      }

      expect(answers.report.status).toBe(expected.report);
      expect(answers.poll.status).toBe(201);
      const replacing = DeviceTokenIssued.parse(answers.poll.body);
      expect(await w.findingOn(old)).toMatchObject({ status: "fixed" });
      expect((await w.historyOf(opened)).at(-1)).toMatchObject({
        status_before: "open",
        status_after: "fixed",
        actor_kind: "person",
        actor_id: ALICE,
        reason: closed(old.id, `a later login replaced it with Device ${replacing.device_id}`),
      });
      // The old Device is gone: its token answers bad token.
      expect((await w.reporting(old, ORG_B)).status).toBe(401);
    },
  );

  it("the Overview's Fix rate leaves out a closed Finding, in fixed and in of", async () => {
    const w = await world();
    const [reportFixed, replaced] = [await w.newDevice(ALICE), await w.newDevice(ALICE)];
    const bobs = await w.newDevice(BOB);
    for (const laptop of [reportFixed, replaced, bobs]) await w.report(laptop, ORG_B);

    // A fix a report saw, and two closes: a replace and a take-away.
    await w.report(reportFixed, ORG_A);
    await w.issuedBy(await w.approvedLogin(ALICE, replaced.id));
    expect((await w.assign(BOB, null)).status).toBe(204);
    for (const on of [reportFixed, replaced, bobs]) {
      expect((await w.findingOn(on)).status).toBe("fixed");
    }

    const overview = await call(w.app, suite.key, "GET", "/api/overview", {
      as: ALICE,
      teamId: w.team,
    });

    expect(overview.status).toBe(200);
    expect(OverviewBody.parse(overview.body)).toMatchObject({
      open_now: 0,
      fix_rate: { fixed: 1, of: 1 },
    });
  });

  it("only an Admin's take-away touches Findings, and only their Team's", async () => {
    const w = await world();
    const alices = await w.newDevice(ALICE);
    await w.report(alices, ORG_B);
    const otherTeam = await newTeam(withTeam, [[ADMIN, "admin"]]);
    const before = await w.everything();

    expect((await w.assign(ALICE, null, { as: CAROL })).status).toBe(403);
    expect((await w.assign(ALICE, null, { as: BOB })).status).toBe(403);
    expect((await w.assign(ALICE, null, { teamId: otherTeam })).status).toBe(404);

    expect(await w.everything()).toEqual(before);
    expect((await w.findingOn(alices)).status).toBe("open");
    // Still hers: her Device's report is checked against it.
    await w.report(alices, ORG_A);
    expect((await w.findingOn(alices)).status).toBe("fixed");
  });
});

describe("story 8: a kind change or a profile given re-stands a Device's Findings (#887)", () => {
  it("a kind change re-applies the Standing acceptances", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "personal");
    const personal = await w.standing(w.p, { deviceKind: "personal" });
    const company = await w.standing(w.p, {
      ruleId: HASH_RULE,
      deviceKind: "company",
      reason: "Company laptops run a pinned build",
      days: 60,
    });
    await w.report(laptop, ORG_B, OTHER_GUARD_LOCAL);
    const login = await w.findingOn(laptop);
    const hash = await w.findingOn(laptop, HASH_RULE);
    expect([login.status, hash.status]).toEqual(["accepted", "open"]);

    expect((await w.setKind(laptop, "company")).status).toBe(204);

    // No company cover for the login Rule: it reopens, out of the personal acceptance, by the Admin.
    expect(await w.findingOn(laptop)).toMatchObject({
      status: "open",
      accepted_reason: null,
      accepted_until: null,
    });
    expect((await w.historyOf(login)).at(-1)).toEqual({
      status_before: "accepted",
      status_after: "open",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: uncovered(laptop.id, KIND_TO_COMPANY, personal.id),
      standing_acceptance_id: personal.id,
    });
    // The company cover for the hash Rule accepts its Open Finding.
    expect(await w.findingOn(laptop, HASH_RULE)).toMatchObject({
      status: "accepted",
      accepted_reason: company.reason,
      accepted_until: company.reviewAt,
    });
    expect((await w.historyOf(hash)).at(-1)).toEqual({
      status_before: "open",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: coveredBy(company),
      standing_acceptance_id: company.id,
    });

    // The kind it already has: no Finding changes.
    const before = await w.everything();
    expect((await w.setKind(laptop, "company")).status).toBe(204);
    expect(await w.everything()).toEqual(before);
  });

  it("a profile change re-applies the Standing acceptances", async () => {
    const w = await world();
    const [both, personalOne, leads, falsePositive] = [
      await w.newDevice(ALICE),
      await w.newDevice(ALICE, "personal"),
      await w.newDevice(ALICE),
      await w.newDevice(ALICE),
    ];
    // A Lead's acceptance and a False positive, set before any Standing acceptance.
    for (const laptop of [leads, falsePositive]) await w.report(laptop, ORG_B);
    const lead = { kind: "person" as const, id: CAROL };
    await w.findings.accept(w.team, (await w.findingOn(leads)).id, {
      actor: lead,
      reason: "The Lead's own reason",
      until: inDays(7),
    });
    await w.findings.markFalsePositive(w.team, (await w.findingOn(falsePositive)).id, {
      actor: lead,
      reason: "Not a login at all",
    });
    await w.standing(w.p, { deviceKind: "company" });
    const pPersonal = await w.standing(w.p, { deviceKind: "personal" });
    const qCompany = await w.standing(w.q, {
      deviceKind: "company",
      reason: "Q's people sign in to their client's org",
      days: 60,
    });
    const qHash = await w.standing(w.q, {
      ruleId: HASH_RULE,
      deviceKind: "company",
      reason: "Q's laptops run a pinned build",
    });
    await w.report(both, ORG_B, OTHER_GUARD_LOCAL);
    await w.report(personalOne, ORG_B);
    const login = await w.findingOn(both);
    const hash = await w.findingOn(both, HASH_RULE);
    const personalLogin = await w.findingOn(personalOne);
    expect([login.status, hash.status, personalLogin.status]).toEqual([
      "accepted",
      "open",
      "accepted",
    ]);
    const untouched = {
      leads: await w.findingOn(leads),
      falsePositive: await w.findingOn(falsePositive),
    };
    const untouchedHistory = {
      leads: await w.historyOf(untouched.leads),
      falsePositive: await w.historyOf(untouched.falsePositive),
    };

    expect((await w.assign(ALICE, w.q)).status).toBe(204);

    // Accepted under P's company cover: moves straight to Q's, as a renewal does.
    expect(await w.findingOn(both)).toMatchObject({
      status: "accepted",
      accepted_reason: qCompany.reason,
      accepted_until: qCompany.reviewAt,
    });
    expect((await w.historyOf(login)).at(-1)).toEqual({
      status_before: "accepted",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: coveredBy(qCompany),
      standing_acceptance_id: qCompany.id,
    });
    // Open, and Q covers its Rule: accepted.
    expect(await w.findingOn(both, HASH_RULE)).toMatchObject({
      status: "accepted",
      accepted_reason: qHash.reason,
      accepted_until: qHash.reviewAt,
    });
    expect((await w.historyOf(hash)).at(-1)).toMatchObject({
      status_after: "accepted",
      standing_acceptance_id: qHash.id,
    });
    // Accepted under P's personal cover, and Q has none: it reopens.
    expect(await w.findingOn(personalOne)).toMatchObject({
      status: "open",
      accepted_reason: null,
      accepted_until: null,
    });
    expect((await w.historyOf(personalLogin)).at(-1)).toEqual({
      status_before: "accepted",
      status_after: "open",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: uncovered(personalOne.id, PROFILE_GIVEN, pPersonal.id),
      standing_acceptance_id: pPersonal.id,
    });
    // A Lead's acceptance and a False positive stay as they are.
    expect(await w.findingOn(leads)).toEqual(untouched.leads);
    expect(await w.findingOn(falsePositive)).toEqual(untouched.falsePositive);
    expect(await w.historyOf(untouched.leads)).toEqual(untouchedHistory.leads);
    expect(await w.historyOf(untouched.falsePositive)).toEqual(untouchedHistory.falsePositive);

    // The profile she already holds: no Finding changes.
    const before = await w.everything();
    expect((await w.assign(ALICE, w.q)).status).toBe(204);
    expect(await w.everything()).toEqual(before);
  });

  it("a Finding a change reopened isn't a Lead's reopen", async () => {
    const w = await world();
    const [kindChanged, profileChanged] = [
      await w.newDevice(ALICE, "personal"),
      await w.newDevice(ALICE, "personal"),
    ];
    const leadReopened = await w.newDevice(ALICE);
    await w.report(leadReopened, ORG_B);
    const lead = { kind: "person" as const, id: CAROL };
    const byLead = await w.findingOn(leadReopened);
    await w.findings.accept(w.team, byLead.id, {
      actor: lead,
      reason: "The Lead's own reason",
      until: inDays(7),
    });
    await w.findings.reopen(w.team, byLead.id, { actor: lead, reason: "Not any more" });
    await w.standing(w.p, { deviceKind: "personal" });
    for (const laptop of [kindChanged, profileChanged]) await w.report(laptop, ORG_B);

    expect((await w.setKind(kindChanged, "company")).status).toBe(204);
    expect((await w.assign(ALICE, w.q)).status).toBe(204);
    expect((await w.findingOn(kindChanged)).status).toBe("open");
    expect((await w.findingOn(profileChanged)).status).toBe("open");

    const qCompany = await w.standing(w.q, { deviceKind: "company" });
    expect(await w.findingOn(kindChanged)).toMatchObject({
      status: "accepted",
      accepted_reason: qCompany.reason,
    });
    // A Lead's reopen still holds against a Standing acceptance set later.
    expect((await w.findingOn(leadReopened)).status).toBe("open");
    const qPersonal = await w.standing(w.q, { deviceKind: "personal" });
    expect(await w.findingOn(profileChanged)).toMatchObject({
      status: "accepted",
      accepted_reason: qPersonal.reason,
    });
  });

  it("only an Admin's kind or profile change touches Findings, and only their Team's", async () => {
    const w = await world();
    const alices = await w.newDevice(ALICE, "personal");
    await w.standing(w.p, { deviceKind: "personal" });
    await w.report(alices, ORG_B);
    expect((await w.findingOn(alices)).status).toBe("accepted");
    const otherTeam = await newTeam(withTeam, [[ADMIN, "admin"]]);
    const before = await w.everything();

    for (const as of [CAROL, BOB]) {
      expect((await w.setKind(alices, "company", { as })).status).toBe(403);
      expect((await w.assign(ALICE, w.q, { as })).status).toBe(403);
    }
    expect((await w.setKind(alices, "company", { teamId: otherTeam })).status).toBe(404);
    expect((await w.assign(ALICE, w.q, { teamId: otherTeam })).status).toBe(404);

    expect(await w.everything()).toEqual(before);
    // Still personal, and still hers under P: the Admin's own give then reopens it out of P's personal cover.
    const listed = await call(w.app, suite.key, "GET", "/api/team/devices", {
      as: ADMIN,
      teamId: w.team,
    });
    expect(TeamDevicesBody.parse(listed.body).devices).toMatchObject([
      { id: alices.id, kind: "personal" },
    ]);
    expect((await w.assign(ALICE, w.q)).status).toBe(204);
    expect((await w.findingOn(alices)).status).toBe("open");
  });
});

describe("story 8: a leaver's Devices (#1063)", () => {
  /** The Team's Findings lock, held by another session: a gate each act queues on, in the order started. */
  const findingsGate = (team: string) =>
    heldOpen(team, "select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [team]);

  it("a leaver's Device Findings are Fixed with a named reason", async () => {
    const w = await world();
    const alices = await w.newDevice(ALICE);
    await w.report(alices, ORG_B, { ...OTHER_GUARD_LOCAL, other_claude_folders: 2 });
    const lead = { kind: "person" as const, id: CAROL };
    await w.findings.accept(w.team, (await w.findingOn(alices, HASH_RULE)).id, {
      actor: lead,
      reason: "The Lead's own reason",
      until: inDays(7),
    });
    await w.findings.markFalsePositive(w.team, (await w.findingOn(alices, FOLDER_RULE)).id, {
      actor: lead,
      reason: "Not a second folder at all",
    });
    const before = {
      login: await w.findingOn(alices),
      hash: await w.findingOn(alices, HASH_RULE),
      falsePositive: await w.findingOn(alices, FOLDER_RULE),
    };
    expect([before.login.status, before.hash.status, before.falsePositive.status]).toEqual([
      "open",
      "accepted",
      "false_positive",
    ]);
    const falsePositiveHistory = await w.historyOf(before.falsePositive);

    await leave(suite, w.app, w.inClerk, w.team, ALICE);

    for (const [finding, rule] of [
      [before.login, RULE],
      [before.hash, HASH_RULE],
    ] as const) {
      expect(await w.findingOn(alices, rule)).toMatchObject({
        status: "fixed",
        accepted_reason: null,
        accepted_until: null,
        unconfirmed_fix: null,
      });
      expect((await w.historyOf(finding)).at(-1)).toEqual({
        status_before: finding.status,
        status_after: "fixed",
        actor_kind: "person",
        actor_id: ALICE,
        reason: closed(alices.id, LEFT),
        standing_acceptance_id: null,
      });
    }
    expect(await w.findingOn(alices, FOLDER_RULE)).toEqual(before.falsePositive);
    expect(await w.historyOf(before.falsePositive)).toEqual(falsePositiveHistory);
  });

  it("the leave step closes every Device of each leaver, and only theirs", async () => {
    const w = await world();
    const [first, second] = [await w.newDevice(ALICE), await w.newDevice(ALICE)];
    const bobs = await w.newDevice(BOB);
    for (const laptop of [first, second, bobs]) await w.report(laptop, ORG_B);
    const carols = await giveAndReport(w, CAROL);
    const bobsBefore = await w.findingOn(bobs);
    const bobsHistory = await w.historyOf(bobsBefore);

    const listed = await leaving(suite, w.app, w.inClerk, w.team, [ALICE, CAROL]);
    expect(listed.status).toBe(200);

    for (const [on, leaver] of [
      [first, ALICE],
      [second, ALICE],
      [carols, CAROL],
    ] as const) {
      const finding = await w.findingOn(on);
      expect(finding.status).toBe("fixed");
      expect((await w.historyOf(finding)).at(-1)).toMatchObject({
        status_before: "open",
        status_after: "fixed",
        actor_kind: "person",
        actor_id: leaver,
        reason: closed(on.id, LEFT),
      });
    }
    expect(await w.findingOn(bobs)).toEqual(bobsBefore);
    expect(bobsBefore.status).toBe("open");
    expect(await w.historyOf(bobsBefore)).toEqual(bobsHistory);
  });

  it("the Overview's Fix rate leaves out a leaver's closed Finding", async () => {
    const w = await world();
    const [alices, bobs] = [await w.newDevice(ALICE), await w.newDevice(BOB)];
    for (const laptop of [alices, bobs]) await w.report(laptop, ORG_B);

    // A fix a report saw, and a leaver's close.
    await w.report(bobs, ORG_A);
    await leave(suite, w.app, w.inClerk, w.team, ALICE);
    for (const on of [alices, bobs]) expect((await w.findingOn(on)).status).toBe("fixed");

    const overview = await call(w.app, suite.key, "GET", "/api/overview", {
      as: BOB,
      teamId: w.team,
    });

    expect(overview.status).toBe(200);
    expect(OverviewBody.parse(overview.body)).toMatchObject({
      open_now: 0,
      fix_rate: { fixed: 1, of: 1 },
    });
  });

  it("the Admin the leave step keeps has their Device Findings left as they are", async () => {
    const w = await world();
    expect((await w.assign(ADMIN, w.p)).status).toBe(204);
    const admins = await w.newDevice(ADMIN);
    await w.report(admins, ORG_B);
    const before = await w.everything();

    // Every Admin gone from Clerk: the leave step keeps the one who joined first, marked left.
    w.inClerk.delete(ADMIN);
    const listed = await call(w.app, suite.key, "GET", "/api/team/members", {
      as: CAROL,
      teamId: w.team,
    });
    expect(listed.status).toBe(200);
    expect(MembersBody.parse(listed.body).members).toContainEqual(
      expect.objectContaining({ userId: ADMIN, left: true }),
    );

    expect(await w.everything()).toEqual(before);
    expect((await w.findingOn(admins)).status).toBe("open");
  });

  it("a leave step that drops nobody closes nothing", async () => {
    const w = await world();
    const alices = await w.newDevice(ALICE);
    await w.report(alices, ORG_B);
    const before = await w.everything();

    // It takes no Findings lock: a People read answers while another session holds it.
    const gate = await findingsGate(w.team);
    try {
      const listed = await call(w.app, suite.key, "GET", "/api/team/members", {
        as: ADMIN,
        teamId: w.team,
      });
      expect(listed.status).toBe(200);
    } finally {
      await gate.end("rollback");
    }

    expect(await w.everything()).toEqual(before);
    expect((await w.findingOn(alices)).status).toBe("open");
  });

  it.each([
    ["the report first: the leave step then closes what it opened", "report"],
    ["the leave step first: the report then finds no Device", "leave"],
  ] as const)("a leave step and the leaver's report take turns: %s", async (_name, first) => {
    const w = await world();
    const alices = await w.newDevice(ALICE);

    // Each queues on the Team's Findings lock, in the order started; a deadlock would fail one of them with a 500.
    const gate = await findingsGate(w.team);
    const acts = {
      report: () => w.reporting(alices, ORG_B),
      leave: () => leaving(suite, w.app, w.inClerk, w.team, [ALICE]),
    };
    let answers: { report: Awaited<ReturnType<typeof w.reporting>>; leave: { status: number } };
    try {
      const firstAct = acts[first]();
      await gate.queued(1);
      const secondAct = acts[first === "report" ? "leave" : "report"]();
      await gate.queued(2);
      await gate.end("rollback");
      const [one, two] = await Promise.all([firstAct, secondAct]);
      answers =
        first === "report"
          ? { report: one as typeof answers.report, leave: two }
          : { report: two as typeof answers.report, leave: one };
    } finally {
      await gate.end("rollback");
    }

    expect(answers.leave.status).toBe(200);
    if (first === "report") {
      expect(answers.report.status).toBe(204);
      const opened = await w.findingOn(alices);
      expect(opened.status).toBe("fixed");
      expect((await w.historyOf(opened)).at(-1)).toMatchObject({
        status_before: "open",
        status_after: "fixed",
        actor_kind: "person",
        actor_id: ALICE,
        reason: closed(alices.id, LEFT),
      });
    } else {
      expect({ status: answers.report.status, code: codeOf(answers.report) }).toEqual({
        status: 401,
        code: "bad_token",
      });
      expect(await w.findingsOn(alices)).toEqual([]);
    }
  });

  it.each([
    ["the take-away first: the leave step then finds it closed", "takeAway", ADMIN, TAKEN_AWAY],
    ["the leave step first: the take-away then finds no such member", "leave", ALICE, LEFT],
  ] as const)(
    "a leave step and a take-away take turns: %s",
    async (_name, first, closedBy, because) => {
      const w = await world();
      const alices = await w.newDevice(ALICE);
      await w.report(alices, ORG_B);
      const opened = await w.findingOn(alices);

      const gate = await findingsGate(w.team);
      const acts = {
        takeAway: () => w.assign(ALICE, null),
        leave: () => leaving(suite, w.app, w.inClerk, w.team, [ALICE]),
      };
      let answers: { takeAway: { status: number }; leave: { status: number } };
      try {
        const firstAct = acts[first]();
        await gate.queued(1);
        const secondAct = acts[first === "takeAway" ? "leave" : "takeAway"]();
        await gate.queued(2);
        await gate.end("rollback");
        const [{ status: oneStatus }, { status: twoStatus }] = await Promise.all([
          firstAct,
          secondAct,
        ]);
        const [one, two] = [{ status: oneStatus }, { status: twoStatus }];
        answers =
          first === "takeAway" ? { takeAway: one, leave: two } : { takeAway: two, leave: one };
      } finally {
        await gate.end("rollback");
      }

      expect(answers).toEqual({
        takeAway: { status: first === "takeAway" ? 204 : 404 },
        leave: { status: 200 },
      });
      expect((await w.findingOn(alices)).status).toBe("fixed");
      const closes = (await w.historyOf(opened)).filter((row) => row.status_after === "fixed");
      expect(closes).toEqual([
        {
          status_before: "open",
          status_after: "fixed",
          actor_kind: "person",
          actor_id: closedBy,
          reason: closed(alices.id, because),
          standing_acceptance_id: null,
        },
      ]);
    },
  );

  it("a refused Role change keeps a leaver's Device Findings as they were", async () => {
    const w = await world();
    const alices = await w.newDevice(ALICE);
    await w.report(alices, ORG_B);
    const before = await w.everything();

    // Alice has left Clerk; the Role change drops her, then Clerk refuses to make Bob org:admin, so all of it rolls back.
    w.inClerk.delete(ALICE);
    const changed = await call(w.app, suite.key, "PUT", `/api/team/members/${BOB}/role`, {
      as: ADMIN,
      teamId: w.team,
      body: { role: "admin" },
    });
    expect(changed.status).toBe(502);

    expect(await w.everything()).toEqual(before);
    expect(
      await withTeam(w.team, (tx) =>
        tx.selectFrom("team_members").select("user_id").where("user_id", "=", ALICE).execute(),
      ),
    ).toEqual([{ user_id: ALICE }]);

    // A later People read drops her, and closes her Device's Findings then.
    const listed = await call(w.app, suite.key, "GET", "/api/team/members", {
      as: ADMIN,
      teamId: w.team,
    });
    expect(listed.status).toBe(200);
    expect((await w.findingOn(alices)).status).toBe("fixed");
  });

  it.each([
    ["an invitation", "invite"],
    ["a Role change", "changeRole"],
  ] as const)(
    "%s that drops a leaver holds no Device report while Clerk answers",
    async (_name, act) => {
      // Clerk answers each call only when the test lets it, after the report: a report held behind the Findings lock
      // while Clerk is asked would wait until Clerk timed out, and the act would answer 502.
      let clerkAsked!: () => void;
      const asked = new Promise<void>((resolve) => (clerkAsked = resolve));
      let letClerkAnswer!: () => void;
      const answered = new Promise<void>((resolve) => (letClerkAnswer = resolve));
      const slowly =
        <T>(answer: T) =>
        async () => {
          clerkAsked();
          await answered;
          return answer;
        };
      const w = await world({
        invitationsSince: slowly([]),
        invite: slowly({ kind: "invited", id: "inv_1" } as const),
        setMembershipRole: slowly("set" as const),
      });
      const [alices, bobs] = [await w.newDevice(ALICE), await w.newDevice(BOB)];
      await w.report(alices, ORG_B);

      w.inClerk.delete(ALICE);
      const acting =
        act === "invite"
          ? call(w.app, suite.key, "POST", "/api/team/invitations", {
              as: ADMIN,
              teamId: w.team,
              body: { emailAddress: "dana@example.com", role: "member" },
            })
          : call(w.app, suite.key, "PUT", `/api/team/members/${BOB}/role`, {
              as: ADMIN,
              teamId: w.team,
              body: { role: "admin" },
            });
      let reported: Awaited<ReturnType<typeof w.reporting>>;
      try {
        await asked;
        let gaveUp: NodeJS.Timeout | undefined;
        reported = await Promise.race([
          w.reporting(bobs, ORG_B),
          new Promise<never>((_resolve, reject) => {
            gaveUp = setTimeout(
              () => reject(new Error("Bob's report waited on Clerk's answer")),
              2000,
            );
          }),
        ]).finally(() => clearTimeout(gaveUp));
      } finally {
        letClerkAnswer();
      }
      expect(reported.status).toBe(204);
      expect((await acting).status).toBe(act === "invite" ? 201 : 200);

      expect((await w.findingOn(bobs)).status).toBe("open");
      const closedOne = await w.findingOn(alices);
      expect(closedOne.status).toBe("fixed");
      expect((await w.historyOf(closedOne)).at(-1)).toMatchObject({
        actor_id: ALICE,
        reason: closed(alices.id, LEFT),
      });
    },
  );
});

/** `person` given the Team's profile `p`, with a Device that reports outside it: the Device. */
async function giveAndReport(w: Awaited<ReturnType<typeof world>>, person: string) {
  expect((await w.assign(person, w.p)).status).toBe(204);
  const theirs = await w.newDevice(person);
  await w.report(theirs, ORG_B);
  return theirs;
}
