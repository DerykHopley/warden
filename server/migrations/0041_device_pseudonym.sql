-- A Device remembers its laptop user (Guard Local spec #562, story 12; #917; docs/data.md, "Devices"): the issue of a
-- Device keeps the pseudonym of the laptop user its login sent, so the managed HTTP hook stands aside for that laptop's
-- events even when the person's link (`pseudonym_links`) names another of their laptops, or their claim on it waits for
-- an Admin. Null when the login sent no user name, and for every Device made before this. Never the user name. The
-- table's row-level security (0027_guard_devices) covers it. Numbered after 0040, as spec #845 numbers its migrations from
-- 0034.
alter table devices add column pseudonym text check (pseudonym ~ '^[0-9a-f]{64}$');

-- An Admin's clear of a person's link forgets it on their Devices too, in the clear's own transaction: docs/data.md
-- promises a cleared link is deleted at once, and a pseudonym kept on the person's Device would keep it. The trigger
-- fires on the clear log's insert, which the members module writes only for a clear, in the transaction that deletes
-- the link. It runs as the caller, so under the Team `withTeam` set and its row-level security.
create function devices_forget_cleared_pseudonym() returns trigger
  language plpgsql as $$
begin
  update devices set pseudonym = null
    where team_id = new.team_id and user_id = new.user_id and pseudonym is not null;
  return null;
end;
$$;

create trigger devices_forget_cleared_pseudonym
  after insert on pseudonym_link_clears
  for each row execute function devices_forget_cleared_pseudonym();
