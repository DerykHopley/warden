// The clear log (People spec #561, story 9): one row each time an Admin clears a person's link to their pseudonym. It
// can't be edited, by the app or by the table's owner, as `role_history` can't (role-history.test.ts, threat D6):
// warden_app has no update, delete or truncate grant on it, and the append-only trigger refuses the owner,
// warden_migrate. Each Team reads only its own rows. It runs on a database of its own: the owner's truncate locks the
// table against every other file clearing links on the shared one.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";

const team = `org_clears_${randomUUID()}`;
const teamB = `org_clears_b_${randomUUID()}`;
let pools: Record<"warden_app" | "warden_migrate", pg.Pool>;
let withTeamAs: Record<"warden_app" | "warden_migrate", WithTeam>;
let end: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ pools, withTeamAs, end } = await ownDatabase(["warden_app", "warden_migrate"]));
  for (const id of [team, teamB]) {
    await withTeamAs.warden_app(id, (tx) => tx.insertInto("teams").values({ id }).execute());
  }
  await withTeamAs.warden_app(team, (tx) =>
    tx
      .insertInto("pseudonym_link_clears")
      .values({ team_id: team, user_id: "user_dev", cleared_by: "user_admin" })
      .execute(),
  );
}, 30_000);

afterAll(() => end?.(), 30_000);

const rows = (as: string = team) =>
  withTeamAs.warden_app(as, (tx) =>
    tx.selectFrom("pseudonym_link_clears").selectAll().orderBy("id").execute(),
  );

const attempts = {
  update: sql`update pseudonym_link_clears set cleared_by = 'user_other'`,
  delete: sql`delete from pseudonym_link_clears`,
  truncate: sql`truncate pseudonym_link_clears`,
};

describe("pseudonym_link_clears", () => {
  it("holds the person, the Admin and a time, and no pseudonym", async () => {
    const { rows: columns } = await pools.warden_app.query<{ column_name: string }>(`
      select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'pseudonym_link_clears'
       order by ordinal_position
    `);
    expect(columns.map((c) => c.column_name)).toEqual([
      "team_id",
      "id",
      "user_id",
      "cleared_by",
      "cleared_at",
    ]);
    expect(await rows()).toMatchObject([{ user_id: "user_dev", cleared_by: "user_admin" }]);
  });

  it.each([
    ["a blank user id", { user_id: " " }],
    ["a blank cleared_by", { cleared_by: "" }],
  ])("refuses a row with %s", async (_name, values) => {
    await expect(
      withTeamAs.warden_app(team, (tx) =>
        tx
          .insertInto("pseudonym_link_clears")
          .values({ team_id: team, user_id: "user_x", cleared_by: "user_admin", ...values })
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("pseudonym_link_clears is append-only", () => {
  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses warden_app's %s, which has no grant for it, and the row is unchanged",
    async (command) => {
      const before = await rows();
      expect(before).toHaveLength(1);

      await expect(
        withTeamAs.warden_app(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/permission denied for table pseudonym_link_clears/);

      expect(await rows()).toEqual(before);
    },
  );

  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses the owner's (warden_migrate's) %s with an error naming it append-only, and the row is unchanged",
    async (command) => {
      const before = await rows();

      await expect(
        withTeamAs.warden_migrate(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/pseudonym_link_clears is append-only/);

      expect(await rows()).toEqual(before);
    },
  );
});

describe("pseudonym_link_clears is Team-owned", () => {
  it("is under forced row-level security", async () => {
    const { rows: flags } = await pools.warden_app.query<{ enabled: boolean; forced: boolean }>(`
      select relrowsecurity as enabled, relforcerowsecurity as forced
        from pg_class where oid = 'pseudonym_link_clears'::regclass
    `);
    expect(flags).toEqual([{ enabled: true, forced: true }]);
  });

  it("shows Team B none of Team A's rows, and refuses a row Team B writes for Team A", async () => {
    expect(await rows(teamB)).toEqual([]);

    await expect(
      withTeamAs.warden_app(teamB, (tx) =>
        tx
          .insertInto("pseudonym_link_clears")
          .values({ team_id: team, user_id: "user_x", cleared_by: "user_b_admin" })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await rows()).toHaveLength(1);
  });
});
