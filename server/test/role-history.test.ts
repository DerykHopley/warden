// The two tables 0004_team_members makes (ADR 0008): each person's Role in a Team, and the append-only history of
// every Role change. The history can't be edited, by the app or by the tables' owner (threat D6): warden_app has no
// update, delete or truncate grant on it, and the append-only trigger refuses the owner, warden_migrate. It runs on a
// database of its own: the owner's truncate locks role_history against every other file changing Roles on the suite's
// shared database.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";

const team = `org_roles_${randomUUID()}`;
let withTeamAs: Record<"warden_app" | "warden_migrate", WithTeam>;
let end: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ withTeamAs, end } = await ownDatabase(["warden_app", "warden_migrate"]));
  await withTeamAs.warden_app(team, async (tx) => {
    await tx.insertInto("teams").values({ id: team }).execute();
    await tx
      .insertInto("team_members")
      .values({ team_id: team, user_id: "user_admin", role: "admin" })
      .execute();
    await tx
      .insertInto("role_history")
      .values({
        team_id: team,
        user_id: "user_admin",
        role_before: null,
        role_after: "admin",
        change: "created_team",
        actor_id: "user_admin",
      })
      .execute();
  });
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0004_team_members", () => {
  it.each([
    ["a Role outside the three", { user_id: "user_x", role: "owner" }],
    ["a blank user id", { user_id: "  ", role: "member" }],
  ])("refuses a team_members row with %s", async (_name, values) => {
    await expect(
      withTeamAs.warden_app(team, (tx) =>
        tx
          .insertInto("team_members")
          .values({ team_id: team, ...values } as never)
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it.each([
    ["a role_after outside the three", { role_after: "owner" }],
    ["a role_before outside the three", { role_before: "owner" }],
    ["a change outside the four", { change: "promoted" }],
    ["a blank user id", { user_id: " " }],
    ["a blank actor id", { actor_id: "" }],
    ["a left change with a role_after", { role_before: "member", change: "left" }],
    ["a joined change with no role_after", { role_after: null }],
    [
      "a changed change with no role_after",
      { role_before: "member", role_after: null, change: "changed" },
    ],
  ])("refuses a role_history row with %s", async (_name, values) => {
    await expect(
      withTeamAs.warden_app(team, (tx) =>
        tx
          .insertInto("role_history")
          .values({
            team_id: team,
            user_id: "user_x",
            role_before: null,
            role_after: "member",
            change: "joined",
            actor_id: "user_x",
            ...values,
          } as never)
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

const rows = () =>
  withTeamAs.warden_app(team, (tx) =>
    tx.selectFrom("role_history").selectAll().orderBy("id").execute(),
  );

const attempts = {
  update: sql`update role_history set role_after = 'member'`,
  delete: sql`delete from role_history`,
  truncate: sql`truncate role_history`,
};

describe("role_history is append-only", () => {
  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses warden_app's %s, which has no grant for it, and the row is unchanged",
    async (command) => {
      const before = await rows();
      expect(before).toHaveLength(1);

      await expect(
        withTeamAs.warden_app(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/permission denied for table role_history/);

      expect(await rows()).toEqual(before);
    },
  );

  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses the owner's (warden_migrate's) %s with an error naming it append-only, and the row is unchanged",
    async (command) => {
      const before = await rows();

      await expect(
        withTeamAs.warden_migrate(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/role_history is append-only/);

      expect(await rows()).toEqual(before);
    },
  );

  it("still takes a new row from warden_app", async () => {
    await withTeamAs.warden_app(team, (tx) =>
      tx
        .insertInto("role_history")
        .values({
          team_id: team,
          user_id: "user_member",
          role_before: null,
          role_after: "member",
          change: "joined",
          actor_id: "user_member",
        })
        .execute(),
    );

    expect((await rows()).map((row) => row.change)).toEqual(["created_team", "joined"]);
  });
});

describe("a left row (0023_role_history_left)", () => {
  const leftRows = () =>
    withTeamAs.warden_app(team, (tx) =>
      tx.selectFrom("role_history").selectAll().where("change", "=", "left").execute(),
    );

  beforeAll(async () => {
    await withTeamAs.warden_app(team, (tx) =>
      tx
        .insertInto("role_history")
        .values({
          team_id: team,
          user_id: "user_gone",
          role_before: "lead",
          role_after: null,
          change: "left",
          actor_id: "user_gone",
        })
        .execute(),
    );
  });

  const aimed = {
    update: sql`update role_history set role_before = 'member' where change = 'left'`,
    delete: sql`delete from role_history where change = 'left'`,
  };

  it.each([
    ["warden_app", "update", /permission denied for table role_history/],
    ["warden_app", "delete", /permission denied for table role_history/],
    ["warden_migrate", "update", /role_history is append-only/],
    ["warden_migrate", "delete", /role_history is append-only/],
  ] as const)(
    "is taken from warden_app, and %s's %s of it is refused",
    async (as, command, error) => {
      const before = await leftRows();
      expect(before).toMatchObject([
        { user_id: "user_gone", role_before: "lead", role_after: null },
      ]);

      await expect(withTeamAs[as](team, (tx) => aimed[command].execute(tx))).rejects.toThrow(error);

      expect(await leftRows()).toEqual(before);
    },
  );
});
