// Deleting a Team at the API (#1725): `DELETE /api/team`, an Admin's only, with the Team's name typed exactly as Clerk
// holds it. Warden's data goes first, through delete_team, then Clerk's Organization; when Clerk won't delete it, the
// Admin still reads that the Team is deleted, that sign-in clean-up didn't finish, and it's logged for an Operator.
// Each case uses a Team of its own in the suite's shared database, with Clerk faked.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DeletedTeamBody, TEAM_DELETED, TEAM_DELETED_CLEAN_UP_UNFINISHED } from "@warden/contracts";
import type { ClerkDeletion } from "../src/deletion.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { call, logEntries, seedTeam, testApp, testKey } from "./helpers.ts";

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

const ADMIN = "user_team_admin";
const LEAD = "user_team_lead";
const MEMBER = "user_team_member";
const NAME = "Acme Robotics";

/** A Team of its own, with an Admin, a Lead and a Member in it. */
async function aTeam() {
  const team = `org_${randomUUID()}`;
  await seedTeam(withTeam, team, [
    [ADMIN, "admin"],
    [LEAD, "lead"],
    [MEMBER, "member"],
  ]);
  return team;
}

/** Clerk, faked: it names each Organization NAME, and keeps the ids it was asked to delete. `deleteFails` refuses. */
function fakeClerk({ deleteFails = false, nameFails = false } = {}) {
  const deleted: string[] = [];
  const clerk: ClerkDeletion = {
    organizationName: async () => {
      if (nameFails) throw new Error("Clerk is down");
      return NAME;
    },
    deleteOrganization: async (id) => {
      if (deleteFails) throw new Error("Clerk answered 500");
      deleted.push(id);
    },
    organizationsOf: async () => [],
    deleteUser: async () => {},
  };
  return { clerk, deleted };
}

/** Whether Warden still holds the Team's row, and its people. */
const stillThere = (team: string) =>
  withTeam(team, async (tx) => ({
    team: (await tx.selectFrom("teams").select("id").execute()).length,
    people: (await tx.selectFrom("team_members").select("user_id").execute()).length,
  }));

function deletionApp(clerk: ClerkDeletion) {
  return testApp({ publicPem, withTeam, deletion: { clerk, pool } });
}

describe("DELETE /api/team (#1725)", () => {
  it.each([LEAD, MEMBER])("refuses %s with 403, and deletes nothing", async (person) => {
    const team = await aTeam();
    const { clerk, deleted } = fakeClerk();
    const { app } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", {
      as: person,
      teamId: team,
      body: { name: NAME },
    });

    expect(res.status).toBe(403);
    expect(await stillThere(team)).toEqual({ team: 1, people: 3 });
    expect(deleted).toEqual([]);
  });

  it.each([
    ["another name", "Acme"],
    ["the name in another case", "acme robotics"],
    ["the name with a space after it", `${NAME} `],
    ["no name", ""],
  ])("refuses an Admin who typed %s with 400, and deletes nothing", async (_case, typed) => {
    const team = await aTeam();
    const { clerk, deleted } = fakeClerk();
    const { app } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", {
      as: ADMIN,
      teamId: team,
      body: { name: typed },
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "That isn't the Team's name; type it exactly as it's written to delete the Team",
    });
    expect(await stillThere(team)).toEqual({ team: 1, people: 3 });
    expect(deleted).toEqual([]);
  });

  it("refuses a body with no name with 400", async () => {
    const team = await aTeam();
    const { clerk } = fakeClerk();
    const { app } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", { as: ADMIN, teamId: team, body: {} });

    expect(res.status).toBe(400);
    expect(await stillThere(team)).toEqual({ team: 1, people: 3 });
  });

  it("deletes the Team's data, then its Clerk Organization, for an Admin who typed its exact name", async () => {
    const team = await aTeam();
    const { clerk, deleted } = fakeClerk();
    const { app, lines } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", {
      as: ADMIN,
      teamId: team,
      body: { name: NAME },
    });

    expect(res.status).toBe(200);
    expect(DeletedTeamBody.parse(res.body)).toEqual({
      cleanUpFinished: true,
      message: TEAM_DELETED,
    });
    expect(await stillThere(team)).toEqual({ team: 0, people: 0 });
    expect(deleted).toEqual([team]);
    expect(logEntries(lines.join(""))).toContainEqual(
      expect.objectContaining({ message: "Team deleted", team, userId: ADMIN }),
    );
  });

  it("answers that sign-in clean-up didn't finish when Clerk won't delete the Organization, and logs it", async () => {
    const team = await aTeam();
    const { clerk } = fakeClerk({ deleteFails: true });
    const { app, lines } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", {
      as: ADMIN,
      teamId: team,
      body: { name: NAME },
    });

    expect(res.status).toBe(200);
    expect(DeletedTeamBody.parse(res.body)).toEqual({
      cleanUpFinished: false,
      message: TEAM_DELETED_CLEAN_UP_UNFINISHED,
    });
    expect(TEAM_DELETED_CLEAN_UP_UNFINISHED).toBe("Team deleted; sign-in clean-up didn't finish");
    expect(await stillThere(team)).toEqual({ team: 0, people: 0 });
    expect(logEntries(lines.join(""))).toContainEqual(
      expect.objectContaining({
        severity: "ERROR",
        message:
          "the Team was deleted, but Clerk didn't delete its Organization; delete it in Clerk",
        team,
        organizationId: team,
        error: expect.objectContaining({ message: "Clerk answered 500" }),
      }),
    );
  });

  it("answers 503 when Clerk can't say the Team's name, and deletes nothing", async () => {
    const team = await aTeam();
    const { clerk, deleted } = fakeClerk({ nameFails: true });
    const { app } = deletionApp(clerk);

    const res = await call(app, key, "DELETE", "/api/team", {
      as: ADMIN,
      teamId: team,
      body: { name: NAME },
    });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Clerk didn't answer; nothing was deleted, try again" });
    expect(await stillThere(team)).toEqual({ team: 1, people: 3 });
    expect(deleted).toEqual([]);
  });
});
