// The Team's Devices on the dashboard API (Guard Local spec #562, story 8; #870): `GET /api/team/devices` lists them
// for a Lead or an Admin, each with its person, kind, last seen and latest accepted report, which the report route
// stores; `PUT /api/team/devices/:id/kind` lets an Admin change a Device's kind, which the Device API then answers.
// Clerk is a fake membership list; the database is the suite's real one, each case with Teams of its own; one test
// clock drives the Devices store and the limits.
import { randomUUID } from "node:crypto";
import { DeviceBody, TeamDevicesBody } from "@warden/contracts";
import type { Hono } from "hono";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { isoDateTime } from "../src/findings/index.ts";
import type { DeviceTables } from "../src/modules/guard/devices.ts";
import { hashOfSecret } from "../src/modules/guard/team-secret.ts";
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
  linked,
  ORG_A,
  reportOf,
  teamWithProfile,
} from "./device-fixtures.ts";
import { ADMIN, call, takeAway, testKey } from "./helpers.ts";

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

/** Bob is the Team's Lead and Carol a Member; neither has a Laptop profile. Alice, a Member, has one. */
const LEAD = BOB;
const MEMBER = CAROL;

/** A Team as `teamWithProfile` makes it, with Bob its Lead and Carol a Member. */
const team = () =>
  teamWithProfile(
    suite,
    [ORG_A],
    [
      [LEAD, "lead"],
      [MEMBER, "member"],
    ],
  );

const appWith = (options?: Parameters<typeof devicesApp>[1]) =>
  devicesApp(suite, { acceptedHashes: ACCEPTING_SHA, ...options });

const listAs = (app: App, as: string, t: string) =>
  call(app, suite.key, "GET", "/api/team/devices", { as, teamId: t });

/** The Team's Devices, as its Lead lists them. */
async function listed(app: App, t: string) {
  const answer = await listAs(app, LEAD, t);
  expect(answer.status).toBe(200);
  return TeamDevicesBody.parse(answer.body).devices;
}

const setKind = (app: App, as: string, t: string, id: string, body: unknown) =>
  call(app, suite.key, "PUT", `/api/team/devices/${id}/kind`, { as, teamId: t, body });

const report = (app: App, token: string, body: unknown) =>
  device(app, "POST", "/device/reports", { token, body });

/** The Team's Devices' rows: kind, latest report and its receipt, by id. */
const deviceRows = async (t: string) =>
  Object.fromEntries(
    (
      await withTeam(t, (tx) =>
        tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select(["id", "kind", "latest_report", "latest_report_at"])
          .execute(),
      )
    ).map(({ id, ...row }) => [id, row]),
  );

/** `userId`'s Role in Team `t`, from their Role row, or undefined when they have none. */
const roleOf = async (t: string, userId: string) =>
  (
    await withTeam(t, (tx) =>
      tx.selectFrom("team_members").select("role").where("user_id", "=", userId).executeTakeFirst(),
    )
  )?.role;

/** A report with SafeAgents and the plugin installed, so each part of the body is stored. */
const fullReport = reportOf(ORG_A, {
  safeagents: { sha256: "b".repeat(64) },
  plugin: { sha256: "c".repeat(64) },
});

describe("story 8: a Lead reads the Team's Devices", () => {
  it("a Lead lists each Device with its person, kind, last seen and latest report", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_id, device_token } = await linked(suite, app, clock, t);
    const createdAt = isoDateTime(new Date(clock.at));

    clock.at += 60_000;
    expect((await report(app, device_token, fullReport)).status).toBe(204);
    const receivedAt = isoDateTime(new Date(clock.at));
    clock.at += 60_000;
    expect((await device(app, "POST", "/device/heartbeat", { token: device_token })).status).toBe(
      204,
    );
    const seenAt = isoDateTime(new Date(clock.at));

    expect(await listed(app, t)).toEqual([
      {
        id: device_id,
        userId: ALICE,
        kind: "company",
        createdAt,
        lastSeenAt: seenAt,
        latestReport: { receivedAt, report: fullReport },
      },
    ]);
  });

  it("lists a Device that never reported with no last seen and no latest report, by person, then oldest first", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const first = await linked(suite, app, clock, t);
    const second = await linked(suite, app, clock, t, "personal");
    expect((await report(app, first.device_token, fullReport)).status).toBe(204);

    const devices = await listed(app, t);
    expect(devices.map((d) => [d.id, d.kind])).toEqual([
      [first.device_id, "company"],
      [second.device_id, "personal"],
    ]);
    expect(devices[1]).toMatchObject({ lastSeenAt: null, latestReport: null });
  });
});

describe("the latest report", () => {
  it("a refused report leaves the latest report as it was", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_id, device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, fullReport)).status).toBe(204);
    const stored = (await listed(app, t))[0]?.latestReport;
    expect(stored).toEqual({ receivedAt: isoDateTime(new Date(clock.at)), report: fullReport });
    const rows = await deviceRows(t);

    clock.at += 60_000;
    expect((await report(app, device_token, reportOf("acme"))).status).toBe(400);
    expect((await listed(app, t))[0]?.latestReport).toEqual(stored);

    clock.at += 60_000;
    expect(await takeAway(withTeam, t, ALICE)).toBe("taken");
    const refused = await report(app, device_token, reportOf(null));
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe("no_laptop_profile");
    expect((await listed(app, t))[0]?.latestReport).toEqual(stored);
    expect(await deviceRows(t)).toEqual(rows);
    expect(Object.keys(rows)).toEqual([device_id]);
  });

  it("is replaced by a later report", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, fullReport)).status).toBe(204);
    clock.at += 60_000;
    const later = reportOf(null, { plugin: { sha256: "d".repeat(64) } });
    expect((await report(app, device_token, later)).status).toBe(204);
    expect((await listed(app, t))[0]?.latestReport).toEqual({
      receivedAt: isoDateTime(new Date(clock.at)),
      report: later,
    });
  });

  it("keeps each login org lower case, as profiles keep their allowed orgs", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_token } = await linked(suite, app, clock, t);
    expect((await report(app, device_token, reportOf(ORG_A.toUpperCase()))).status).toBe(204);
    expect((await listed(app, t))[0]?.latestReport?.report).toEqual(reportOf(ORG_A));
  });

  it("an older report never replaces a newer one", async () => {
    // The first report is held just before its Scan, as one waiting for the Team's Findings lock is, while a second,
    // received a minute later, commits.
    const before: { run?: () => Promise<void> } = {};
    const { app, clock } = appWith({
      wrapFindings: (findings) => ({
        ...findings,
        scanLocked: async (coverage, work, limits) => {
          await before.run?.();
          return findings.scanLocked(coverage, work, limits);
        },
      }),
    });
    const t = await team();
    const { device_token } = await linked(suite, app, clock, t);
    const newer = reportOf(null, { plugin: { sha256: "d".repeat(64) } });
    const newerAt = { at: 0 };
    before.run = async () => {
      before.run = undefined;
      clock.at += 60_000;
      newerAt.at = clock.at;
      expect((await report(app, device_token, newer)).status).toBe(204);
    };

    expect((await report(app, device_token, fullReport)).status).toBe(204);

    expect((await listed(app, t))[0]?.latestReport).toEqual({
      receivedAt: isoDateTime(new Date(newerAt.at)),
      report: newer,
    });
  });
});

describe("who lists Devices", () => {
  it("only a Lead or an Admin lists Devices, and only their Team's", async () => {
    const { app, clock } = appWith();
    const teamA = await team();
    const teamB = await team();
    const a = await linked(suite, app, clock, teamA);
    const b = await linked(suite, app, clock, teamB);
    expect((await report(app, a.device_token, fullReport)).status).toBe(204);

    expect((await listAs(app, MEMBER, teamA)).status).toBe(403);
    expect((await listAs(app, ALICE, teamA)).status).toBe(403);

    const asAdmin = await listAs(app, ADMIN, teamA);
    expect(asAdmin.status).toBe(200);
    expect(TeamDevicesBody.parse(asAdmin.body).devices.map((d) => d.id)).toEqual([a.device_id]);
    expect((await listed(app, teamB)).map((d) => d.id)).toEqual([b.device_id]);

    // No answer carries a token or its hash.
    for (const answer of [asAdmin, await listAs(app, LEAD, teamB)]) {
      for (const { device_token } of [a, b]) {
        expect(answer.text).not.toContain(device_token.split(".")[1]);
        expect(answer.text).not.toContain(hashOfSecret(device_token));
      }
      expect(answer.text).not.toMatch(/token/i);
    }
  });

  // As `GET /api/team/members` refuses them: Clerk's membership list no longer holds the person, while their Role row
  // is kept, as the leave step keeps the last Admin's (threat A8), or as it stands before any leave step runs (#1357).
  it.each([
    ["a Lead whose Role row no leave step has dropped yet", LEAD, false],
    ["the last Admin, kept by a People read's leave step", ADMIN, true],
  ])(
    "refuses a person who has left the Team 403 no_team, with no Device: %s (#1357)",
    async (_name, leaver, peopleRead) => {
      const { app, clock, inClerk } = appWith();
      const t = await team();
      const { device_id } = await linked(suite, app, clock, t);
      inClerk.delete(leaver);
      if (peopleRead) {
        const people = await call(app, suite.key, "GET", "/api/team/members", {
          as: LEAD,
          teamId: t,
        });
        expect(people.status).toBe(200);
      }
      expect(await roleOf(t, leaver)).toBe(leaver === ADMIN ? "admin" : "lead");

      const answer = await listAs(app, leaver, t);

      expect(answer.status).toBe(403);
      expect(answer.body).toEqual({ error: "Choose a Team first", code: "no_team" });
      expect(answer.text).not.toContain(device_id);
      // Someone still in the Team lists it as before.
      const stays = leaver === ADMIN ? LEAD : ADMIN;
      const asStays = await listAs(app, stays, t);
      expect(asStays.status).toBe(200);
      expect(TeamDevicesBody.parse(asStays.body).devices.map((d) => d.id)).toEqual([device_id]);
    },
  );

  // A reader whose answer was already asked: Clerk is asked again at the next read, so a leaver is refused at once, as
  // the members list refuses them, and nothing kept from a read while they were in the Team lets them through (#1357).
  it.each([
    ["a Lead", LEAD],
    ["the last Admin", ADMIN],
  ])(
    "refuses %s at the first Devices read after they leave, though a read while in the Team came just before (#1357)",
    async (_name, leaver) => {
      const { app, clock, inClerk } = appWith();
      const t = await team();
      const { device_id } = await linked(suite, app, clock, t);
      const before = await listAs(app, leaver, t);
      expect(before.status).toBe(200);
      expect(TeamDevicesBody.parse(before.body).devices.map((d) => d.id)).toEqual([device_id]);

      inClerk.delete(leaver);
      const answer = await listAs(app, leaver, t);

      expect(answer.status).toBe(403);
      expect(answer.body).toEqual({ error: "Choose a Team first", code: "no_team" });
      expect(answer.text).not.toContain(device_id);
    },
  );

  // The last Admin keeps their Role row through the leave step (threat A8), so once back in Clerk's Organization they
  // read the Devices again at once, with no refusal kept from before (#1357).
  it("lets a person refused as having left read the Devices at once when they are back in the Team (#1357)", async () => {
    const { app, clock, inClerk } = appWith();
    const t = await team();
    const { device_id } = await linked(suite, app, clock, t);
    inClerk.delete(ADMIN);
    expect((await listAs(app, ADMIN, t)).status).toBe(403);
    expect(await roleOf(t, ADMIN)).toBe("admin");

    inClerk.add(ADMIN);
    const answer = await listAs(app, ADMIN, t);

    expect(answer.status).toBe(200);
    expect(TeamDevicesBody.parse(answer.body).devices.map((d) => d.id)).toEqual([device_id]);
  });

  it("asks Clerk about the reader on every read, never for the Team's whole list (#1357)", async () => {
    const asked: string[] = [];
    const listsRead = { count: 0 };
    const { app, clock } = appWith({
      wrapClerk: (clerk) => ({
        ...clerk,
        memberIds: (organizationId) => {
          listsRead.count += 1;
          return clerk.memberIds(organizationId);
        },
        invitedRole: (organizationId, userId) => {
          asked.push(userId);
          return clerk.invitedRole(organizationId, userId);
        },
      }),
    });
    const t = await team();
    const { device_id } = await linked(suite, app, clock, t);
    asked.length = 0;
    listsRead.count = 0;

    for (let read = 0; read < 3; read += 1) {
      expect((await listed(app, t)).map((d) => d.id)).toEqual([device_id]);
      clock.at += 5_000;
    }

    expect(asked).toEqual([LEAD, LEAD, LEAD]);
    expect(listsRead.count).toBe(0);
  });

  it("lets a Lead through while Clerk can't be read, as the members list does (#1357)", async () => {
    const down = { on: false };
    const { app, clock } = appWith({
      wrapClerk: (clerk) => ({
        ...clerk,
        memberIds: (organizationId) =>
          down.on ? Promise.reject(new Error("Clerk is down")) : clerk.memberIds(organizationId),
        invitedRole: (organizationId, userId) =>
          down.on
            ? Promise.reject(new Error("Clerk is down"))
            : clerk.invitedRole(organizationId, userId),
      }),
    });
    const t = await team();
    const { device_id } = await linked(suite, app, clock, t);
    down.on = true;

    expect((await listed(app, t)).map((d) => d.id)).toEqual([device_id]);
  });
});

describe("a Device's kind", () => {
  it("an Admin changes a Device's kind", async () => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_id, device_token } = await linked(suite, app, clock, t);

    const changed = await setKind(app, ADMIN, t, device_id, { kind: "personal" });
    expect(changed.status).toBe(204);
    expect(changed.text).toBe("");

    const own = await device(app, "GET", "/device", { token: device_token });
    expect(own.status).toBe(200);
    expect(DeviceBody.parse(own.body).kind).toBe("personal");
    expect((await listed(app, t)).map((d) => d.kind)).toEqual(["personal"]);

    // The kind it already has is set too.
    expect((await setKind(app, ADMIN, t, device_id, { kind: "personal" })).status).toBe(204);
    expect((await setKind(app, ADMIN, t, device_id, { kind: "company" })).status).toBe(204);
    expect((await listed(app, t)).map((d) => d.kind)).toEqual(["company"]);
  });

  it.each([
    ["a Lead", LEAD],
    ["a Member", MEMBER],
  ])("a Lead or a Member can't change a Device's kind: %s gets 403", async (_name, as) => {
    const { app, clock } = appWith();
    const t = await team();
    const { device_id } = await linked(suite, app, clock, t);
    expect((await setKind(app, as, t, device_id, { kind: "personal" })).status).toBe(403);
    expect((await listed(app, t)).map((d) => d.kind)).toEqual(["company"]);
  });

  describe("a kind change refuses bad ids and bodies", () => {
    type Case = {
      id: (own: string, other: string) => string;
      body: unknown;
      status: 400 | 404;
    };
    const personal = { kind: "personal" };
    it.each<[string, Case]>([
      ["an id that isn't a UUID", { id: () => "not-a-uuid", body: personal, status: 404 }],
      ["an unknown UUID", { id: () => randomUUID(), body: personal, status: 404 }],
      ["another Team's Device", { id: (_own, other) => other, body: personal, status: 404 }],
      ["a body with no kind", { id: (own) => own, body: {}, status: 400 }],
      ["kind laptop", { id: (own) => own, body: { kind: "laptop" }, status: 400 }],
      [
        "an extra field",
        { id: (own) => own, body: { kind: "personal", userId: BOB }, status: 400 },
      ],
      ["a body that isn't JSON", { id: (own) => own, body: "{kind", status: 400 }],
    ])("%s", async (_name, { id, body, status }) => {
      const { app, clock } = appWith();
      const t = await team();
      const other = await team();
      const own = await linked(suite, app, clock, t);
      const theirs = await linked(suite, app, clock, other);
      const before = [await deviceRows(t), await deviceRows(other)];

      const answer = await setKind(app, ADMIN, t, id(own.device_id, theirs.device_id), body);

      expect(answer.status).toBe(status);
      if (status === 404) expect(answer.body).toEqual({ error: "No such Device" });
      else expect(answer.body).toEqual({ error: expect.any(String) });
      expect([await deviceRows(t), await deviceRows(other)]).toEqual(before);
    });
  });
});
