-- People who leave the Team's Clerk Organization (People spec #561, story 4, #597): the members module deletes their
-- `team_members` row at People's next read and appends one `left` row to `role_history`, with the Role they had as
-- `role_before` and no `role_after`, by their own hand (Warden can't know who removed them in Clerk). `role_after` is
-- null exactly for a `left` row. The append-only trigger (0004) already refuses every update, delete and truncate,
-- whatever the change.
alter table role_history drop constraint role_history_change_check;
alter table role_history
  add constraint role_history_change_check
  check (change in ('created_team', 'joined', 'changed', 'left'));

alter table role_history alter column role_after drop not null;
alter table role_history
  add constraint role_history_role_after_left
  check ((role_after is null) = (change = 'left'));
