-- The login link (Guard Local spec #562, story 7; #804; docs/data.md, "The pseudonym"): at `guard-local login` the
-- laptop sends its user, the start keeps only the pseudonym it gives, and the issue of the Device links the approving
-- person to that pseudonym: a verified link. A pseudonym another person holds is never moved by a login: the claim waits
-- as a pending claim for an Admin's confirm (#848). Each login's claim, and each confirm, is logged.

-- A link made at login is verified; one typed on Me is not. Links stored before this read as typed.
alter table pseudonym_links add column verified boolean not null default false;

-- The pseudonym of the laptop user a login in progress sent, or null when it sent none, its name gave none, or this
-- Warden has no pseudonym key. Never the user name.
alter table device_code_requests
  add column pseudonym text check (pseudonym ~ '^[0-9a-f]{64}$');

-- Pending claims: a person's login claimed a pseudonym another person in the Team holds. One per person, the newest
-- replacing the older. Team-owned the way `pseudonym_links` is: `team_id` in every key, row-level security enabled
-- and forced, one `for all` policy on the Team `withTeam` sets (ADR 0006). Only the members module
-- (server/src/members.ts) writes it, through `withTeam`.
create table pseudonym_link_claims (
  team_id text not null,
  -- The claimant: a Clerk user id.
  user_id text not null check (user_id !~ '^\s*$'),
  -- The pseudonym claimed, as `pseudonym_links.pseudonym` holds it.
  pseudonym text not null check (pseudonym ~ '^[0-9a-f]{64}$'),
  claimed_at timestamptz not null default now(),
  -- One pending claim per person per Team.
  primary key (team_id, user_id),
  -- The leave step's delete of a person's row takes their claim in the same transaction.
  constraint pseudonym_link_claims_member foreign key (team_id, user_id)
    references team_members (team_id, user_id) on delete cascade
);

alter table pseudonym_link_claims enable row level security;
alter table pseudonym_link_claims force row level security;

create policy pseudonym_link_claims_own_team on pseudonym_link_claims for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- The link log: one row for each login's claim on a pseudonym (linked, or pending because another person holds it),
-- and each Admin's confirm (#848). Team-owned and append-only the way `pseudonym_link_clears` is (0026). Only the
-- members module (server/src/members.ts) writes it, through `withTeam`, in the transaction that writes the link or the
-- claim.
--
-- It holds no pseudonym, for the clear log's reason: a pseudonym kept here beside the person's user id would keep a
-- link a clear deleted, in a table nobody can delete from.
create table pseudonym_link_log (
  team_id text not null references teams (id),
  id bigint generated always as identity,
  -- The claimant: a Clerk user id. No foreign key to `team_members`: the log outlives a person leaving the Team.
  user_id text not null check (user_id !~ '^\s*$'),
  kind text not null check (kind in ('login_linked', 'login_pending', 'confirmed')),
  -- The person who held the pseudonym when it was claimed, or null when nobody did.
  held_by text check (held_by !~ '^\s*$'),
  -- Who acted: the claimant for a login, the Admin for a confirm.
  actor_id text not null check (actor_id !~ '^\s*$'),
  logged_at timestamptz not null default now(),
  primary key (team_id, id)
);

alter table pseudonym_link_log enable row level security;
alter table pseudonym_link_log force row level security;

-- `for all` stays, so findUnprotectedTables sees a Team policy per command; the trigger and the grants below are what
-- refuse an update or a delete.
create policy pseudonym_link_log_own_team on pseudonym_link_log for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- The trigger refuses every role's update, delete and truncate, warden_migrate's included, as the clear log's does.
-- warden_migrate owns the table, so it could disable or drop the trigger: that residual risk is held by whoever holds
-- the migration credentials (threat D6).
create function pseudonym_link_log_append_only() returns trigger
  language plpgsql as $$
begin
  raise exception 'pseudonym_link_log is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

-- Per statement, so it fires even when row-level security hides every row the statement aims at.
create trigger pseudonym_link_log_append_only
  before update or delete or truncate on pseudonym_link_log
  for each statement execute function pseudonym_link_log_append_only();

revoke update, delete, truncate on pseudonym_link_log from warden_app;
