// Deleting an account at the API (#1725): `DELETE /api/me`, anyone signed in, after typing DELETE_ACCOUNT_PHRASE.
// Refused while they're the only Admin of a Team, naming it. Otherwise Clerk's user goes first, then their Warden rows
// the way a leaver's go (their Role rows with a `left` history row, their Devices with their Findings Fixed, their
// links), their Total spending row, and their name on their Feedback; their Team history stays. Each case uses people
// and Teams of its own in the suite's shared database, with Clerk faked.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DELETE_ACCOUNT_PHRASE, OnlyAdminBody } from "@warden/contracts";
import type { ClerkDeletion } from "../src/deletion.ts";
import type { DeviceTables } from "../src/modules/guard/devices.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { createSpending } from "../src/spending.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ACCEPTING_SHA,
  ORG_A,
  ORG_B,
  device,
  devicesApp,
  issued,
  reportOf,
  type DeviceSuite,
} from "./device-fixtures.ts";
import { ADMIN, call, logEntries, newTeam, testApp, testKey } from "./helpers.ts";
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

/** A person of this case's own, so the person-keyed tables (Feedback, Total spending) hold nobody else's rows. */
const newPerson = () => `user_${randomUUID().replaceAll("-", "")}`;

/** Clerk, faked: `organizations` is every Organization the person is in; it keeps the users it was asked to delete. */
function fakeClerk(
  organizations: { id: string; name: string }[],
  { deleteFails = false, listFails = false } = {},
) {
  const deletedUsers: string[] = [];
  const clerk: ClerkDeletion = {
    organizationName: async () => {
      throw new Error("not asked in these cases");
    },
    deleteOrganization: async () => {
      throw new Error("not asked in these cases");
    },
    organizationsOf: async () => {
      if (listFails) throw new Error("Clerk is down");
      return organizations;
    },
    deleteUser: async (userId) => {
      if (deleteFails) throw new Error("Clerk answered 500");
      deletedUsers.push(userId);
    },
  };
  return { clerk, deletedUsers };
}

/** The Team's people, by user id and Role. */
const peopleOf = (team: string) =>
  withTeam(team, (tx) =>
    tx.selectFrom("team_members").select(["user_id", "role"]).orderBy("user_id").execute(),
  );

const deleteAccount = (
  app: Parameters<typeof call>[0],
  as: string,
  confirm: unknown = DELETE_ACCOUNT_PHRASE,
) => call(app, suite.key, "DELETE", "/api/me", { as, body: { confirm } });

describe("DELETE /api/me refusals (#1725)", () => {
  it("refuses a Team's only Admin with 409, naming the Team, and deletes nothing", async () => {
    const person = newPerson();
    const solo = await newTeam(withTeam, [
      [person, "admin"],
      ["user_solo_member", "member"],
    ]);
    const shared = await newTeam(withTeam, [
      [person, "admin"],
      [ADMIN, "admin"],
    ]);
    const { clerk, deletedUsers } = fakeClerk([
      { id: solo, name: "Solo Robotics" },
      { id: shared, name: "Shared Robotics" },
    ]);
    const { app } = testApp({ publicPem: suite.publicPem, withTeam, deletion: { clerk, pool } });

    const res = await deleteAccount(app, person);

    expect(res.status).toBe(409);
    expect(OnlyAdminBody.parse(res.body)).toEqual({
      error:
        "You're the only Admin of Solo Robotics. Make someone else Admin there, or delete the Team, before you delete your account.",
      code: "only_admin",
      teams: ["Solo Robotics"],
    });
    expect(deletedUsers).toEqual([]);
    expect(await peopleOf(solo)).toEqual([
      { user_id: person, role: "admin" },
      { user_id: "user_solo_member", role: "member" },
    ]);
    expect(await peopleOf(shared)).toHaveLength(2);
  });

  it.each([
    ["another phrase", "delete account"],
    ["the phrase in capitals", DELETE_ACCOUNT_PHRASE.toUpperCase()],
    ["nothing", ""],
    ["no text", 7],
  ])("refuses %s typed with 400, and deletes nothing", async (_case, confirm) => {
    const person = newPerson();
    const team = await newTeam(withTeam, [
      [ADMIN, "admin"],
      [person, "member"],
    ]);
    const { clerk, deletedUsers } = fakeClerk([{ id: team, name: "Acme" }]);
    const { app } = testApp({ publicPem: suite.publicPem, withTeam, deletion: { clerk, pool } });

    const res = await deleteAccount(app, person, confirm);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: `Type “${DELETE_ACCOUNT_PHRASE}” to delete your account`,
    });
    expect(deletedUsers).toEqual([]);
    expect(await peopleOf(team)).toHaveLength(2);
  });

  it.each([
    ["can't list their Teams", { listFails: true }],
    ["won't delete the user", { deleteFails: true }],
  ])("answers 503 when Clerk %s, and deletes nothing", async (_case, fails) => {
    const person = newPerson();
    const team = await newTeam(withTeam, [
      [ADMIN, "admin"],
      [person, "member"],
    ]);
    const { clerk, deletedUsers } = fakeClerk([{ id: team, name: "Acme" }], fails);
    const { app } = testApp({ publicPem: suite.publicPem, withTeam, deletion: { clerk, pool } });

    const res = await deleteAccount(app, person);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: "Clerk didn't answer; your account wasn't deleted, try again",
    });
    expect(deletedUsers).toEqual([]);
    expect(await peopleOf(team)).toHaveLength(2);
  });
});

describe("DELETE /api/me (#1725)", () => {
  it("deletes the Clerk user, then their Role rows, Devices, links, Total spending and Feedback name, keeping their history", async () => {
    const person = newPerson();
    // Two Teams: one where they have a Device on a Laptop profile, Findings and a link, and one where they're a Lead.
    const team = await newTeam(withTeam, [
      [ADMIN, "admin"],
      [person, "member"],
    ]);
    const other = await newTeam(withTeam, [
      [ADMIN, "admin"],
      [person, "lead"],
    ]);
    const { clerk, deletedUsers } = fakeClerk([
      { id: team, name: "Acme" },
      { id: other, name: "Other" },
    ]);
    const { app, clock, inClerk, findings, lines } = devicesApp(suite, {
      acceptedHashes: ACCEPTING_SHA,
      deletion: { clerk, pool },
    });
    inClerk.add(person);

    const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
    const created = await profiles.create(
      team,
      laptopProfileInput({ allowedOrgs: [ORG_A] }),
      ADMIN,
    );
    if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
    expect(await profiles.give(team, person, created.profile.id, ADMIN)).toBe("given");
    // Their Device, linked to their laptop user name's pseudonym, and a report signed in outside the profile: a Finding.
    const { device_id, device_token } = await issued(
      suite,
      app,
      clock,
      person,
      team,
      "company",
      "leaver",
    );
    clock.at += 60_000;
    const reported = await device(app, "POST", "/device/reports", {
      token: device_token,
      body: reportOf(ORG_B),
    });
    expect(reported.status).toBe(204);
    const onDevice = async () =>
      (await findings.list(team)).filter(
        (f) => f.asset.kind === "device" && f.asset.ref === device_id,
      );
    expect((await onDevice()).map((f) => f.status)).toEqual(["open"]);

    // A paid call charged to them in the other Team (its ledger row and their Total spending), and two Feedback pieces.
    await createSpending({ withTeam }).record(other, {
      path: "chat",
      model: "some/model",
      person,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
      costBasis: "stated",
    });
    const feedbackIds = [randomUUID(), randomUUID()];
    for (const [id, contactOk] of [
      [feedbackIds[0], true],
      [feedbackIds[1], false],
    ] as const) {
      await pool.query(
        "insert into feedback (id, user_id, text, page, contact_ok) values ($1, $2, $3, '/findings', $4)",
        [id, person, `Feedback ${id}`, contactOk],
      );
    }
    const feedbackBefore = await pool.query(
      "select id, text, page, sent_at from feedback where id = any($1) order by id",
      [feedbackIds],
    );

    const res = await deleteAccount(app, person);

    expect(res.status).toBe(204);
    expect(deletedUsers).toEqual([person]);
    // Their Role rows are gone, each with a `left` history row by their own hand.
    for (const t of [team, other]) {
      expect((await peopleOf(t)).map((row) => row.user_id)).toEqual([ADMIN]);
      const left = await withTeam(t, (tx) =>
        tx
          .selectFrom("role_history")
          .select(["user_id", "change", "actor_id"])
          .where("user_id", "=", person)
          .where("change", "=", "left")
          .execute(),
      );
      expect(left).toEqual([{ user_id: person, change: "left", actor_id: person }]);
    }
    // Their Device and link are gone, and the Device's Finding is Fixed, naming why; its history stays.
    const theirs = await withTeam(team, async (tx) => ({
      devices: await tx
        .$extendTables<DeviceTables>()
        .selectFrom("devices")
        .select("id")
        .where("user_id", "=", person)
        .execute(),
      links: await tx
        .selectFrom("pseudonym_links")
        .select("user_id")
        .where("user_id", "=", person)
        .execute(),
    }));
    expect(theirs).toEqual({ devices: [], links: [] });
    const [finding] = await onDevice();
    expect(finding?.status).toBe("fixed");
    const history = await withTeam(team, (tx) =>
      tx
        .selectFrom("finding_history")
        .select(["status_after", "actor_id", "reason"])
        .where("finding_id", "=", finding!.id)
        .orderBy("at")
        .orderBy("id")
        .execute(),
    );
    expect(history.at(-1)).toEqual({
      status_after: "fixed",
      actor_id: person,
      reason: `Device ${device_id}: its person left the Team, so no later report can fix it`,
    });
    // Their ledger row stays, still naming them; their Total spending row is gone.
    const ledger = await withTeam(other, (tx) =>
      tx
        .selectFrom("spending_ledger")
        .select("person_id")
        .where("person_id", "=", person)
        .execute(),
    );
    expect(ledger).toEqual([{ person_id: person }]);
    const total = await pool.query("select user_id from person_spending where user_id = $1", [
      person,
    ]);
    expect(total.rows).toEqual([]);
    // Their Feedback keeps its words, page and time, with no user id and no "contact me" tick.
    const feedbackAfter = await pool.query(
      "select id, text, page, sent_at, user_id, contact_ok from feedback where id = any($1) order by id",
      [feedbackIds],
    );
    expect(feedbackAfter.rows).toEqual(
      feedbackBefore.rows.map((row: Record<string, unknown>) => ({
        ...row,
        user_id: null,
        contact_ok: false,
      })),
    );
    expect(logEntries(lines.join(""))).toContainEqual(
      expect.objectContaining({ message: "account deleted", userId: person, teams: 2 }),
    );
  });
});
