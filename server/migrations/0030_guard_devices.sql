-- Devices and device-code login (Guard Local spec #562, stories 6 and 18; docs/data.md, "Devices"). A laptop starts a
-- login for its Team, its person approves the code in Warden, and the laptop's poll then gets its own Device token.
-- Both tables are Team-owned the way `pseudonym_links` is: `team_id` in every key, row-level security enabled and
-- forced, one `for all` policy on the Team `withTeam` sets (ADR 0006). Each code and token names its Team before the
-- dot, as a hook token does, so finding one's row needs no cross-Team read. Only the Guard module's Devices store
-- (server/src/modules/guard/devices.ts) writes them, through `withTeam`. They hold SHA-256 hashes, never a code or a
-- token.

-- One row per Device: a laptop with its own Device token.
create table devices (
  team_id text not null,
  id uuid not null default gen_random_uuid(),
  -- The person who approved its login: a Clerk user id.
  user_id text not null check (user_id !~ '^\s*$'),
  -- A Company device or a Personal device (GLOSSARY).
  kind text not null check (kind in ('company', 'personal')),
  -- The Device token's SHA-256, as 64 hex digits.
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  primary key (team_id, id),
  constraint devices_one_token unique (team_id, token_hash),
  -- Story 18: the leave step's delete of a person's row takes their Devices, and with them their token hashes.
  constraint devices_member foreign key (team_id, user_id)
    references team_members (team_id, user_id) on delete cascade
);

alter table devices enable row level security;
alter table devices force row level security;

create policy devices_own_team on devices for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- One row per device-code login not yet finished: started, perhaps approved, deleted when its token is issued, when a
-- poll finds it expired, or by the Team's next start once expired.
create table device_code_requests (
  team_id text not null references teams (id),
  -- The secret code the laptop polls with: its SHA-256, as 64 hex digits.
  device_code_hash text not null check (device_code_hash ~ '^[0-9a-f]{64}$'),
  -- The code the person types: its SHA-256, as 64 hex digits, of its 8 characters without the hyphen.
  user_code_hash text not null check (user_code_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('company', 'personal')),
  expires_at timestamptz not null,
  -- Who approved it: a Clerk user id; null until approved.
  approved_by text,
  -- When the laptop last polled it, so a poll sooner than the interval slows down.
  last_polled_at timestamptz,
  primary key (team_id, device_code_hash),
  -- The store draws a user code again on a clash, so the person's code names one request in the Team.
  constraint device_code_requests_one_user_code unique (team_id, user_code_hash),
  -- A code approved by someone who then leaves goes with them.
  constraint device_code_requests_approver foreign key (team_id, approved_by)
    references team_members (team_id, user_id) on delete cascade
);

alter table device_code_requests enable row level security;
alter table device_code_requests force row level security;

create policy device_code_requests_own_team on device_code_requests for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));
