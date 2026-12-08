// The link log (Guard Local spec #562, story 7; #804): one row for each login's claim on a laptop user's pseudonym, and
// (from #848) each Admin's confirm. It can't be edited, by the app or by the table's owner, as the clear log can't
// (pseudonym-link-clears-append-only.test.ts, threat D6): warden_app has no update, delete or truncate grant on it, and
// the append-only trigger refuses the owner, warden_migrate, even when row-level security hides every row. Each Team
// reads only its own rows. It runs on a database of its own: the owner's truncate locks the table against every other
// file logging links on the shared one.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";

const team = `org_link_log_${randomUUID()}`;
const teamB = `org_link_log_b_${randomUUID()}`;
let pools: Record<"warden_app" | "warden_migrate", pg.Pool>;
let withTeamAs: Record<"warden_app" | "warden_migrate", WithTeam>;
let end: (() => Promise<void>) | undefined;

const ROW = {
  user_id: "user_dev",
  kind: "login_pending",
  held_by: "user_holder",
  actor_id: "user_dev",
} as const;

beforeAll(async () => {
  ({ pools, withTeamAs, end } = await ownDatabase(["warden_app", "warden_migrate"]));
  for (const id of [team, teamB]) {
    await withTeamAs.warden_app(id, (tx) => tx.insertInto("teams").values({ id }).execute());
  }
  await withTeamAs.warden_app(team, (tx) =>
    tx
      .insertInto("pseudonym_link_log")
      .values({ team_id: team, ...ROW })
      .execute(),
  );
}, 30_000);

afterAll(() => end?.(), 30_000);

const rows = (as: string = team) =>
  withTeamAs.warden_app(as, (tx) =>
    tx.selectFrom("pseudonym_link_log").selectAll().orderBy("id").execute(),
  );

const attempts = {
  update: sql`update pseudonym_link_log set held_by = null`,
  delete: sql`delete from pseudonym_link_log`,
  truncate: sql`truncate pseudonym_link_log`,
};

const commands = Object.keys(attempts) as (keyof typeof attempts)[];

describe("pseudonym_link_log", () => {
  it("holds the claimant, the kind, who held the name, the actor and a time, and no pseudonym", async () => {
    const { rows: columns } = await pools.warden_app.query<{ column_name: string }>(`
      select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'pseudonym_link_log'
       order by ordinal_position
    `);
    expect(columns.map((c) => c.column_name)).toEqual([
      "team_id",
      "id",
      "user_id",
      "kind",
      "held_by",
      "actor_id",
      "logged_at",
    ]);
    expect(await rows()).toMatchObject([ROW]);
  });

  it.each([
    ["a blank user id", { user_id: " " }],
    ["a blank actor", { actor_id: "" }],
    ["a blank held_by", { held_by: " " }],
    ["an unknown kind", { kind: "typed" }],
  ])("refuses a row with %s", async (_name, values) => {
    await expect(
      withTeamAs.warden_app(team, (tx) =>
        tx
          .insertInto("pseudonym_link_log")
          .values({ team_id: team, ...ROW, ...values } as never)
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("pseudonym_link_log is append-only", () => {
  it.each(commands)(
    "refuses warden_app's %s, which has no grant for it, and the row is unchanged",
    async (command) => {
      const before = await rows();
      expect(before).toHaveLength(1);

      await expect(
        withTeamAs.warden_app(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/permission denied for table pseudonym_link_log/);

      expect(await rows()).toEqual(before);
    },
  );

  it.each(commands)(
    "refuses the owner's (warden_migrate's) %s with an error naming it append-only, and the row is unchanged",
    async (command) => {
      const before = await rows();

      await expect(
        withTeamAs.warden_migrate(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/pseudonym_link_log is append-only/);

      expect(await rows()).toEqual(before);
    },
  );

  it.each(commands)(
    "refuses the owner's %s as Team B too, where row-level security hides every row",
    async (command) => {
      const before = await rows();

      await expect(
        withTeamAs.warden_migrate(teamB, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/pseudonym_link_log is append-only/);

      expect(await rows()).toEqual(before);
    },
  );
});

describe("pseudonym_link_log is Team-owned", () => {
  it("shows Team B none of Team A's rows, and refuses a row Team B writes for Team A", async () => {
    expect(await rows(teamB)).toEqual([]);

    await expect(
      withTeamAs.warden_app(teamB, (tx) =>
        tx
          .insertInto("pseudonym_link_log")
          .values({ team_id: team, ...ROW })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await rows()).toHaveLength(1);
  });
});
