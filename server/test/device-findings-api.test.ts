// A Device's Findings when no later report can reach it (Guard Local spec #562, story 8; #886): the Device replaced
// by a later login (#875), or its person's Laptop profile taken away by an Admin. Each Open or Accepted Finding on it
// is Fixed, with the person whose action it was as its Actor and a reason naming the Device and the cause; a False
// positive stays. A later report that sees it reopens it, as any Fixed one. One app holds the Device API, the
// device-code approval and the Laptop profiles routes on the same Findings; the database is the suite's real one, each
// case with Teams of its own.
import { randomBytes } from "node:crypto";
import {
  DeviceCodeStarted,
  DeviceTokenIssued,
  OverviewBody,
  StandingAcceptance,
  type Finding,
} from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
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
  device,
  devicesApp,
  type DeviceSuite,
  issued,
  ORG_A,
  ORG_B,
  reportOf,
} from "./device-fixtures.ts";
import { ADMIN, call, heldOpen, newTeam, testKey } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const RULE = "guard/device-login-outside-org";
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

/**
 * A Team with its Admin, Alice and Bob (Members, each given their own Laptop profile allowing only ORG_A) and Carol (a
 * Lead, with none), and the app with the Device API and the Laptop profiles routes on one test clock and one Findings.
 */
async function world() {
  const { app, clock, findings } = devicesApp(suite, {
    acceptedHashes: ACCEPTING_SHA,
    laptopProfiles: true,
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
  await profileOf(BOB);

  const newDevice = async (as: string, kind: "company" | "personal" = "company") => {
    const { device_id, device_token } = await issued(suite, app, clock, as, team, kind);
    return { id: device_id, token: device_token };
  };

  /** A report from `from`, a minute after the last, signed in to `loginOrg`: its answer. */
  const reporting = (from: { token: string }, loginOrg: string) => {
    clock.at += 60_000;
    return device(app, "POST", "/device/reports", { token: from.token, body: reportOf(loginOrg) });
  };
  const report = async (from: { token: string }, loginOrg: string) =>
    expect((await reporting(from, loginOrg)).status).toBe(204);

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

  /** The Team's one Finding under the outside-org Rule on `on`. */
  const findingOn = async (on: { id: string }): Promise<Finding> => {
    const found = (await findings.list(team)).filter(
      (f) => f.rule_id === RULE && f.asset.kind === "device" && f.asset.ref === on.id,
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

  return {
    app,
    clock,
    findings,
    team,
    p,
    newDevice,
    reporting,
    report,
    approvedLogin,
    polling,
    issuedBy,
    assign,
    findingOn,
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

/** `person` given the Team's profile `p`, with a Device that reports outside it: the Device. */
async function giveAndReport(w: Awaited<ReturnType<typeof world>>, person: string) {
  expect((await w.assign(person, w.p)).status).toBe(204);
  const theirs = await w.newDevice(person);
  await w.report(theirs, ORG_B);
  return theirs;
}
