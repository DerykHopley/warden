-- A Scan's progress (spec #1275, stories 8 and 9; #1302; docs/data.md, "Cloud SQL: queued Scans"): how far the Scan
-- Job has got, Repo by Repo, so a read can say "Checking acme/planner · 2 of 3 Repos". Only the Scans module
-- (server/src/scans.ts) writes it, through `withTeam`, on a running Scan; `move` resets it when the Scan starts running
-- and clears the current Repo when it ends. It holds Repo refs, outcomes and counts only: no path, file name, line,
-- snippet or other code. Row-level security is the table's own (0010), and it is kept and deleted with the row.
--
-- It must run after spec #562's 0030 to 0039: Kysely refuses a migration older than the newest one run, so until #562
-- lands in main this runs only on throwaway databases (CI, test databases on spare ports).

-- Each Repo the Job is done with, in the order it finished them: `{ asset, outcome, found }`, its outcome `read`,
-- `partial`, `skipped` or `dropped`, and `found` the problems the Scan saw on it.
alter table scan_requests
  add column progress_done jsonb not null default '[]'
    check (jsonb_typeof(progress_done) = 'array');

-- The Repo's Asset the Job is reading now, or null.
alter table scan_requests
  add column progress_current jsonb
    check (progress_current is null or jsonb_typeof(progress_current) = 'object');
