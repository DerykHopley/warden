// The Team's Devices calls (Guard Local spec #562, story 8; #896): a Lead or an Admin lists the Team's Devices, and an
// Admin changes a Device's kind. A 403 tells one coded `no_team` (the person no longer in the Team) apart, as the
// members calls do; any other 403 means the Role changed since /api/me answered.
import { TeamDevicesBody, type Asset, type DeviceKind, type TeamDevice } from "@warden/contracts";
import { callWarden, parsed, type GetToken, type Refused } from "./api.ts";
import { noTeamOrNotAdmin } from "./members.ts";
import { personName, type ClerkUser } from "./person-name.ts";
import { askInTeam, writeInTeam, type TeamCheckRefused } from "./products.ts";

const DEVICES_PATH = "/api/team/devices";

/** A Device's kind in the GLOSSARY's words: People's Kind column and a Device Finding's name (`deviceName`). */
export const DEVICE_KIND_WORDS: Record<DeviceKind, string> = {
  company: "Company device",
  personal: "Personal device",
};

/** " (2)", " (3)": `device`'s place among `alike`, oldest (`createdAt`) first; "" for the oldest, or one not in `alike`. */
function placeAmong(device: TeamDevice, alike: readonly TeamDevice[]): string {
  const place = [...alike]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .findIndex((d) => d.id === device.id);
  return place > 0 ? ` (${place + 1})` : "";
}

/**
 * " (2)", " (3)": a Device's place among its person's Devices of its kind in `devices`, oldest (`createdAt`) first, so
 * two of one person and kind can be told apart; "" for the oldest, or a Device `devices` doesn't hold.
 */
export const devicePlace = (device: TeamDevice, devices: readonly TeamDevice[]): string =>
  placeAmong(
    device,
    devices.filter((d) => d.userId === device.userId && d.kind === device.kind),
  );

/**
 * A Device's place among all its person's Devices in `devices`, either kind, oldest first ("" for the oldest, or a
 * Device `devices` doesn't hold): a name for it that a change of its kind leaves as it is, and that no other Device of
 * the person shares (People's kind select).
 */
export const personDevicePlace = (device: TeamDevice, devices: readonly TeamDevice[]): string =>
  placeAmong(
    device,
    devices.filter((d) => d.userId === device.userId),
  );

/**
 * A Device Asset's name, "<person>'s Company device" (" (2)" after it for the person's second of that kind,
 * `devicePlace`), its person named as People names them (`personName`). Null for an Asset that isn't a Device, a ref
 * `devices` doesn't hold (deleted since), no `devices` (not read, or refused), or no `clerkUsers` (Clerk's memberships
 * still loading: the person would read as their user id until they come). The dashboard's own words: the Finding
 * format keeps the Device's UUID.
 */
export function deviceName(
  asset: Asset,
  devices: readonly TeamDevice[] | null,
  clerkUsers: ReadonlyMap<string, ClerkUser> | null,
): string | null {
  if (asset.kind !== "device" || clerkUsers === null) return null;
  const device = devices?.find((d) => d.id === asset.ref);
  if (device === undefined || devices === null) return null;
  const person = personName(device.userId, clerkUsers.get(device.userId));
  return `${person}'s ${DEVICE_KIND_WORDS[device.kind]}${devicePlace(device, devices)}`;
}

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
  /** 409: the Organization has no Team row, as it wasn't created on Warden. */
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
