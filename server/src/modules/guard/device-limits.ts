// Device-code login's limits (Guard Local spec #562, slice 4, #790), each counted in this instance's memory, as the
// other limits are: each Cloud Run instance counts on its own (threat A5). Each answers undefined to let an attempt
// through, or the whole seconds until it may try again. The per-code poll interval (`slow_down`) isn't here: it's the
// request's `last_polled_at`, so every instance reads the same one.
import { createAttemptLimit } from "../../attempt-limit.ts";
import { limitKey } from "../../sign-in-limit.ts";

/** Starts one address may make in a minute; an IPv6 /64 counts as one address. */
export const STARTS_PER_MINUTE = 10;

/** Starts for one Team in an hour, from any address. */
export const STARTS_PER_HOUR_PER_TEAM = 30;

/** Polls one address may make in a minute, on any code. */
export const POLLS_PER_MINUTE = 120;

/** Refused approvals (an unknown or expired code) one person may make in 10 minutes, so no one guesses a code. */
export const APPROVAL_REFUSALS_PER_10_MINUTES = 10;

/** Refused Device tokens one address may send in a minute; the next is held back before any read (as threat H1). */
export const DEVICE_TOKEN_REFUSALS_PER_MINUTE = 20;

const MINUTE_MS = 60_000;

export type DeviceLimits = {
  startFrom(address: string): number | undefined;
  startFor(team: string): number | undefined;
  /**
   * Takes back a Team's start that wrote nothing (no such Team, or the store threw), so a Team id that names none, or
   * a database that's down, holds no count.
   */
  takeBackStart(team: string): void;
  pollFrom(address: string): number | undefined;
  /** Counts a person's approval as refused before its outcome is known, so approvals sent at once count too. */
  countRefusal(userId: string): number | undefined;
  /** Takes back the refusal counted for an approval that wasn't refused, or that threw. */
  uncountRefusal(userId: string): void;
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
  return {
    startFrom: (address) => startsFrom.attempt(limitKey(address)),
    startFor: (team) => startsFor.attempt(team),
    takeBackStart: (team) => startsFor.takeBack(team),
    pollFrom: (address) => pollsFrom.attempt(limitKey(address)),
    countRefusal: (userId) => refusedApprovals.attempt(userId),
    uncountRefusal: (userId) => refusedApprovals.takeBack(userId),
  };
}
