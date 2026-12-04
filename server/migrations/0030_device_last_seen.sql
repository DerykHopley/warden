-- When each Device was last seen (Guard Local spec #562, story 10; docs/data.md, "Devices"): the time of its last
-- heartbeat (`POST /api/v1/device/heartbeat`) or accepted report, by the server's clock. Null until the first. Only the
-- Guard module's Devices store (server/src/modules/guard/devices.ts) writes it, through `withTeam`; the table's
-- row-level security (0027_guard_devices) covers it.

alter table devices add column last_seen_at timestamptz;
