// The Team's Devices calls (Guard Local spec #562, story 8; #896): a Lead or an Admin lists the Team's Devices, and an
// Admin changes a Device's kind. A 403 tells one coded `no_team` (the person no longer in the Team) apart, as the
// members calls do; any other 403 means the Role changed since /api/me answered.
import { TeamDevicesBody, type DeviceKind, type TeamDevice } from "@warden/contracts";
import { callWarden, parsed, type GetToken, type Refused } from "./api.ts";
import { noTeamOrNotAdmin } from "./members.ts";
import { askInTeam, writeInTeam, type TeamCheckRefused } from "./products.ts";

const DEVICES_PATH = "/api/team/devices";

export type DevicesResult =
  /** Every Device of the Team, by person, then oldest first. */
  | { kind: "devices"; devices: TeamDevice[] }
  /** 403 without `no_team`: the person asking is no longer a Lead or an Admin. */
  | { kind: "not-admin" }
  /** 403 `no_team`: Clerk's membership list no longer holds the person asking. */
  | { kind: "no-team" }
  | { kind: "team-not-opened" }
  | Refused;

/** `GET /api/team/devices`: the Team's Devices, each with its person, kind, last seen and latest report. */
export async function fetchTeamDevices(getToken: GetToken): Promise<DevicesResult> {
  const res = await callWarden(getToken, DEVICES_PATH);
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, TeamDevicesBody);
  return body === undefined
    ? { kind: "not-answering" }
    : { kind: "devices", devices: body.devices };
}

/**
 * Reads the Team's Devices as `fetchTeamDevices` does, only once /api/me says the session is in `team`, with the token
 * that answer was asked with (`askInTeam`): right after a Team switch Clerk can still hand out the old Team's token.
 */
export const fetchTeamDevicesInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchTeamDevices);

export type DeviceKindChangeResult =
  /** 204: the Device has the kind now. */
  | { kind: "changed" }
  /** 404: the Device is no longer in the Team. */
  | { kind: "no-such-device" }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person asking isn't in the Team any more. */
  | { kind: "no-team" }
  /** 409: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  | Refused;

/** `PUT /api/team/devices/:id/kind`: an Admin gives the Device `kind`. */
export async function changeDeviceKind(
  getToken: GetToken,
  id: string,
  kind: DeviceKind,
): Promise<DeviceKindChangeResult> {
  const res = await callWarden(getToken, `${DEVICES_PATH}/${encodeURIComponent(id)}/kind`, {
    method: "PUT",
    body: { kind },
  });
  if (!(res instanceof Response)) return res;
  if (res.status === 204) return { kind: "changed" };
  if (res.status === 404) return { kind: "no-such-device" };
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return { kind: "team-not-opened" };
  return { kind: "not-answering" };
}

/** Changes a Device's kind as `changeDeviceKind` does, only once /api/me confirms `team` (`writeInTeam`). */
export function changeDeviceKindInTeam(
  getToken: GetToken,
  team: string | null,
  id: string,
  kind: DeviceKind,
): Promise<DeviceKindChangeResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => changeDeviceKind(confirmed, id, kind));
}
