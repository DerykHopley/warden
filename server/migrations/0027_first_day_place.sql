-- Where an Admin is in their first day on Me (#945; docs/data.md, "Cloud SQL: first days"): the question,
-- offer or step of Guard, Patch and Vouch it reached, and the modules asked about and started, as the contracts'
-- `FirstDayPlace` (contracts/src/first-day-place.ts). Null until the conversation first moves; a row the last release wrote keeps
-- every field and starts with none. Only the members module writes it, a place the first day's script has, and only the
-- signed-in Admin's own; one the script no longer has reads as none, so the conversation starts again. Row-level security is
-- the table's (0025).
alter table first_days add column place jsonb;
