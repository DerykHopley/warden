// The numbers behind the Overview's trend (story 10), read from the Findings and their history inside one `withTeam`
// transaction. No table of its own: a Finding's Status at any time is its latest history row written by then.
import type { OverviewBody } from "@warden/contracts";
import { sql, type Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { CLOSE_REASON_END } from "./device-change.ts";
import { isoDateTime } from "./rows.ts";

/** How many days the Overview's trend looks back over. */
export const OVERVIEW_PERIOD_DAYS = 30;

/** What the Findings module answers for the Overview: everything in `OverviewBody` that comes from the Findings. */
export type FindingsOverview = Pick<
  OverviewBody,
  | "last_scan_at"
  | "last_scan_at_by_module"
  | "has_findings"
  | "open_at_start"
  | "open_now"
  | "fix_rate"
>;

const dateTime = (date: Date | null) => (date === null ? null : isoDateTime(date));

/**
 * The Team's latest Scan (Spot runs and Devices' reports don't count), and each module's, whether it has any Finding at all, its Open Findings at the start of
 * the last `days` days and now, and the Fix rate over them: `of` is each Finding Open at the start, or opened or
 * reopened since, once; `fixed` is those of them that moved into Fixed since and are Fixed now, with no Unconfirmed
 * fix. A Finding merged into another counts in neither, nor does one a Device close left Fixed (#886: its Device
 * replaced, or its person's Laptop profile taken away), since nothing fixed it. The start is the database's clock less
 * `days`, the clock history rows are written by.
 */
export async function readOverview(
  tx: Transaction<Database>,
  team: string,
  days: number,
): Promise<FindingsOverview> {
  const { rows } = await sql<{
    has_findings: boolean;
    open_at_start: string;
    open_now: string;
    of: string;
    fixed: string;
    last_scan_at: Date | null;
    last_guard_scan_at: Date | null;
    last_patch_scan_at: Date | null;
    last_vouch_scan_at: Date | null;
  }>`
    with period as (
      select clock_timestamp() - make_interval(days => ${days}::int) as since
    ),
    -- A Device's report is a Scan of a laptop (#823), not of the Team's repos, so it is no module's last Scan here.
    repo_scans as (
      select s.started_at, s.module from scans s
       where s.team_id = ${team} and s.kind = 'scan'
         and not exists (select 1 from scan_coverage c
                          where c.team_id = s.team_id and c.scan_id = s.id
                            and c.asset_kind = 'device')
    ),
    at_start as (
      select distinct on (h.finding_id) h.finding_id, h.status_after
        from finding_history h, period
       where h.team_id = ${team} and h.at <= period.since
       order by h.finding_id, h.at desc, h.id desc
    ),
    open_at_start as (
      select finding_id from at_start where status_after = 'open'
    ),
    opened_during as (
      select h.finding_id from finding_history h, period
       where h.team_id = ${team} and h.at > period.since
         and h.status_after = 'open' and h.status_before is distinct from 'open'
    ),
    closed as (
      select f.id as finding_id from findings f
       where f.team_id = ${team} and f.status = 'fixed'
         and (select h.reason from finding_history h
               where h.team_id = ${team} and h.finding_id = f.id
                 and h.status_after = 'fixed' and h.status_before is distinct from 'fixed'
               order by h.at desc, h.id desc
               limit 1) like ${`%${CLOSE_REASON_END}`}
    ),
    counted as (
      select c.finding_id
        from (select finding_id from open_at_start
               union
              select finding_id from opened_during) c
        join findings f on f.team_id = ${team} and f.id = c.finding_id
       where f.moved_to is null
         and not exists (select 1 from closed d where d.finding_id = c.finding_id)
    ),
    fixed_during as (
      select distinct h.finding_id from finding_history h, period
       where h.team_id = ${team} and h.at > period.since
         and h.status_after = 'fixed' and h.status_before is distinct from 'fixed'
    )
    select
      exists (select 1 from findings where team_id = ${team}) as has_findings,
      (select count(*) from open_at_start) as open_at_start,
      (select count(*) from findings where team_id = ${team} and status = 'open') as open_now,
      (select count(*) from counted) as of,
      (select count(*)
         from counted c
         join fixed_during d on d.finding_id = c.finding_id
         join findings f on f.team_id = ${team} and f.id = c.finding_id
        where f.status = 'fixed' and f.unconfirmed_fix is null) as fixed,
      (select max(started_at) from repo_scans) as last_scan_at,
      (select max(started_at) from repo_scans where module = 'guard') as last_guard_scan_at,
      (select max(started_at) from repo_scans where module = 'patch') as last_patch_scan_at,
      (select max(started_at) from repo_scans where module = 'vouch') as last_vouch_scan_at
  `.execute(tx);
  const row = rows[0]!;
  return {
    last_scan_at: dateTime(row.last_scan_at),
    last_scan_at_by_module: {
      guard: dateTime(row.last_guard_scan_at),
      patch: dateTime(row.last_patch_scan_at),
      vouch: dateTime(row.last_vouch_scan_at),
    },
    has_findings: row.has_findings,
    open_at_start: Number(row.open_at_start),
    open_now: Number(row.open_now),
    fix_rate: { fixed: Number(row.fixed), of: Number(row.of) },
  };
}
