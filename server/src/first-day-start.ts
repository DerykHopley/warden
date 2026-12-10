// Each check every Role's first day needs (#945, #1336): the Team's own, and two of the signed-in person's (#1533,
// below). The Team's: whether it has a Product, whether any module's Repo Scan has run (`isRepoScan`, the Overview's
// rule too, #1324: a Spot run doesn't count, nor a Device report's Scan, one with no queued row that covered Device
// Assets only), whether the Team has any Finding, whatever run brought it (a Team whose only Findings came from the
// Agent hook's Spot runs has Findings to see, #951), whether it has a GitHub installation, whether it has a Repo Asset,
// and whether a second person has ever joined it. Every page load reads it,
// so it's `exists` checks in one transaction, in place of the whole Overview, and it never asks Clerk: `invited` doesn't
// count a pending Invitation, or a person Clerk has who hasn't opened Warden yet (decided on #1336).
//
// `invited` counts each person with a `team_members` row or any `role_history` row in the Team, and is true from two
// different people on. The history is append-only and keeps a leaver's rows after the leave step deletes their
// membership, so `invited` stays true once a second person has joined, whether they're still in the Team or have left,
// and can't flip back at the leave step (#1343). The other checks follow the live fact.
//
// Two checks are the person's own (#1533), read from their first-day row, which only the members module writes:
// whether they've opened the Findings page since the Team had a Scan, and whether this Admin skipped inviting. No row,
// neither.
import type { FirstDayStartBody } from "@warden/contracts";
import { sql } from "kysely";
import { isRepoScan } from "./findings/index.ts";
import type { WithTeam } from "./with-team.ts";

/** The start for `userId`, the signed-in person, in `team`. */
export type FirstDayStartOf = (team: string, userId: string) => Promise<FirstDayStartBody>;

export function createFirstDayStart({ withTeam }: { withTeam: WithTeam }): FirstDayStartOf {
  return (team, userId) =>
    withTeam(team, async (tx) => {
      const { rows } = await sql<{
        product_added: boolean;
        scan_run: boolean;
        has_finding: boolean;
        github_connected: boolean;
        repos_chosen: boolean;
        invited: boolean;
        findings_seen: boolean;
        invite_skipped: boolean;
      }>`
        select
          exists (select 1 from products where team_id = ${team}) as product_added,
          exists (select 1 from scans s where s.team_id = ${team} and ${isRepoScan("s")}) as scan_run,
          exists (select 1 from findings where team_id = ${team}) as has_finding,
          exists (select 1 from github_installations where team_id = ${team}) as github_connected,
          exists (select 1 from repo_assets where team_id = ${team}) as repos_chosen,
          exists (
            select 1 from (
              select user_id from team_members where team_id = ${team}
              union
              select user_id from role_history where team_id = ${team}
            ) as people offset 1
          ) as invited,
          exists (
            select 1 from first_days
            where team_id = ${team} and user_id = ${userId} and findings_seen_at is not null
          ) as findings_seen,
          exists (
            select 1 from first_days
            where team_id = ${team} and user_id = ${userId} and invite_skipped_at is not null
          ) as invite_skipped
      `.execute(tx);
      const row = rows[0]!;
      return {
        productAdded: row.product_added,
        scanRun: row.scan_run,
        hasFinding: row.has_finding,
        githubConnected: row.github_connected,
        reposChosen: row.repos_chosen,
        invited: row.invited,
        findingsSeen: row.findings_seen,
        inviteSkipped: row.invite_skipped,
      };
    });
}
