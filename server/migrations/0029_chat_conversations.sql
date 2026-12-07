-- Ask Warden's stored conversations (spec #1072, story 6; #1185; docs/data.md, "Cloud SQL: agent checkpoints"): each
-- person's conversations, and each conversation's newest LangGraph checkpoint with that checkpoint's pending writes.
-- Team-owned the way `first_days` is: `team_id` in every key, row-level security enabled and forced, one `for all`
-- policy on the Team `withTeam` sets (ADR 0006). Only the chat module's checkpointer and daily step
-- (server/src/modules/chat/) write them, through `withTeam`. The daily Job deletes a conversation 30 days after its
-- last message, and its checkpoints and writes go with it (the cascade). Only the person who had a conversation
-- reads it, Admins included (ADR 0012): the checkpointer is bound to the person, as no route takes a conversation id.

-- One row per conversation. The person's latest is the one with the newest start.
create table chat_conversations (
  team_id text not null references teams (id),
  id text not null check (id !~ '^\s*$'),
  -- The person's Clerk user id.
  user_id text not null check (user_id !~ '^\s*$'),
  started_at timestamptz not null default now(),
  -- When its newest turn was stored; the daily Job's 30 days count from here.
  last_message_at timestamptz not null default now(),
  primary key (team_id, id)
);

create index chat_conversations_latest on chat_conversations (team_id, user_id, started_at desc);

-- A conversation's newest checkpoint, as LangGraph serialised it. The checkpointer deletes an older one in the same
-- transaction that writes a newer one, so a conversation holds one row.
create table chat_checkpoints (
  team_id text not null references teams (id),
  conversation_id text not null,
  checkpoint_id text not null,
  parent_checkpoint_id text,
  -- The serialiser's type name for `checkpoint` and `metadata`.
  type text not null,
  checkpoint bytea not null,
  metadata bytea not null,
  primary key (team_id, conversation_id, checkpoint_id),
  constraint chat_checkpoints_conversation foreign key (team_id, conversation_id)
    references chat_conversations (team_id, id) on delete cascade
);

-- The pending writes of a conversation's newest checkpoint.
create table chat_checkpoint_writes (
  team_id text not null references teams (id),
  conversation_id text not null,
  checkpoint_id text not null,
  task_id text not null,
  idx integer not null,
  channel text not null,
  type text not null,
  value bytea not null,
  task_path text not null default '',
  primary key (team_id, conversation_id, checkpoint_id, task_id, idx),
  constraint chat_checkpoint_writes_conversation foreign key (team_id, conversation_id)
    references chat_conversations (team_id, id) on delete cascade
);

alter table chat_conversations enable row level security;
alter table chat_conversations force row level security;
create policy chat_conversations_own_team on chat_conversations for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

alter table chat_checkpoints enable row level security;
alter table chat_checkpoints force row level security;
create policy chat_checkpoints_own_team on chat_checkpoints for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

alter table chat_checkpoint_writes enable row level security;
alter table chat_checkpoint_writes force row level security;
create policy chat_checkpoint_writes_own_team on chat_checkpoint_writes for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));

-- 0001's default privileges already give warden_app these and warden_admin nothing (0006); stated here so the tables'
-- grants read from this file alone.
grant select, insert, update, delete on chat_conversations, chat_checkpoints, chat_checkpoint_writes
  to warden_app;
revoke all on chat_conversations, chat_checkpoints, chat_checkpoint_writes from warden_admin;
