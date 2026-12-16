-- A person's Total spending limit (#1710; docs/data.md, "Cloud SQL: Total spending"): what Warden's paid model calls
-- cost, charged to one person across every Team they're in, stops their calls at a deploy setting's limit
-- (WARDEN_TOTAL_SPENDING_LIMIT_USD, $0.50 by default), never reset. The owner's decision on #1710 (Q15): each spending
-- ledger row names the person it's charged to, and a person's total is kept outside Team row-level security, reached
-- only through the server's own checks.
--
-- Each ledger row gains the person it's charged to: a Judge run's session's person, or Ask Warden's asker. A row the
-- last release wrote has none and counts for nobody, so everyone starts at zero. A Team's own model makes no row.
alter table spending_ledger
  add column person_id text check (person_id !~ '^\s*$');

-- A person's total across every Team: what their ledger rows add up to, kept as each row is written, in the same
-- transaction. It belongs to no Team (a person's calls in one Team must count in the others), so it sits under no
-- row-level security (`NOT_TEAM_DATA` in server/src/unprotected-tables.ts names it, with why), as `feedback` does (0042).
-- Read and written only by the shared spending store (server/src/spending.ts), whose row lock makes a person's
-- reservations take turns across their Teams. It holds a Clerk user id and a sum: no Team, model, session or text.
create table person_spending (
  user_id text primary key check (user_id !~ '^\s*$'),
  -- US dollars, the sum of every ledger row charged to the person since 0043.
  spent_usd numeric not null default 0
);

-- 0001's default privileges give warden_app every write and warden_admin nothing (0006). The store adds to a row, and
-- never deletes one: the total is never reset. Stated here so the table's grants read from this file alone.
grant select, insert, update on person_spending to warden_app;
revoke delete, truncate on person_spending from warden_app;
revoke all on person_spending from warden_admin;

-- The person a Guard Local Device's events name (its person, from the Device token), whom the Judge charges: the HTTP
-- hook's sessions name none, and are charged by their pseudonym's link, or the hook token's issuer. A session the last
-- release stored has none.
alter table agent_sessions
  add column person text check (person !~ '^\s*$');

-- When a Judge run last left the session unjudged as its person reached their Total spending limit, so it reads "Not
-- judged: explore limit reached"; null for every other session.
alter table agent_sessions
  add column total_limit_at timestamptz;
