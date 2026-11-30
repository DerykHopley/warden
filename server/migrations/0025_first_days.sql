-- Each person's first day in a Team (People spec #561, stories 6 and 7; docs/data.md, "Cloud SQL: first days"):
-- whether they still land on the Me page, and when they hid its first-day section. Team-owned the way `team_members`
-- is: `team_id` in every key, row-level security enabled and forced, one `for all` policy on the Team `withTeam` sets
-- (ADR 0006). Only the members module (server/src/members.ts) writes it, through `withTeam`. A person with no row (all
-- who joined before this migration) is on no first visit and hasn't hidden the section; no rows are added here.
create table first_days (
  team_id text not null,
  -- The person's Clerk user id.
  user_id text not null check (user_id !~ '^\s*$'),
  -- True from the visit that wrote their `team_members` row until the Me page first loads.
  lands_on_me boolean not null,
  -- When they hid the first-day section; null while it shows.
  dismissed_at timestamptz,
  primary key (team_id, user_id),
  -- The leave step's delete of a person's row takes their first day in the same transaction, so someone who rejoins
  -- starts a new one; a write racing it fails here instead of leaving a first day with no person.
  constraint first_days_member foreign key (team_id, user_id)
    references team_members (team_id, user_id) on delete cascade
);

alter table first_days enable row level security;
alter table first_days force row level security;

create policy first_days_own_team on first_days for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));
