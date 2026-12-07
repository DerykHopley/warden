-- Standing acceptances (Guard Local spec #562, story 3; docs/data.md, "Standing acceptances"). An Admin accepts one
-- Device Rule on one kind of Device in a Laptop profile, with a reason and a review date: until then, each Finding
-- under that Rule on a Device of that kind, whose person holds the profile, is Accepted, with that Admin as its Actor.
-- Team-owned the way `laptop_profiles` is: `team_id` in every key, row-level security enabled and forced, one `for all`
-- policy on the Team `withTeam` sets (ADR 0006). Append-only the way `pseudonym_link_clears` is: setting one again
-- adds a row, and the newest row for a profile, Rule and kind is the one in force, so the table is its own record of
-- who set each. Only the Guard module's Standing acceptances (server/src/modules/guard/standing-acceptances.ts) write
-- it, through `withTeam`, under the Team's Findings lock.

create table standing_acceptances (
  team_id text not null references teams (id),
  id uuid not null default gen_random_uuid(),
  laptop_profile_id uuid not null,
  -- One of the two Device Rules: never a Judge Rule, nor any other.
  rule_id text not null
    check (rule_id in ('guard/device-login-outside-org', 'guard/device-hash-mismatch')),
  device_kind text not null check (device_kind in ('company', 'personal')),
  -- 1 to 2,000 characters, not only whitespace.
  reason text not null check (reason ~ '\S' and char_length(reason) <= 2000),
  -- When the Findings it accepts reopen: each one's `accepted_until`.
  review_at timestamptz not null,
  -- The Admin who set it: a Clerk user id. Kept when they leave the Team.
  set_by text not null check (set_by !~ '^\s*$'),
  set_at timestamptz not null default now(),
  primary key (team_id, id),
  -- A profile with Standing acceptances can't be deleted: the record would go with it. Deleting one is designed later.
  constraint standing_acceptances_profile foreign key (team_id, laptop_profile_id)
    references laptop_profiles (team_id, id) on delete restrict
);

-- The newest row per profile, Rule and kind: the one in force, and the list's.
create index standing_acceptances_newest_idx
  on standing_acceptances (team_id, laptop_profile_id, rule_id, device_kind, set_at desc, id desc);

alter table standing_acceptances enable row level security;
alter table standing_acceptances force row level security;

-- `for all` stays, so findUnprotectedTables sees a Team policy per command; the trigger and the grants below are what
-- refuse an update or a delete.
create policy standing_acceptances_own_team on standing_acceptances for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- The trigger refuses every role's update, delete and truncate, warden_migrate's included, as `pseudonym_link_clears`'
-- does. warden_migrate owns the table, so it could disable or drop the trigger: that residual risk is held by whoever
-- holds the migration credentials (threat D6). Team deletion, when it's planned, needs one marked way past this.
create function standing_acceptances_append_only() returns trigger
  language plpgsql as $$
begin
  raise exception 'standing_acceptances is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

-- Per statement, so it fires even when row-level security hides every row the statement aims at.
create trigger standing_acceptances_append_only
  before update or delete or truncate on standing_acceptances
  for each statement execute function standing_acceptances_append_only();

revoke update, delete, truncate on standing_acceptances from warden_app;

-- The link from a Finding's history: the Standing acceptance a person's row came from. Added the way 0006 added
-- `proposal_id`: no default, so no row is rewritten.
alter table finding_history add column standing_acceptance_id uuid;

alter table finding_history add constraint finding_history_standing_acceptance_fkey
  foreign key (team_id, standing_acceptance_id) references standing_acceptances (team_id, id);

-- Only a person's change names one: its Actor is the Admin who set it.
alter table finding_history add constraint finding_history_standing_acceptance_check
  check (standing_acceptance_id is null or actor_kind = 'person');
