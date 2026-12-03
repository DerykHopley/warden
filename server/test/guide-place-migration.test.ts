// 0027_first_day_guide_place on data the last release (0026) stored (#945): every first-day row is kept field for
// field, with no guide place, so each Admin's guide starts at its first question. A database of its own, migrated to
// 0026, written as the app wrote it then, then migrated to the shipped migrations.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, seedTeam } from "./helpers.ts";

const team = `org_upgrade_${randomUUID()}`;
const HIDDEN_AT = new Date("2026-12-01T09:00:00Z");

let withTeam: WithTeam;
let end: (() => Promise<void>) | undefined;
let before: Record<string, unknown>[] = [];

const firstDayRows = (run: WithTeam) =>
  run(team, async (tx) => {
    const { rows } = await sql<Record<string, unknown>>`
      select * from first_days order by user_id`.execute(tx);
    return rows;
  });

beforeAll(async () => {
  const made = await ownDatabase(["warden_app"], {
    upTo: "0026_pseudonym_link_clears",
    before: async ({ warden_app: app }) => {
      await seedTeam(app, team, [
        [ADMIN, "admin"],
        ["user_ada", "member"],
      ]);
      await app(team, (tx) =>
        tx
          .insertInto("first_days")
          .values([
            { team_id: team, user_id: ADMIN, lands_on_me: true, dismissed_at: null },
            { team_id: team, user_id: "user_ada", lands_on_me: false, dismissed_at: HIDDEN_AT },
          ])
          .execute(),
      );
      before = await firstDayRows(app);
    },
  });
  end = made.end;
  withTeam = made.withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0027_first_day_guide_place on a database 0026 wrote", () => {
  it("keeps every first-day row as it was, with no guide place", async () => {
    expect(before).toHaveLength(2);
    expect(await firstDayRows(withTeam)).toEqual(
      before.map((row) => ({ ...row, guide_place: null })),
    );
  });

  it("stores a guide place on a row the last release wrote", async () => {
    const place = { at: { at: "invite" }, asked: [], started: [] };

    await withTeam(team, (tx) =>
      tx
        .updateTable("first_days")
        .set({ guide_place: JSON.stringify(place) })
        .where("user_id", "=", ADMIN)
        .execute(),
    );

    expect((await firstDayRows(withTeam))[1]).toMatchObject({ user_id: ADMIN, guide_place: place });
  });
});
