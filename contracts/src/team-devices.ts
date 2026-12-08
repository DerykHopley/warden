// A Team's Devices on the dashboard API (Guard Local spec #562, story 8; #870): a Lead or an Admin lists them, each
// with its person, its kind, when it was last seen and its latest accepted report; an Admin changes a Device's kind.
// camelCase like the rest of the dashboard API, but the report keeps the Device API's own schema, snake_case inside,
// so the two can't drift. No answer carries a Device token or its hash. The Team comes from the session.
import { z } from "zod";
import { DeviceReportBody } from "./device-api.ts";
import { DeviceKind } from "./device-kind.ts";
import { DateTime } from "./finding.ts";

/** A Device's newest accepted report: when Warden received it, and its body as the Device sent it. */
export const TeamDeviceReport = z.strictObject({ receivedAt: DateTime, report: DeviceReportBody });
export type TeamDeviceReport = z.infer<typeof TeamDeviceReport>;

/**
 * One Device of the Team: its person (a Clerk user id), its kind, when it was made, when it was last seen (its last
 * heartbeat or accepted report, null before either) and its latest accepted report (null before the first).
 */
export const TeamDevice = z.strictObject({
  id: z.uuid(),
  userId: z.string().min(1),
  kind: DeviceKind,
  createdAt: DateTime,
  lastSeenAt: DateTime.nullable(),
  latestReport: TeamDeviceReport.nullable(),
});
export type TeamDevice = z.infer<typeof TeamDevice>;

/** `GET /api/team/devices`: every Device of the session's Team, by person, then oldest first. */
export const TeamDevicesBody = z.strictObject({ devices: z.array(TeamDevice) });
export type TeamDevicesBody = z.infer<typeof TeamDevicesBody>;

/** `PUT /api/team/devices/:id/kind`'s body: the kind the Admin gives the Device. Answered 204. */
export const DeviceKindChangeBody = z.strictObject({ kind: DeviceKind });
export type DeviceKindChangeBody = z.infer<typeof DeviceKindChangeBody>;
