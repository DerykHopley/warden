-- Laptop profiles (Guard Local spec #562, story 1; docs/data.md, "Laptop profiles"). An Admin names what Guard Local
-- does on a laptop: the agents it watches, whether it flags or blocks, the Anthropic orgs it allows, and the Langfuse
-- host and Application key its traces go to. Team-owned the way `devices` is: `team_id` in every key, row-level security
-- enabled and forced, one `for all` policy on the Team `withTeam` sets (ADR 0006). Only the Guard module's Laptop
-- profiles store (server/src/modules/guard/laptop-profiles.ts) writes it, through `withTeam`. The Application key is
-- held only sealed, under WARDEN_PROFILE_SECRETS_KEY; no column holds either half of it as text.

create table laptop_profiles (
  team_id text not null references teams (id),
  -- Drawn by the store before the insert, as the Application key is sealed with it.
  id uuid not null,
  -- 1 to 80 characters, stored trimmed; unique in the Team whatever its case (laptop_profiles_team_name_key).
  name text not null check (name = btrim(name) and char_length(name) between 1 and 80),
  -- The agents Guard Local watches: Claude Code only, for now.
  agents text[] not null check (cardinality(agents) >= 1 and agents <@ array['claude-code']),
  mode text not null check (mode in ('flag', 'block')),
  -- The Anthropic orgs it allows, by their org UUIDs: 1 to 20.
  allowed_orgs uuid[] not null check (cardinality(allowed_orgs) between 1 and 20),
  -- An https:// origin, with no path.
  langfuse_host text not null check (langfuse_host ~ '^https://[^/?#@]+$'),
  -- The Application key pair, sealed with AES-256-GCM: its 12-byte IV, its 16-byte auth tag, then the ciphertext.
  application_key bytea not null check (octet_length(application_key) > 28),
  -- Who created it, and who last changed it: Clerk user ids. Kept when that person leaves the Team.
  created_by text not null check (created_by !~ '^\s*$'),
  created_at timestamptz not null default now(),
  updated_by text not null check (updated_by !~ '^\s*$'),
  updated_at timestamptz not null default now(),
  primary key (team_id, id)
);

create unique index laptop_profiles_team_name_key on laptop_profiles (team_id, lower(btrim(name)));

alter table laptop_profiles enable row level security;
alter table laptop_profiles force row level security;

create policy laptop_profiles_own_team on laptop_profiles for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));
