// Standing acceptances at the API (Guard Local spec #562, story 3; #837): an Admin sets one in a Laptop profile through
// `POST /api/team/laptop-profiles/:id/standing-acceptances`, for one Device Rule on one kind of Device, with a reason
// and a review date. Until then, each Finding under that Rule on a Device of that kind whose person holds the profile
// is Accepted, with the Admin as its cause: the Open ones when it's set, and each one a report opens, or sees again
// after it was Fixed. At the review date the daily Job reopens them. One app holds the Laptop profiles routes and the
// Device report route on the same Findings; the database is the suite's real one, each case with Teams of its own.
import { randomBytes, randomUUID } from "node:crypto";
import {
  LaptopProfilesBody,
  NO_SUCH_LAPTOP_PROFILE,
  StandingAcceptance,
  type Finding,
  type StandingAcceptanceSetBody,
} from "@warden/contracts";
import type { Transaction } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/schema.ts";
import { LAPTOP_PROFILES_PATH } from "../src/modules/guard/laptop-profile-routes.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import type { StandingAcceptanceTables } from "../src/modules/guard/standing-acceptances.ts";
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
import { ADMIN, call, newTeam, testKey, waitUntilBlockedBy } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const RULE = "guard/device-login-outside-org";
const HASH_RULE = "guard/device-hash-mismatch";
/** A Guard Local hash no list accepts: a report of it raises a hash mismatch. */
const OTHER_SHA = "0123456789abcdef".repeat(4);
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

/** `days` from now, on a whole second, as the API answers a date-time. Real time: the body's rule reads the real now. */
const inDays = (days: number) =>
  new Date(Math.ceil(Date.now() / 1000) * 1000 + days * DAY_MS)
    .toISOString()
    .replace(/\.000Z$/, "Z");

const setBody = (over: Partial<StandingAcceptanceSetBody> = {}): StandingAcceptanceSetBody => ({
  ruleId: RULE,
  deviceKind: "company",
  reason: REASON,
  reviewAt: inDays(30),
  ...over,
});

/**
 * A Team with its Admin, Alice (a Member given profile P), Bob (a Member given profile Q) and Carol (a Lead), both
 * profiles allowing only ORG_A, and the app with both routes on one test clock. `set` is the Admin's set route on
 * P; `report` reports from a Device as `reportOf` makes it. `wrapFindings` is `devicesApp`'s.
 */
async function world({
  wrapFindings,
}: Pick<NonNullable<Parameters<typeof devicesApp>[1]>, "wrapFindings"> = {}) {
  const { app, clock, findings } = devicesApp(suite, {
    acceptedHashes: ACCEPTING_SHA,
    laptopProfiles: true,
    ...(wrapFindings === undefined ? {} : { wrapFindings }),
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
  const newDevice = async (as: string, kind: "company" | "personal") => {
    const { device_id, device_token } = await issued(suite, app, clock, as, team, kind);
    return { id: device_id, token: device_token };
  };

  const set = (
    body: unknown = setBody(),
    {
      as = ADMIN,
      teamId = team,
      profile = p,
    }: { as?: string; teamId?: string; profile?: string } = {},
  ) =>
    call(app, suite.key, "POST", `${LAPTOP_PROFILES_PATH}/${profile}/standing-acceptances`, {
      as,
      teamId,
      body,
    });

  const report = async (from: { token: string }, loginOrg: string, fields = {}) => {
    clock.at += 60_000;
    const answer = await device(app, "POST", "/device/reports", {
      token: from.token,
      body: reportOf(loginOrg, fields),
    });
    expect(answer.status).toBe(204);
  };

  /** The Team's one Finding under `rule` on `on`. */
  const findingOn = async (on: { id: string }, rule = RULE): Promise<Finding> => {
    const found = (await findings.list(team)).filter(
      (f) => f.rule_id === rule && f.asset.kind === "device" && f.asset.ref === on.id,
    );
    expect(found).toHaveLength(1);
    return found[0] as Finding;
  };

  /** The Finding's history rows, oldest first, with the Standing acceptance each names. */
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

  return { app, clock, findings, team, p, q, newDevice, set, report, findingOn, historyOf };
}

/** The Team's standing_acceptances rows, oldest first. */
const acceptanceRows = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .$extendTables<StandingAcceptanceTables>()
      .selectFrom("standing_acceptances")
      .selectAll()
      .orderBy("set_at")
      .orderBy("id")
      .execute(),
  );

/** The Standing acceptance a 201 answered. */
function setOk(answer: { status: number; body: unknown }) {
  expect(answer.status).toBe(201);
  return StandingAcceptance.parse(answer.body);
}

describe("story 3: an Admin's Standing acceptance", () => {
  it("answers 201, and a report then opens the Finding it covers as Accepted, with the Admin as its cause", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    const body = setBody();

    const acceptance = setOk(await w.set(body));
    expect(acceptance).toEqual({
      id: acceptance.id,
      laptopProfileId: w.p,
      ruleId: RULE,
      deviceKind: "company",
      reason: REASON,
      reviewAt: body.reviewAt,
      setBy: ADMIN,
      setAt: acceptance.setAt,
    });

    await w.report(laptop, ORG_B);
    const finding = await w.findingOn(laptop);
    expect(finding).toMatchObject({
      status: "accepted",
      accepted_reason: REASON,
      accepted_until: body.reviewAt,
    });
    expect(await w.historyOf(finding)).toEqual([
      {
        status_before: null,
        status_after: "accepted",
        actor_kind: "person",
        actor_id: ADMIN,
        reason: `Standing acceptance ${acceptance.id}: ${REASON}`,
        standing_acceptance_id: acceptance.id,
      },
    ]);
  });

  it("reopens them at the review date, and a later report leaves the Finding Open", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    const { reviewAt } = setOk(await w.set(setBody({ reviewAt: inDays(1) })));
    await w.report(laptop, ORG_B);
    const finding = await w.findingOn(laptop);
    expect(finding.status).toBe("accepted");

    const after = Date.parse(reviewAt) + 60_000;
    expect(await w.findings.expireAcceptances(w.team, new Date(after))).toEqual([finding.id]);
    expect((await w.historyOf(finding)).at(-1)).toMatchObject({
      status_before: "accepted",
      status_after: "open",
      actor_kind: "job",
    });

    w.clock.at = after;
    await w.report(laptop, ORG_B);
    expect(await w.findingOn(laptop)).toMatchObject({ status: "open", accepted_reason: null });
    expect(await w.historyOf(finding)).toHaveLength(2);
  });

  it("covers only its Rule, its kind of Device and its profile", async () => {
    const w = await world();
    const company = await w.newDevice(ALICE, "company");
    const personal = await w.newDevice(ALICE, "personal");
    const bobs = await w.newDevice(BOB, "company");
    setOk(await w.set());

    await w.report(personal, ORG_B);
    await w.report(bobs, ORG_B);
    await w.report(company, ORG_B, { guard_local: { version: "0.1.1", sha256: OTHER_SHA } });

    expect((await w.findingOn(personal)).status).toBe("open");
    expect((await w.findingOn(bobs)).status).toBe("open");
    expect((await w.findingOn(company, HASH_RULE)).status).toBe("open");
    expect((await w.findingOn(company)).status).toBe("accepted");
  });

  it("accepts the Open Findings it covers when it's set, and leaves a Lead's acceptance and a False positive as they are", async () => {
    const w = await world();
    const [open, leads, falsePositive] = [
      await w.newDevice(ALICE, "company"),
      await w.newDevice(ALICE, "company"),
      await w.newDevice(ALICE, "company"),
    ];
    for (const laptop of [open, leads, falsePositive]) await w.report(laptop, ORG_B);
    const lead = { kind: "person" as const, id: CAROL };
    const leadsUntil = inDays(7);
    await w.findings.accept(w.team, (await w.findingOn(leads)).id, {
      actor: lead,
      reason: "The Lead's own reason",
      until: leadsUntil,
    });
    await w.findings.markFalsePositive(w.team, (await w.findingOn(falsePositive)).id, {
      actor: lead,
      reason: "Not a login at all",
    });
    const before = {
      leads: await w.findingOn(leads),
      falsePositive: await w.findingOn(falsePositive),
    };

    const acceptance = setOk(await w.set());

    const accepted = await w.findingOn(open);
    expect(accepted).toMatchObject({
      status: "accepted",
      accepted_reason: REASON,
      accepted_until: acceptance.reviewAt,
    });
    expect((await w.historyOf(accepted)).at(-1)).toEqual({
      status_before: "open",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: `Standing acceptance ${acceptance.id}: ${REASON}`,
      standing_acceptance_id: acceptance.id,
    });
    expect(await w.findingOn(leads)).toEqual(before.leads);
    expect(before.leads).toMatchObject({
      accepted_reason: "The Lead's own reason",
      accepted_until: leadsUntil,
    });
    expect(await w.findingOn(falsePositive)).toEqual(before.falsePositive);
    expect(before.falsePositive.status).toBe("false_positive");
  });

  it("reopens a Fixed Finding a report sees again as Accepted, and a Lead's reopen sticks", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    await w.report(laptop, ORG_B);
    await w.report(laptop, ORG_A);
    expect((await w.findingOn(laptop)).status).toBe("fixed");
    const acceptance = setOk(await w.set());
    expect((await w.findingOn(laptop)).status).toBe("fixed");

    await w.report(laptop, ORG_B);
    const reopened = await w.findingOn(laptop);
    expect(reopened).toMatchObject({ status: "accepted", accepted_reason: REASON });
    expect((await w.historyOf(reopened)).at(-1)).toMatchObject({
      status_before: "fixed",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      standing_acceptance_id: acceptance.id,
    });

    await w.findings.reopen(w.team, reopened.id, {
      actor: { kind: "person", id: CAROL },
      reason: "Look at this one again",
    });
    await w.report(laptop, ORG_B);
    expect((await w.findingOn(laptop)).status).toBe("open");
  });

  it("covers nothing past its review date; a new one for the same Rule and kind is then in force, and both rows are kept", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    const first = setOk(await w.set(setBody({ reviewAt: inDays(1) })));
    w.clock.at = Date.parse(first.reviewAt) + 60_000;

    await w.report(laptop, ORG_B);
    expect((await w.findingOn(laptop)).status).toBe("open");

    const second = setOk(await w.set(setBody({ reason: "Renewed for the next quarter" })));
    expect(await w.findingOn(laptop)).toMatchObject({
      status: "accepted",
      accepted_reason: "Renewed for the next quarter",
      accepted_until: second.reviewAt,
    });
    expect((await acceptanceRows(w.team)).map((row) => row.id)).toEqual([first.id, second.id]);
  });

  it("set again before its review date, moves the Findings the earlier one accepted to the new reason and date", async () => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    const first = setOk(await w.set(setBody({ reviewAt: inDays(7) })));
    await w.report(laptop, ORG_B);
    expect((await w.findingOn(laptop)).accepted_until).toBe(first.reviewAt);

    const second = setOk(await w.set(setBody({ reason: "Renewed", reviewAt: inDays(60) })));

    const renewed = await w.findingOn(laptop);
    expect(renewed).toMatchObject({
      status: "accepted",
      accepted_reason: "Renewed",
      accepted_until: second.reviewAt,
    });
    expect((await w.historyOf(renewed)).at(-1)).toEqual({
      status_before: "accepted",
      status_after: "accepted",
      actor_kind: "person",
      actor_id: ADMIN,
      reason: `Standing acceptance ${second.id}: Renewed`,
      standing_acceptance_id: second.id,
    });
    // The first one's date no longer reopens it.
    const pastFirst = new Date(Date.parse(first.reviewAt) + 60_000);
    expect(await w.findings.expireAcceptances(w.team, pastFirst)).toEqual([]);
  });

  it("set again, leaves a Finding a Lead reopened Open, and accepts one the daily Job reopened", async () => {
    const w = await world();
    const [reopenedByLead, reopenedByJob] = [
      await w.newDevice(ALICE, "company"),
      await w.newDevice(ALICE, "company"),
    ];
    const first = setOk(await w.set(setBody({ reviewAt: inDays(1) })));
    for (const laptop of [reopenedByLead, reopenedByJob]) await w.report(laptop, ORG_B);
    await w.findings.reopen(w.team, (await w.findingOn(reopenedByLead)).id, {
      actor: { kind: "person", id: CAROL },
      reason: "Look at this one again",
    });
    expect(
      await w.findings.expireAcceptances(w.team, new Date(Date.parse(first.reviewAt) + 60_000)),
    ).toEqual([(await w.findingOn(reopenedByJob)).id]);

    const second = setOk(await w.set(setBody({ reason: "Set again" })));

    expect(await w.findingOn(reopenedByLead)).toMatchObject({
      status: "open",
      accepted_reason: null,
    });
    expect(await w.findingOn(reopenedByJob)).toMatchObject({
      status: "accepted",
      accepted_reason: "Set again",
      accepted_until: second.reviewAt,
    });
  });

  it("covers a report by the kind its Device has when the Scan runs, not when its token was checked (#870)", async () => {
    // The report is held just before its Scan, as one waiting for the Team's Findings lock is, while an Admin's kind
    // change commits: its Personal device is now a Company device, which no acceptance covers.
    const before: { run?: () => Promise<void> } = {};
    const w = await world({
      wrapFindings: (findings) => ({
        ...findings,
        scanLocked: async (coverage, work, limits) => {
          await before.run?.();
          return findings.scanLocked(coverage, work, limits);
        },
      }),
    });
    const laptop = await w.newDevice(ALICE, "personal");
    setOk(await w.set(setBody({ deviceKind: "personal" })));
    before.run = async () => {
      before.run = undefined;
      const changed = await call(w.app, suite.key, "PUT", `/api/team/devices/${laptop.id}/kind`, {
        as: ADMIN,
        teamId: w.team,
        body: { kind: "company" },
      });
      expect(changed.status).toBe(204);
    };

    await w.report(laptop, ORG_B);

    expect(before.run).toBeUndefined();
    expect(await w.findingOn(laptop)).toMatchObject({ status: "open", accepted_reason: null });
  });

  it.each([
    ["the set first: the kind change then reopens what it accepted", "set"],
    ["the kind change first: the set then finds no Personal device", "kind"],
  ] as const)(
    "a Standing acceptance set and a kind change take turns: %s",
    async (_name, first) => {
      // The first holds its transaction, the Team's Findings lock in it, until the second waits on it; a set that read
      // the Device's kind outside the lock, or a kind change that skipped the re-stand, would leave the Finding Accepted.
      const hold: Partial<Record<"set" | "kind", (tx: Transaction<Database>) => Promise<void>>> =
        {};
      const held =
        (which: "set" | "kind") =>
        <T>(work: (tx: Transaction<Database>) => Promise<T>) =>
        async (tx: Transaction<Database>) => {
          const result = await work(tx);
          await hold[which]?.(tx);
          return result;
        };
      const w = await world({
        wrapFindings: (findings) => ({
          ...findings,
          acceptStanding: (team, work) => findings.acceptStanding(team, held("set")(work)),
          deviceChange: (team, work) => findings.deviceChange(team, held("kind")(work)),
        }),
      });
      const laptop = await w.newDevice(ALICE, "personal");
      await w.report(laptop, ORG_B);
      expect((await w.findingOn(laptop)).status).toBe("open");
      const acts = {
        set: () => w.set(setBody({ deviceKind: "personal" })),
        kind: () =>
          call(w.app, suite.key, "PUT", `/api/team/devices/${laptop.id}/kind`, {
            as: ADMIN,
            teamId: w.team,
            body: { kind: "company" },
          }),
      };
      const second = first === "set" ? "kind" : "set";
      let secondAct: Promise<{ status: number; body: unknown }> | undefined;
      hold[first] = async (tx) => {
        delete hold[first];
        secondAct = acts[second]();
        await waitUntilBlockedBy(tx, secondAct);
      };

      const answers = { [first]: await acts[first](), [second]: await secondAct };

      expect(answers.set?.status).toBe(201);
      expect(answers.kind?.status).toBe(204);
      expect(await w.findingOn(laptop)).toMatchObject({ status: "open", accepted_reason: null });
    },
  );
});

describe("GET /api/team/laptop-profiles: standingAcceptances", () => {
  it("lists the newest per profile, Rule and kind, past ones included, and never another Team's", async () => {
    const w = await world();
    const b = await world();
    const replaced = setOk(await w.set());
    const newest = setOk(await w.set(setBody({ reason: "Set again" })));
    const personal = setOk(await w.set(setBody({ ruleId: HASH_RULE, deviceKind: "personal" })));
    const onQ = setOk(await w.set(setBody(), { profile: w.q }));
    setOk(await b.set());
    const past = await withTeam(w.team, (tx) =>
      tx
        .$extendTables<StandingAcceptanceTables>()
        .insertInto("standing_acceptances")
        .values({
          team_id: w.team,
          laptop_profile_id: w.p,
          rule_id: HASH_RULE,
          device_kind: "company",
          reason: "Long past",
          review_at: new Date("2026-01-01T00:00:00Z"),
          set_by: ADMIN,
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
    );

    const listed = await call(w.app, suite.key, "GET", LAPTOP_PROFILES_PATH, {
      as: ADMIN,
      teamId: w.team,
    });
    expect(listed.status).toBe(200);
    const { standingAcceptances } = LaptopProfilesBody.parse(listed.body);
    const ids = standingAcceptances.map((a) => a.id).sort();
    expect(ids).toEqual([newest.id, personal.id, onQ.id, past.id].sort());
    expect(ids).not.toContain(replaced.id);
    for (const set of [newest, personal, onQ]) {
      expect(standingAcceptances.find((a) => a.id === set.id)).toEqual(set);
    }
    expect(standingAcceptances.find((a) => a.id === past.id)).toMatchObject({
      laptopProfileId: w.p,
      ruleId: HASH_RULE,
      deviceKind: "company",
      reviewAt: "2026-01-01T00:00:00Z",
    });
  });
});

describe("the set route refuses", () => {
  it.each([
    ["a Lead", CAROL],
    ["a Member", ALICE],
  ])("%s with 403, writing nothing", async (_who, as) => {
    const w = await world();
    const laptop = await w.newDevice(ALICE, "company");
    await w.report(laptop, ORG_B);

    expect((await w.set(setBody(), { as })).status).toBe(403);

    expect(await acceptanceRows(w.team)).toEqual([]);
    expect((await w.findingOn(laptop)).status).toBe("open");
  });

  it("another Team's profile, a non-UUID id and an unknown one with 404, changing no Finding", async () => {
    const w = await world();
    const b = await world();
    const laptop = await w.newDevice(ALICE, "company");
    await w.report(laptop, ORG_B);

    for (const answer of [
      await w.set(setBody(), { teamId: b.team, profile: w.p }),
      await w.set(setBody(), { profile: "not-a-uuid" }),
      await w.set(setBody(), { profile: randomUUID() }),
    ]) {
      expect(answer).toMatchObject({ status: 404, body: { error: NO_SUCH_LAPTOP_PROFILE } });
    }

    expect(await acceptanceRows(w.team)).toEqual([]);
    expect(await acceptanceRows(b.team)).toEqual([]);
    expect((await w.findingOn(laptop)).status).toBe("open");
  });

  it.each([
    ["a Judge Rule", setBody({ ruleId: "guard/agent-sends-secrets" as never })],
    [
      "the unrouted-folder Device Rule, a flag only (#1053)",
      setBody({ ruleId: "guard/device-unrouted-claude-folder" as never }),
    ],
    ["a review date in the past", setBody({ reviewAt: "2026-01-01T00:00:00Z" })],
  ])("%s with 400, writing nothing", async (_name, body) => {
    const w = await world();
    const answer = await w.set(body);
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ error: expect.any(String) });
    expect(await acceptanceRows(w.team)).toEqual([]);
  });
});
