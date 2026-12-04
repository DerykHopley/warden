-- Ask Warden's paid calls in the spending ledger (spec #1072, slice 2a; docs/data.md, "Cloud SQL: spending ledger"):
-- the path check takes `chat` beside `judge`, and still refuses any other path. Each path has its own daily limit
-- (server/src/spending.ts), so the chat never stops the Judge. Every row the last release wrote is a `judge` row and
-- stays as it is. Forwards only.
alter table spending_ledger drop constraint spending_ledger_path_check;
alter table spending_ledger
  add constraint spending_ledger_path_check check (path in ('judge', 'chat'));
