-- Feedback (#1712; docs/data.md, "Cloud SQL: Feedback"): what a signed-in person sends from the page footer, in a Team
-- or not. It belongs to no Team, so it sits under no row-level security (`NOT_TEAM_DATA` in
-- server/src/unprotected-tables.ts names it, with why), the owner's decision on #1712: the one person-keyed table, read
-- and written only by server/src/feedback.ts, whose checks keep it to its sender's write and the Operators' reads and
-- deletes. It holds no Team, Finding, Repo or session: only what the person typed, where, and whether they may be
-- contacted. A row stays until an Operator deletes it.
create table feedback (
  id uuid primary key,
  -- The sender's Clerk user id; their email is read from Clerk when an Operator lists it, and only when ticked.
  user_id text not null check (user_id ~ '^user_[A-Za-z0-9_]+$'),
  text text not null check (char_length(text) between 1 and 2000 and text ~ '\S'),
  -- The dashboard path it was sent from, such as /findings: no origin, query or fragment.
  page text not null check (char_length(page) <= 200 and page ~ '^/[^\s?#]*$'),
  -- "You can contact me about this".
  contact_ok boolean not null,
  sent_at timestamptz not null default now()
);

-- The send limit counts a person's last hour; the Operators' list reads newest first.
create index feedback_user_sent on feedback (user_id, sent_at);
create index feedback_sent on feedback (sent_at desc, id desc);

-- 0001's default privileges give warden_app every write and warden_admin nothing (0006); a piece is never changed,
-- only sent and deleted, so warden_app gets no update. Stated here so the table's grants read from this file alone.
grant select, insert, delete on feedback to warden_app;
revoke update, truncate on feedback from warden_app;
revoke all on feedback from warden_admin;
