// What the header needs while an Admin's first day shows (#945): whether the Team has a Product, whether any module's
// Repo Scan has run (`isRepoScan`, the Overview's rule too, #1324: a Spot run doesn't count, nor a Device report's
// Scan, one with no queued row that covered Device Assets only), and whether the Team has any Finding, whatever run
// brought it: a Team whose only Findings came from the Agent hook's Spot runs has Findings to see (#951). Every page
// load reads it, so it's three `exists` in one transaction, in place of the whole Overview.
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
      }>`
        select
          exists (select 1 from products where team_id = ${team}) as product_added,
          exists (select 1 from scans s where s.team_id = ${team} and ${isRepoScan("s")}) as scan_run,
          exists (select 1 from findings where team_id = ${team}) as has_finding
      `.execute(tx);
      const row = rows[0]!;
      return {
        productAdded: row.product_added,
        scanRun: row.scan_run,
        hasFinding: row.has_finding,
      };
    });
}
