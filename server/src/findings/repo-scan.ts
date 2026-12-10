// Which Scans are Repo Scans (#1324), written once for every read that asks whether one has run: What Warden checked
// (`lastScanCoverage`), the Overview's latest Scan (`readOverview`), the first day's start (`createFirstDayStart`), and
// the person's Findings seen, set only after one (`changeFirstDay`, #1533).
import { sql, type RawBuilder, type SqlBool } from "kysely";

/**
 * Whether the `scans` row named `alias` in the enclosing query is a Repo Scan: a Scan (`kind = 'scan'`, never a Spot
 * run) unless it is a Device report's Scan, one with no `scan_requests` row that covered Device Assets only. A Device's
 * report is a Scan of a laptop (#823), not of the Team's repos; a queued Scan, or one that covered a Repo as well as a
 * Device (the demo seed's), is a Repo Scan (#1316). Usable as a Kysely `where` and inside a `sql` template alike.
 */
/** The aliases the reads give the `scans` table; a literal type, so a mistyped alias fails `tsc`, not at run time. */
export type ScansAlias = "scans" | "s";

export function isRepoScan(alias: ScansAlias): RawBuilder<SqlBool> {
  const column = (name: string) => sql.ref(`${alias}.${name}`);
  const coverage = sql`select 1 from scan_coverage repo_scan_coverage
                        where repo_scan_coverage.team_id = ${column("team_id")}
                          and repo_scan_coverage.scan_id = ${column("id")}`;
  return sql<SqlBool>`(${column("kind")} = 'scan' and (
    exists (select 1 from scan_requests repo_scan_request
             where repo_scan_request.team_id = ${column("team_id")} and repo_scan_request.id = ${column("id")})
    or not exists (${coverage} and repo_scan_coverage.asset_kind = 'device')
    or exists (${coverage} and repo_scan_coverage.asset_kind <> 'device')
  ))`;
}
