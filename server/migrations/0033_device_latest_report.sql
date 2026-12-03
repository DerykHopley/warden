-- Each Device's latest accepted report (Guard Local spec #562, story 8; docs/data.md, "Devices"): its body as the
-- Device API's `DeviceReportBody` parsed it (the agents and their logins' orgs, Guard Local's version and hash,
-- SafeAgents' and the plugin's hashes), and when Warden received it, by the server's clock. Both null until the first
-- accepted report; the next one replaces them, never one received earlier. A Lead or an Admin reads them on People.
-- Only the Guard module's Devices store (server/src/modules/guard/devices.ts) writes them, through `withTeam`; the
-- table's row-level security (0027_guard_devices) covers them.

alter table devices add column latest_report jsonb;
alter table devices add column latest_report_at timestamptz;

-- One without the other is never written.
alter table devices add constraint devices_latest_report_whole
  check ((latest_report is null) = (latest_report_at is null));
