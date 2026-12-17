-- Deleting a Team (#1725; the owner's decision on #6, Q10; docs/data.md, "Deleting a Team"): one function deletes one
-- Team's rows in every table, its append-only records included, in the caller's transaction. It's the only path the
-- append-only triggers let a delete through, and only for the Team withTeam set: warden_app has no delete grant on
-- those tables, and the function runs as their owner, warden_migrate, which row-level security still binds (every
-- Team table forces it), so it can't reach another Team's rows. The foreign keys to the Team row stay, without
-- cascade: the function deletes the child tables first and the Team row last, so a Team table added later and missed
-- here makes that last delete fail, and the whole transaction roll back.

-- Whether a delete is delete_team's own: it's running further up the call stack, and the Team it's deleting is the
-- Team withTeam set. The setting alone isn't enough, as any session can set it; the stack is what nobody else can
-- fake short of being the tables' owner, who could drop the triggers anyway.
create function team_deletion_running() returns boolean
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  stack text;
begin
  get diagnostics stack = pg_context;
  return current_setting('warden.deleting_team', true) <> ''
    and current_setting('warden.deleting_team', true) = current_setting('warden.team_id', true)
    and stack ~ '(^|\n)PL/pgSQL function (public\.)?delete_team\(text\) line \d+ at SQL statement';
end;
$$;

revoke execute on function team_deletion_running() from public;

create function delete_team(team text) returns void
  language plpgsql
  security definer
  set search_path = public, pg_temp
as $$
begin
  if team is null or team is distinct from current_setting('warden.team_id', true) then
    raise exception 'delete_team deletes only the Team withTeam set'
      using errcode = 'insufficient_privilege';
  end if;
  perform set_config('warden.deleting_team', team, true);

  -- Children before their parents: each foreign key below is kept without cascade.
  delete from agent_events where team_id = team;
  delete from agent_sessions where team_id = team;
  delete from chat_checkpoint_writes where team_id = team;
  delete from chat_checkpoints where team_id = team;
  delete from chat_conversations where team_id = team;
  delete from control_reviews where team_id = team;
  delete from finding_history where team_id = team;
  delete from fix_prs where team_id = team;
  delete from proposals where team_id = team;
  delete from findings where team_id = team;
  delete from scan_coverage where team_id = team;
  delete from scans where team_id = team;
  delete from scan_requests where team_id = team;
  delete from repo_assets where team_id = team;
  delete from github_installations where team_id = team;
  delete from github_write_grants where team_id = team;
  delete from github_write_installations where team_id = team;
  delete from standing_acceptances where team_id = team;
  delete from laptop_profile_assignments where team_id = team;
  delete from laptop_profiles where team_id = team;
  delete from devices where team_id = team;
  delete from device_code_requests where team_id = team;
  delete from pseudonym_links where team_id = team;
  delete from pseudonym_link_claims where team_id = team;
  delete from pseudonym_link_clears where team_id = team;
  delete from pseudonym_link_log where team_id = team;
  delete from first_days where team_id = team;
  delete from guard_settings where team_id = team;
  delete from hook_tokens where team_id = team;
  delete from judge_models where team_id = team;
  delete from product_dependencies where team_id = team;
  delete from products where team_id = team;
  delete from role_history where team_id = team;
  delete from spending_ledger where team_id = team;
  delete from team_catalogues where team_id = team;
  delete from team_members where team_id = team;
  -- Last: a Team table missed above still holds rows naming the Team, and its foreign key refuses this.
  delete from teams where id = team;
  if not found then
    raise exception 'delete_team found no Team %', team using errcode = 'no_data_found';
  end if;

  perform set_config('warden.deleting_team', '', true);
end;
$$;

revoke execute on function delete_team(text) from public;
grant execute on function delete_team(text) to warden_app;

-- Each append-only trigger lets delete_team's own delete through, and refuses everything else as before: an update,
-- a truncate, and any other delete, by any role.
create or replace function finding_history_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'finding_history is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function proposals_kept() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'proposals keeps every Proposal: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function hook_tokens_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'hook_tokens is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function github_write_grants_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'github_write_grants is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function fix_prs_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'fix_prs is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function control_reviews_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'control_reviews is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function spending_ledger_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'spending_ledger is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function role_history_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'role_history is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function pseudonym_link_clears_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'pseudonym_link_clears is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function standing_acceptances_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'standing_acceptances is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create or replace function pseudonym_link_log_append_only() returns trigger
  language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.team_deletion_running() then
    return null;
  end if;
  raise exception 'pseudonym_link_log is append-only: % is refused', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;
