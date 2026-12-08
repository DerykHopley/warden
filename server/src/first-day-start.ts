// Each check every Role's first day needs (#945, #1336): whether the Team has a Product, whether any module's Repo Scan
// has run (`isRepoScan`, the Overview's rule too, #1324: a Spot run doesn't count, nor a Device report's Scan, one with
// no queued row that covered Device Assets only), whether the Team has any Finding, whatever run brought it (a Team
// whose only Findings came from the Agent hook's Spot runs has Findings to see, #951), whether it has a GitHub
// installation, whether it has a Repo Asset, and whether a second person is in it. Every page load reads it, so it's
// `exists` checks in one transaction, in place of the whole Overview, and it never asks Clerk: `invited` doesn't count
// a pending Invitation, or a person Clerk has who hasn't opened Warden yet (decided on #1336).
import type { FirstDayStartBody } from "@warden/contracts";
import { sql } from "kysely";
import { isRepoScan } from "./findings/index.ts";
import type { WithTeam } from "./with-team.ts";

export type FirstDayStartOf = (team: string) => Promise<FirstDayStartBody>;

export function createFirstDayStart({ withTeam }: { withTeam: WithTeam }): FirstDayStartOf {
  return (team) =>
    withTeam(team, async (tx) => {
      const { rows } = await sql<{
        product_added: boolean;
        scan_run: boolean;
        has_finding: boolean;
        github_connected: boolean;
        repos_chosen: boolean;
        invited: boolean;
      }>`
        select
          exists (select 1 from products where team_id = ${team}) as product_added,
          exists (select 1 from scans s where s.team_id = ${team} and ${isRepoScan("s")}) as scan_run,
          exists (select 1 from findings where team_id = ${team}) as has_finding,
          exists (select 1 from github_installations where team_id = ${team}) as github_connected,
          exists (select 1 from repo_assets where team_id = ${team}) as repos_chosen,
          exists (select 1 from team_members where team_id = ${team} offset 1) as invited
      `.execute(tx);
      const row = rows[0]!;
      return {
        productAdded: row.product_added,
        scanRun: row.scan_run,
        hasFinding: row.has_finding,
        githubConnected: row.github_connected,
        reposChosen: row.repos_chosen,
        invited: row.invited,
      };
    });
}
