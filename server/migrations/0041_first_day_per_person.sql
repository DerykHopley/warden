-- Two facts of a person's own first day (#1533; docs/data.md, "Cloud SQL: first days"), so a step is done when the
-- person did it, not when the Team has something. Only the members module (server/src/members.ts) writes them, through
-- `withTeam`, like `dismissed_at`; a repeat keeps the first time. Row-level security is the table's (0025). A row the
-- last release wrote gets null for both, and a person with no row reads as neither.

-- When this person first opened the Findings page after the Team had a Scan: a Lead's and a Member's step 1.
alter table first_days add column findings_seen_at timestamptz;

-- When this Admin chose "It's just me for now" on the invite step: the step is done without inviting anyone.
alter table first_days add column invite_skipped_at timestamptz;
