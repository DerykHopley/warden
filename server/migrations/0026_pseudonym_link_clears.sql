-- The clear log (People spec #561, story 9): one row each time an Admin clears a person's link to their pseudonym
-- (`pseudonym_links`), naming the person, the Admin and when. Team-owned the way `role_history` is: `team_id` in every
-- key, row-level security enabled and forced, one `for all` policy on the Team `withTeam` sets (ADR 0006). Append-only
-- the way `role_history` is. Only the members module (server/src/members.ts) writes it, through `withTeam`, in the
-- transaction that deletes the link.
--
-- It holds no pseudonym. docs/data.md promises a link is deleted when it's cleared; a pseudonym kept here beside the
-- person's user id would keep the link it cleared, in a table nobody can delete from.
create table pseudonym_link_clears (
  team_id text not null references teams (id),
  id bigint generated always as identity,
  -- The person whose link was cleared: a Clerk user id. No foreign key to `team_members`: the log outlives a person
  -- leaving the Team.
  user_id text not null check (user_id !~ '^\s*$'),
  -- The Admin who cleared it: a Clerk user id.
  cleared_by text not null check (cleared_by !~ '^\s*$'),
  cleared_at timestamptz not null default now(),
  primary key (team_id, id)
);

alter table pseudonym_link_clears enable row level security;
alter table pseudonym_link_clears force row level security;

-- `for all` stays, so findUnprotectedTables sees a Team policy per command; the trigger and the grants below are what
-- refuse an update or a delete.
create policy pseudonym_link_clears_own_team on pseudonym_link_clears for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- The trigger refuses every role's update, delete and truncate, warden_migrate's included, as `role_history`'s does.
-- warden_migrate owns the table, so it could disable or drop the trigger: that residual risk is held by whoever holds
-- the migration credentials (threat D6). Team deletion, when it's planned, needs one marked way past this.
create function pseudonym_link_clears_append_only() returns trigger
  language plpgsql as $$
begin
  raise exception 'pseudonym_link_clears is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

-- Per statement, so it fires even when row-level security hides every row the statement aims at.
create trigger pseudonym_link_clears_append_only
  before update or delete or truncate on pseudonym_link_clears
  for each statement execute function pseudonym_link_clears_append_only();

revoke update, delete, truncate on pseudonym_link_clears from warden_app;
