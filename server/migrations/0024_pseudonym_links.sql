-- Each person's link to their pseudonym in a Team (People spec #561, story 5; docs/data.md, "The pseudonym"): the
-- person claims the laptop user name the hook sends, and the server stores only the pseudonym it gives, never the user
-- name. Team-owned the way `team_members` is: `team_id` in every key, row-level security enabled and forced, one `for
-- all` policy on the Team `withTeam` sets (ADR 0006). Only the members module (server/src/members.ts) writes it,
-- through `withTeam`.
create table pseudonym_links (
  team_id text not null,
  -- The person's Clerk user id.
  user_id text not null check (user_id !~ '^\s*$'),
  -- The pseudonym, as `agent_sessions.developer` holds it.
  pseudonym text not null check (pseudonym ~ '^[0-9a-f]{64}$'),
  linked_at timestamptz not null default now(),
  -- Who made the link: a Clerk user id, the person themselves for now.
  linked_by text not null check (linked_by !~ '^\s*$'),
  -- One link per person per Team.
  primary key (team_id, user_id),
  -- One person per pseudonym.
  constraint pseudonym_links_one_person unique (team_id, pseudonym),
  -- The leave step's delete of a person's row takes their link in the same transaction; a claim racing it fails here
  -- instead of leaving a link with no person.
  constraint pseudonym_links_member foreign key (team_id, user_id)
    references team_members (team_id, user_id) on delete cascade
);

alter table pseudonym_links enable row level security;
alter table pseudonym_links force row level security;

create policy pseudonym_links_own_team on pseudonym_links for all
  using (team_id = current_setting('warden.team_id', true))
  with check (team_id = current_setting('warden.team_id', true));
