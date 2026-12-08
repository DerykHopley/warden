// 0012_repo_assets_per_installation on data 0011_repo_assets stored (#158): every Repo Asset row is kept field for
// field, under the key (team_id, installation_id, ref). A database of its own, migrated to 0011, written as the app
// wrote it then, then migrated to the shipped migrations.
import { randomUUID } from "node:crypto";
import type { Selectable } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/schema.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, repoRef, seedTeam } from "./helpers.ts";

const teamA = `org_upgrade_a_${randomUUID()}`;
const teamB = `org_upgrade_b_${randomUUID()}`;
const AT = new Date("2026-11-24T09:00:00Z");
const LATER = new Date("2026-11-24T10:00:00Z");

type Row = Selectable<Database["repo_assets"]>;

let withTeam: WithTeam;
let end: (() => Promise<void>) | undefined;
/** Each Team's Repo Asset rows as 0011 stored them, read before 0012 ran. */
const before: Record<string, Row[]> = {};

const repoAssetRows = (run: WithTeam, team: string) =>
  run(team, (tx) =>
    tx.selectFrom("repo_assets").selectAll().orderBy("installation_id").orderBy("ref").execute(),
  );

beforeAll(async () => {
  const { withTeamAs, ...made } = await ownDatabase(["warden_app"], {
    upTo: "0011_repo_assets",
    before: async (withTeamAs) => {
      const app = withTeamAs.warden_app;
      const written = {
        [teamA]: [
          {
            installation: 101,
            repos: [
              ["api", 1, AT],
              ["web", 2, LATER],
            ],
          },
          { installation: 102, repos: [["ops", 3, AT]] },
        ],
        // Team B holds a ref Team A holds: Teams never share a row.
        [teamB]: [{ installation: 201, repos: [["api", 9, LATER]] }],
      } as const;
      for (const [team, installations] of Object.entries(written)) {
        await seedTeam(app, team, [[ADMIN, "admin"]]);
        await app(team, async (tx) => {
          for (const { installation, repos } of installations) {
            await tx
              .insertInto("github_installations")
              .values({ team_id: team, installation_id: installation, linked_by: ADMIN })
              .execute();
            await tx
              .insertInto("repo_assets")
              .values(
                repos.map(([name, githubId, listedAt]) => ({
                  team_id: team,
                  ref: repoRef(name),
                  github_id: githubId,
                  installation_id: installation,
                  listed_at: listedAt,
                })),
              )
              .execute();
          }
        });
        before[team] = await repoAssetRows(app, team);
      }
    },
  });
  end = made.end;
  withTeam = withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0012_repo_assets_per_installation on a database 0011 wrote", () => {
  it("keeps every Repo Asset row as it was, field for field", async () => {
    expect(before[teamA]).toHaveLength(3);
    expect(await repoAssetRows(withTeam, teamA)).toEqual(before[teamA]);
    expect(await repoAssetRows(withTeam, teamB)).toEqual(before[teamB]);
  });
});
