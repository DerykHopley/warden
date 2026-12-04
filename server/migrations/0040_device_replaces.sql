-- A laptop that logs in again replaces its old Device (Guard Local spec #562, story 8; #875; docs/data.md, "Devices"):
-- the login's start names the laptop's earlier Device, and the request keeps that id until the poll. When the new
-- Device is issued, the earlier one is deleted in the same transaction, only when it is the approver's own. Null when
-- the start named none. No foreign key: the Device may be gone by the poll (its person left, or a login replaced it
-- already), and the issue deletes nothing then. The table's row-level security (0027_guard_devices) covers it. Numbered from
-- 0040, as spec #845 numbers its migrations from 0034.

alter table device_code_requests add column replaces_device_id uuid;
