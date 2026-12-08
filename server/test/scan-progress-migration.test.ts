// 0040_scan_progress on data the last release (0039, spec #562's last) stored (#1302): every Scan row, in each of its
// four states, keeps each field, and reads back with no Repos done and no current Repo, through `Scans.get` as
// `ScanBody` too. A database of its own, migrated to 0039, written as the app wrote it then, then migrated to the
// shipped migrations.
import { randomUUID } from "node:crypto";
import { ScanBody, type ScanState } from "@warden/contracts";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScans } from "../src/scans.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, minutesAgo, repoRef, seedTeam } from "./helpers.ts";

const team = `org_upgrade_${randomUUID()}`;
const STATES: ScanState[] = ["queued", "running", "done", "failed"];
const ids = Object.fromEntries(STATES.map((state) => [state, randomUUID()])) as Record<
  ScanState,
  string
>;

let withTeam: WithTeam;
let end: (() => Promise<void>) | undefined;
let before: Record<string, unknown>[] = [];

const scanRows = (run: WithTeam) =>
  run(team, async (tx) => {
    const { rows } = await sql<Record<string, unknown>>`
      select * from scan_requests order by id`.execute(tx);
    return rows;
  });

beforeAll(async () => {
  const made = await ownDatabase(["warden_app"], {
    upTo: "0039_laptop_profile_optional_langfuse",
    before: async ({ warden_app: app }) => {
      await seedTeam(app, team, [[ADMIN, "admin"]]);
      // Started a minute ago and ended now, so neither stale limit ends the running one on a read.
      await app(team, (tx) =>
        tx
          .insertInto("scan_requests")
          .values(
            STATES.map((state) => ({
              team_id: team,
              id: ids[state],
              module: "guard" as const,
              assets: JSON.stringify([
                { kind: "repo", ref: repoRef("web") },
                { kind: "repo", ref: repoRef("api") },
              ]),
              rules: ["guard/secret-in-repo"],
              state,
              requested_by: ADMIN,
              started_at: state === "queued" ? null : minutesAgo(1),
              ended_at: state === "done" || state === "failed" ? new Date() : null,
            })),
          )
          .execute(),
      );
      before = await scanRows(app);
    },
  });
  end = made.end;
  withTeam = made.withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0040_scan_progress on a database 0029 wrote", () => {
  it("keeps every Scan row as it was, in each state, with no Repos done and no current Repo", async () => {
    expect(before.map((row) => row.state).sort()).toEqual([...STATES].sort());

    expect(await scanRows(withTeam)).toEqual(
      before.map((row) => ({ ...row, progress_done: [], progress_current: null })),
    );
  });

  it.each(STATES)(
    "answers the %s Scan through Scans.get with progress { current: null, done: [] }",
    async (state) => {
      const scan = await createScans({ withTeam }).get(team, ids[state]);

      expect(ScanBody.parse(scan)).toMatchObject({
        id: ids[state],
        state,
        progress: { current: null, done: [] },
      });
    },
  );

  it.each([
    ["an object", "{}"],
    ["a string", '"web"'],
    ["a number", "3"],
  ])("refuses inserting a Scan whose Repos done are %s, as warden_app", async (_name, value) => {
    const insert = withTeam(team, (tx) =>
      sql`insert into scan_requests (team_id, id, module, assets, rules, requested_by, progress_done)
          values (${team}, ${randomUUID()}, 'guard', ${JSON.stringify([{ kind: "repo", ref: repoRef("web") }])}::jsonb,
                  array['guard/secret-in-repo'], ${ADMIN}, ${value}::jsonb)`.execute(tx),
    );

    // 23514: a check constraint refused it.
    await expect(insert).rejects.toMatchObject({ code: "23514" });
  });
});
