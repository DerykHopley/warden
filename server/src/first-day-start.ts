// What the header needs while an Admin's first day shows (#945): whether the Team has a Product, and whether any
// module's Scan has run (a Spot run or a Device's report doesn't count, as on the Overview, #823). Every page load
// reads it, so it's two `exists` in one transaction, in place of the whole Overview.
import type { FirstDayStartBody } from "@warden/contracts";
import { sql } from "kysely";
import type { WithTeam } from "./with-team.ts";

export type FirstDayStartOf = (team: string) => Promise<FirstDayStartBody>;

export function createFirstDayStart({ withTeam }: { withTeam: WithTeam }): FirstDayStartOf {
  return (team) =>
    withTeam(team, async (tx) => {
      const { rows } = await sql<{ product_added: boolean; scan_run: boolean }>`
        select
          exists (select 1 from products where team_id = ${team}) as product_added,
          exists (
            select 1 from scans s
             where s.team_id = ${team} and s.kind = 'scan'
               and not exists (select 1 from scan_coverage c
                                where c.team_id = s.team_id and c.scan_id = s.id
                                  and c.asset_kind = 'device')
          ) as scan_run
      `.execute(tx);
      const row = rows[0]!;
      return { productAdded: row.product_added, scanRun: row.scan_run };
    });
}
