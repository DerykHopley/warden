// 0041_first_day_per_person on data the last release (0040) stored (#1533): every first-day row is kept field for
// field, with no time the person saw the Findings and no skipped invite, so the start read answers neither for them. A
// database of its own, migrated to 0040, written as the app wrote it then, then migrated to the shipped migrations.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFirstDayStart } from "../src/first-day-start.ts";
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
    upTo: "0040_scan_progress",
    before: async ({ warden_app: app }) => {
      await seedTeam(app, team, [
        [ADMIN, "admin"],
        ["user_ada", "member"],
      ]);
      // As the last release wrote them: a first visit still landing on Me, and a hidden first day.
      await app(team, (tx) =>
        sql`
          insert into first_days (team_id, user_id, lands_on_me, dismissed_at)
          values (${team}, ${ADMIN}, true, null), (${team}, 'user_ada', false, ${HIDDEN_AT})
        `.execute(tx),
      );
      before = await firstDayRows(app);
    },
  });
  end = made.end;
  withTeam = made.withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0041_first_day_per_person on a database 0040 wrote", () => {
  it("keeps every first-day row as it was, with no Findings seen and no invite skipped", async () => {
    expect(before).toHaveLength(2);
    expect(await firstDayRows(withTeam)).toEqual(
      before.map((row) => ({ ...row, findings_seen_at: null, invite_skipped_at: null })),
    );
  });

  it.each([ADMIN, "user_ada"])(
    "reads %s's row the last release wrote as findingsSeen false and inviteSkipped false",
    async (userId) => {
      const start = await createFirstDayStart({ withTeam })(team, userId);

      expect(start).toMatchObject({ findingsSeen: false, inviteSkipped: false });
    },
  );
});
