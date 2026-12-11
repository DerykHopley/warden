// The Device API's limits (Guard Local spec #562: device-code login, slice 4, #790; reports, #823; heartbeats, #824),
// each counted in this instance's memory, as the other limits are: each Cloud Run instance counts on its own (threat
// A5). Each answers undefined to let an attempt through, or the whole seconds until it may try again. The per-code poll
// interval (`slow_down`) isn't here: it's the request's `last_polled_at`, so every instance reads the same one.
import { createAttemptLimit } from "../../attempt-limit.ts";
import { limitKey } from "../../sign-in-limit.ts";
import type { ReportingDevice } from "./devices.ts";

/** Starts one address may make in a minute; an IPv6 /64 counts as one address. */
export const STARTS_PER_MINUTE = 10;

/**
 * Starts for one Team in an hour from one address (an IPv6 /64 counts as one), so starts from one address never hold
 * back a Team's starts from another (#1669).
 */
export const STARTS_PER_HOUR_PER_TEAM = 30;

/** Polls one address may make in a minute, on any code. */
export const POLLS_PER_MINUTE = 120;

/** Refused approvals (an unknown or expired code) one person may make in 10 minutes, so no one guesses a code. */
export const APPROVAL_REFUSALS_PER_10_MINUTES = 10;

/**
 * Approvals one person may send in a minute that reach the Clerk check, whatever their outcome: each asks Clerk afresh
 * (#1160), so a loop of approvals can't use up the Backend API key's limit, which every Team shares.
 */
export const APPROVAL_CHECKS_PER_MINUTE = 20;

/** Refused Device tokens one address may send in a minute; the next is held back before any read (as threat H1). */
export const DEVICE_TOKEN_REFUSALS_PER_MINUTE = 20;

/** Reports one Device may send in an hour (#823). Guard Local reports far less often; this holds a flood back. */
export const REPORTS_PER_HOUR_PER_DEVICE = 12;

/** Reports one Team's Devices may send in an hour between them. */
export const REPORTS_PER_HOUR_PER_TEAM = 600;

/** Heartbeats one Device may send in an hour (#824). Guard Local sends far fewer; this holds a flood back. */
export const HEARTBEATS_PER_HOUR_PER_DEVICE = 60;

/** Heartbeats one Team's Devices may send in an hour between them. */
export const HEARTBEATS_PER_HOUR_PER_TEAM = 3000;

const MINUTE_MS = 60_000;

/** A Team's start limit key: a Team id holds no `:` (`TEAM_ID_PATTERN`), so no two pairs share one. */
function teamAndAddress(team: string, address: string): string {
  return `${team}:${limitKey(address)}`;
}

/** A limit counted against a Device, then its Team. */
type PerDeviceAndTeam = {
  count(device: ReportingDevice): number | undefined;
  takeBack(device: ReportingDevice): void;
};

/**
 * Counts against the Device, then its Team, each in an hour's window. One the Team's limit holds back isn't counted
 * against its Device, so a busy Team doesn't use up a quiet Device's allowance.
 */
function perDeviceAndTeam(perDevice: number, perTeam: number, now: () => number): PerDeviceAndTeam {
  const fromDevice = createAttemptLimit({ max: perDevice, windowMs: 60 * MINUTE_MS, now });
  const forTeam = createAttemptLimit({ max: perTeam, windowMs: 60 * MINUTE_MS, now });
  return {
    count(device) {
      const deviceWait = fromDevice.attempt(device.id);
      if (deviceWait !== undefined) return deviceWait;
      const teamWait = forTeam.attempt(device.team);
      if (teamWait !== undefined) fromDevice.takeBack(device.id);
      return teamWait;
    },
    takeBack(device) {
      fromDevice.takeBack(device.id);
      forTeam.takeBack(device.team);
    },
  };
}

export type DeviceLimits = {
  startFrom(address: string): number | undefined;
  /** Counts a start for a Team from an address. */
  startFor(team: string, address: string): number | undefined;
  /**
   * Takes back a Team's start from an address that wrote nothing (no such Team, or the store threw), so a Team id that
   * names none, or a database that's down, holds no count.
   */
  takeBackStart(team: string, address: string): void;
  pollFrom(address: string): number | undefined;
  /** Counts a person's approval as refused before its outcome is known, so approvals sent at once count too. */
  countRefusal(userId: string): number | undefined;
  /** Takes back the refusal counted for an approval that wasn't refused, or that threw. */
  uncountRefusal(userId: string): void;
  /** Counts a person's approval that is about to ask Clerk, refused or not (#1160). */
  approvalCheck(userId: string): number | undefined;
  /**
   * Counts a report against its Device, then its Team. One the Team's limit holds back isn't counted against its
   * Device, so a busy Team doesn't use up a quiet Device's reports.
   */
  report(device: ReportingDevice): number | undefined;
  /** Takes back both counts of a report whose store call threw. */
  takeBackReport(device: ReportingDevice): void;
  /** Counts a heartbeat as a report is counted, against limits of its own (#824). */
  heartbeat(device: ReportingDevice): number | undefined;
  /** Takes back both counts of a heartbeat whose store call threw. */
  takeBackHeartbeat(device: ReportingDevice): void;
};

export function createDeviceLimits({ now = Date.now }: { now?: () => number } = {}): DeviceLimits {
  const startsFrom = createAttemptLimit({ max: STARTS_PER_MINUTE, windowMs: MINUTE_MS, now });
  const startsFor = createAttemptLimit({
    max: STARTS_PER_HOUR_PER_TEAM,
    windowMs: 60 * MINUTE_MS,
    now,
  });
  const pollsFrom = createAttemptLimit({ max: POLLS_PER_MINUTE, windowMs: MINUTE_MS, now });
  const refusedApprovals = createAttemptLimit({
    max: APPROVAL_REFUSALS_PER_10_MINUTES,
    windowMs: 10 * MINUTE_MS,
    now,
  });
  const approvalChecks = createAttemptLimit({
    max: APPROVAL_CHECKS_PER_MINUTE,
    windowMs: MINUTE_MS,
    now,
  });
  const reports = perDeviceAndTeam(REPORTS_PER_HOUR_PER_DEVICE, REPORTS_PER_HOUR_PER_TEAM, now);
  const heartbeats = perDeviceAndTeam(
    HEARTBEATS_PER_HOUR_PER_DEVICE,
    HEARTBEATS_PER_HOUR_PER_TEAM,
    now,
  );
  return {
    report: (device) => reports.count(device),
    takeBackReport: (device) => reports.takeBack(device),
    heartbeat: (device) => heartbeats.count(device),
    takeBackHeartbeat: (device) => heartbeats.takeBack(device),
    startFrom: (address) => startsFrom.attempt(limitKey(address)),
    startFor: (team, address) => startsFor.attempt(teamAndAddress(team, address)),
    takeBackStart: (team, address) => startsFor.takeBack(teamAndAddress(team, address)),
    pollFrom: (address) => pollsFrom.attempt(limitKey(address)),
    countRefusal: (userId) => refusedApprovals.attempt(userId),
    uncountRefusal: (userId) => refusedApprovals.takeBack(userId),
    approvalCheck: (userId) => approvalChecks.attempt(userId),
  };
}
