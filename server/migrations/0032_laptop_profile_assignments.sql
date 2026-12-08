-- Who has which Laptop profile (Guard Local spec #562, story 2; docs/data.md, "Laptop profiles"). An Admin gives a
-- person one profile, on People or when inviting them; a person with none can't approve a device code. Team-owned the
-- way `laptop_profiles` is: `team_id` in every key, row-level security enabled and forced, one `for all` policy on the
-- Team `withTeam` sets (ADR 0006). Only the Guard module's Laptop profiles store
-- (server/src/modules/guard/laptop-profiles.ts) writes it, through `withTeam`.

create table laptop_profile_assignments (
  team_id text not null,
  -- The person who has the profile: a Clerk user id. One profile each.
  user_id text not null check (user_id !~ '^\s*$'),
  laptop_profile_id uuid not null,
  -- Who gave it: a Clerk user id (the Admin on People, or the inviter at the first visit).
  given_by text not null check (given_by !~ '^\s*$'),
  given_at timestamptz not null default now(),
  primary key (team_id, user_id),
  -- The leave step's delete of a person's row takes their assignment.
  constraint laptop_profile_assignments_member foreign key (team_id, user_id)
    references team_members (team_id, user_id) on delete cascade,
  -- A profile someone holds can't be deleted: they'd be left with none, unseen.
  constraint laptop_profile_assignments_profile foreign key (team_id, laptop_profile_id)
    references laptop_profiles (team_id, id) on delete restrict
);

-- The profile's holders, for the foreign key's check when a profile is deleted.
create index laptop_profile_assignments_profile_idx
  on laptop_profile_assignments (team_id, laptop_profile_id);

alter table laptop_profile_assignments enable row level security;
alter table laptop_profile_assignments force row level security;

create policy laptop_profile_assignments_own_team on laptop_profile_assignments for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));
