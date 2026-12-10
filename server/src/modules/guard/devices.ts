// Devices and device-code login (Guard Local spec #562, stories 6 and 18; 0030_guard_devices): a laptop starts a login for
// its Team, a person in the Team approves its user code, and the laptop's poll then gets its own Device token. Postgres
// holds only the SHA-256 of each code and token. The device code and the Device token take the hook token's form (the
// Team id, a dot, 32 random bytes in base64url), so each finds its Team before any read: every call runs inside
// `withTeam`, never across Teams (ADR 0006). A leaver's Devices and the requests they approved go with their
// `team_members` row, by cascading foreign keys; the leave step first closes those Devices' Findings, in the leave
// step's transaction, through `closeLeaversDevices` (#1063), which also deletes the Devices of the departed Admin the
// step keeps, whose row stays (#1165). Each Device keeps when it was last seen (#824, 0033_device_last_seen)
// and its latest accepted report (#870, 0036_device_latest_report), which a Lead or an Admin lists; an Admin may change
// its kind. A Device whose person holds no Laptop profile is answered no profile, and a code whose approver lost theirs
// before the poll issues no Device (#870). A login that names the laptop's earlier Device replaces it when the new one
// is issued, only when it is the approver's own (#875, 0037_device_replaces), and the replaced Device's Findings are
// closed in the same transaction, since no later report can reach them (#886). A kind change stands the Device's
// Findings again under the Standing acceptances of its new kind, in its transaction (#887). Each Device keeps the
// pseudonym of the laptop user its login sent, so the HTTP hook knows that laptop's events come through it (#917).
import { randomInt } from "node:crypto";
import type { DeviceKind, DeviceReportBody } from "@warden/contracts";
import { type ColumnType, type Generated, sql, type Transaction } from "kysely";
import type { DeviceFindingsChange, Findings } from "../../findings/index.ts";
import type { CloseLeaversDevices, LinkVerified, LoginLinked } from "../../members.ts";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";
import {
  allowedOrgsOf,
  holdsProfile,
  inTeam,
  type LaptopProfileTables,
  profileWithLangfuseOf,
  type SealedLangfuseTarget,
} from "./laptop-profiles.ts";
import { standingCoversFor } from "./standing-acceptances.ts";
import { hashOfSecret, newTeamSecret, teamOfSecret } from "./team-secret.ts";

/** Guard's Devices tables, added to `withTeam`'s transaction with `$extendTables`, so `schema.ts` stays as it is. */
export type DeviceTables = {
  devices: {
    team_id: string;
    id: Generated<string>;
    user_id: string;
    kind: DeviceKind;
    token_hash: string;
    created_at: Generated<Date>;
    /** Its last heartbeat or accepted report (0033_device_last_seen), or null before the first. */
    last_seen_at: Date | null;
    /**
     * Its latest accepted report's body, as `DeviceReportBody` parsed it, and that report's receipt (#870,
     * 0036_device_latest_report): both null before the first. Written as a JSON string, read back parsed; only
     * `markReported` writes them.
     */
    latest_report: ColumnType<DeviceReportBody | null, never, string>;
    latest_report_at: ColumnType<Date | null, never, Date>;
    /**
     * The pseudonym of the laptop user its login sent (#917, 0038_device_pseudonym), linked or pending, or null when it
     * sent none or the Device predates it; never the user name. Only `coversPseudonym` reads it; an Admin's clear of
     * the person's link sets it null, by the migration's trigger.
     */
    pseudonym: Generated<string | null>;
  };
  device_code_requests: {
    team_id: string;
    device_code_hash: string;
    user_code_hash: string;
    kind: DeviceKind;
    expires_at: Date;
    approved_by: string | null;
    last_polled_at: Date | null;
    /**
     * The pseudonym of the laptop user the login sent (0035_verified_links), or null; never the user name. The
     * Device's issue claims it for the approver.
     */
    pseudonym: Generated<string | null>;
    /**
     * The laptop's earlier Device the login named (#875, 0037_device_replaces), or null: the issue deletes it when it
     * is the approver's own. No foreign key; it may be gone by then.
     */
    replaces_device_id: Generated<string | null>;
  };
};

/** How long a started login lives, in seconds. */
export const DEVICE_CODE_SECONDS = 600;

/** How often the laptop may poll one code, in seconds. */
export const POLL_INTERVAL_SECONDS = 5;

/** The user code's alphabet: capitals and digits with no look-alikes (no 0 or O, no 1, I or L). */
export const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const USER_CODE_LENGTH = 8;

/** A user code, as typed: its characters without hyphens or spaces, in capitals, when it's 8 of the alphabet's. */
const USER_CODE = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);

/** Draws of a user code before giving up on a Team's clashes; with 31^8 codes, a second draw is already rare. */
const USER_CODE_DRAWS = 10;

/** The constraint a write can break that the store answers rather than throws. */
const ONE_USER_CODE = "device_code_requests_one_user_code";

const newUserCode = () =>
  Array.from(
    { length: USER_CODE_LENGTH },
    () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)],
  ).join("");

/** A user code as the person typed it, read as stored, or undefined when it can't be one. */
function readUserCode(typed: string): string | undefined {
  const plain = typed.replace(/[\s-]/g, "").toUpperCase();
  return USER_CODE.test(plain) ? plain : undefined;
}

export type Started =
  { kind: "started"; deviceCode: string; userCode: string } | { kind: "no_such_team" };

export type Approved =
  | "approved"
  | "already_yours"
  | "already_approved"
  | "no_such_code"
  | "not_in_team"
  /** The approver has no Laptop profile in the Team (#809): nothing written. */
  | "no_profile";

export type Polled =
  | { kind: "pending" }
  | { kind: "slow_down"; retryAfter: number }
  | { kind: "no_such_code" }
  /** The approver's Laptop profile was taken away after their approval (#870): the request is deleted, no Device. */
  | { kind: "no_profile" }
  /** `link` says what the issue did with the request's pseudonym: none when it held none. */
  | { kind: "issued"; deviceId: string; deviceToken: string; link: LoginLinked | "none" };

/** A poll's answer, and what it does to the Findings of the Device it replaced, if any (#886). */
type Polling = { polled: Polled; change?: DeviceFindingsChange };

/** A kind change's answer, and its re-stand of the Device's Findings, if the kind changed (#887). */
type KindSetting = { set: "set" | "no_such_device"; change?: DeviceFindingsChange };

/** A Device a token belongs to, and when it was last seen (null before its first heartbeat or accepted report). */
export type Device = {
  team: string;
  id: string;
  userId: string;
  kind: DeviceKind;
  lastSeenAt: Date | null;
};

/** A Device as its report is counted and scanned: its Team and its id. */
export type ReportingDevice = Pick<Device, "team" | "id">;

/**
 * What a Device's report is checked against: its person's allowed orgs and the Device's kind as the checking
 * transaction reads it, or why it can't be checked.
 */
export type ReportAllowance =
  | { kind: "allowed"; orgs: string[]; deviceKind: DeviceKind }
  /** The Device is gone: its person left the Team, and their Devices went with them. */
  | { kind: "no_device" }
  /** The Device's person has no Laptop profile in the Team. */
  | { kind: "no_profile" };

/**
 * A Device's Laptop profile as `GET /device/profile` answers it: its allowed orgs, and on a Company device its
 * profile's Langfuse target, still sealed (null on a Personal device); or why it can't be answered.
 */
export type DeviceProfile =
  | { kind: "allowed"; orgs: string[]; langfuse: SealedLangfuseTarget | null }
  | Exclude<ReportAllowance, { kind: "allowed" }>;

/** A Device as its own `GET /api/v1/device` reads it, or why it can't be answered (as `ReportAllowance` says). */
export type DeviceRead =
  { kind: "device"; device: Device } | Exclude<ReportAllowance, { kind: "allowed" }>;

/** A Device of the Team as a Lead or an Admin lists it (#870): never its token's hash. */
export type TeamDeviceRow = {
  id: string;
  userId: string;
  kind: DeviceKind;
  createdAt: Date;
  lastSeenAt: Date | null;
  latestReport: { receivedAt: Date; report: DeviceReportBody } | null;
};

export interface Devices {
  /**
   * Starts a login for `team` and `kind`, first deleting the Team's expired requests. Its user code is shown
   * `XXXX-XXXX`, drawn again on a clash with one of the Team's live requests. No such Team writes nothing.
   * `pseudonym` is the laptop user's, kept on the request for the issue's link; never the user name. `replaces` is the
   * laptop's earlier Device (a UUID), kept on the request for the issue to delete (#875).
   */
  start(team: string, kind: DeviceKind, pseudonym?: string, replaces?: string): Promise<Started>;
  /**
   * Records `userId` as the approver of the Team's live request with this user code (typed with or without its hyphen,
   * in any case). Approved by them already writes nothing; by another person, it stays theirs.
   */
  approve(team: string, userId: string, userCode: string): Promise<Approved>;
  /**
   * The laptop's poll. Unapproved: pending. Approved: one transaction claims the request's pseudonym for the approver
   * (`linkVerified`), makes the Device, stores its token's hash and that pseudonym (#917, linked or pending), and
   * deletes the request, and this is the only time the token leaves the store. A claim that throws rolls it all back:
   * no Device, the request kept. Sooner than the interval after the last poll: slow down. Expired: deleted. A
   * malformed code is no such code. Approved by a person who no longer holds a Laptop profile (taken away after their
   * approval): the request is deleted, with no Device, token or link (#870).
   * Issued for a request that names the laptop's earlier Device, the same transaction deletes that Device, with its
   * token's hash and latest report, only when it is the approver's (#875); any other id deletes nothing. A poll that
   * doesn't issue deletes no Device. A deleted Device's Open and Accepted Findings are Fixed in that transaction, the
   * approver as their Actor (#886). Every poll runs under the Team's Findings lock, taken first, as a report takes it.
   */
  poll(deviceCode: string): Promise<Polled>;
  /** The Device a Device token belongs to, or undefined; never throws for a malformed token. */
  deviceFor(token: string): Promise<Device | undefined>;
  /**
   * `device` as it is now, for its own `GET /api/v1/device` (#870), read after `reportAllowance` in one transaction: no
   * Device when it's gone, no profile when its person holds none.
   */
  read(device: Pick<Device, "team" | "id" | "userId">): Promise<DeviceRead>;
  /**
   * Sets `device`'s `last_seen_at` to `at`, for its heartbeat (#824), once `reportAllowance` allows it in the same
   * transaction (#870). A Device gone by then (its person left the Team after the token check) writes nothing: no
   * Device; its person holding no Laptop profile writes nothing: no profile.
   */
  seen(
    device: Pick<Device, "team" | "id" | "userId">,
    at: Date,
  ): Promise<"seen" | "no_device" | "no_profile">;
  /**
   * Every Device of `team`, ordered by person, then oldest first, then id (#870). Read through `withTeam`, so no other
   * Team's row is read; a token's hash is never selected.
   */
  list(team: string): Promise<TeamDeviceRow[]>;
  /**
   * Whether `userId` has a Device of their own in `team` (#1535), for Me's Your sessions: any Role, linked or not. Read
   * through `withTeam`; another person's Device never counts.
   */
  hasDevice(team: string, userId: string): Promise<boolean>;
  /**
   * Sets the kind of `team`'s Device `id` (a UUID) (#870), by the Admin `by`. Its Findings are then stood again under
   * the Standing acceptances in force for the new kind, in the same transaction under the Team's Findings lock, with
   * `by` as a reopen's Actor (#887). The kind it already has writes nothing; no such Device in the Team writes nothing.
   */
  setKind(
    team: string,
    id: string,
    kind: DeviceKind,
    by: string,
  ): Promise<"set" | "no_such_device">;
  /**
   * The allowed orgs (lower case) of the Laptop profile `device`'s person holds in its Team, for `GET /device/profile`
   * (#827), read as `reportAllowance` reads them for a report: no Device when it's gone, no profile when they hold none.
   * On a Company device, by the kind read in the same transaction, the profile's Langfuse target too, its key still
   * sealed (#1093), read with the orgs in one statement so the answer's orgs and target are always one profile's; on
   * a Personal device, none is read.
   */
  profile(device: Pick<Device, "team" | "id" | "userId">): Promise<DeviceProfile>;
  /**
   * Whether `pseudonym` (64 hex digits) is a laptop user whose events come through `guard-local hook` in `team`, so the
   * managed HTTP hook stores none (#913): it's linked, verified or typed, to a person there who holds a Laptop profile
   * and has a Device; or nobody in the Team holds it, and a Device there whose person holds a Laptop profile was issued
   * from a login that sent it (#917). A name another person holds stays theirs, a pending claim on it included: a
   * login that sent it never makes the HTTP hook drop their events.
   */
  coversPseudonym(team: string, pseudonym: string): Promise<boolean>;
  /**
   * The leave step's close (`CloseLeaversDevices`, #1063), in its transaction, before it deletes the leavers' rows and
   * their Devices with them: under the Team's Findings lock, taken first, each Open or Accepted Finding on each Device a
   * leaver holds is Fixed, the leaver as its Actor, with a reason naming the Device and that its person left the Team.
   * A poll takes the same lock first, so no Device is issued to a leaver between the read and the delete. The kept
   * Admin's Devices (`keptAdmin`, whose row stays) are deleted under that lock, their Findings closed the same way (#1165);
   * when they hold none, no lock is taken.
   */
  closeLeaversDevices: CloseLeaversDevices;
}

/** Why a leaver's Device can't report again, as a close's history row says it after naming the Device (#1063). */
export const LEFT_THE_TEAM = "its person left the Team";

/**
 * The allowed orgs (lower case) of the Laptop profile `device`'s person holds in the Team `tx` runs as, which its
 * report is checked against (#823), read in the transaction that reconciles the report's Scan. The person's Role row,
 * the Device and their assignment are each locked (`for key share`) until `tx` ends, the Role row first, in the leave
 * step's order, so a leave or a take-away under way is waited for, and one that starts later waits for the Scan: a
 * Finding is never opened on a Device that's gone, or for a person with no profile. The Device's kind is read here
 * too, not taken from the token check: an Admin's kind change can commit while a report waits for the Team's Findings
 * lock, and its Scan must take the kind it has then (#870).
 */
export async function reportAllowance(
  tx: Transaction<Database>,
  device: Pick<Device, "id" | "userId">,
): Promise<ReportAllowance> {
  if (!(await inTeam(tx, device.userId))) return { kind: "no_device" };
  const row = await tx
    .$extendTables<DeviceTables>()
    .selectFrom("devices")
    .select("kind")
    .where("id", "=", device.id)
    .where("user_id", "=", device.userId)
    .forKeyShare()
    .executeTakeFirst();
  if (row === undefined) return { kind: "no_device" };
  const orgs = await allowedOrgsOf(tx, device.userId);
  return orgs === undefined
    ? { kind: "no_profile" }
    : { kind: "allowed", orgs, deviceKind: row.kind };
}

/**
 * Sets `device`'s `last_seen_at` to `at` in the Team `tx` runs as (#824): a report's, inside its Scan's transaction
 * once `reportAllowance` allows it, so a refused or rolled-back report leaves it as it was; or a heartbeat's. It never
 * moves back: a report's `at` is its receipt, fixed before its Scan waits for the Team's Findings lock, so a heartbeat
 * can commit a later time meanwhile. Answers whether a row was written: none when the Device is gone.
 */
export async function markSeen(
  tx: Transaction<Database>,
  device: Pick<Device, "id" | "userId">,
  at: Date,
): Promise<boolean> {
  const updated = await tx
    .$extendTables<DeviceTables>()
    .updateTable("devices")
    .set({ last_seen_at: sql<Date>`greatest(coalesce(last_seen_at, ${at}), ${at})` })
    .where("id", "=", device.id)
    .where("user_id", "=", device.userId)
    .executeTakeFirst();
  return updated.numUpdatedRows > 0n;
}

/**
 * Stores `report` as `device`'s latest, received at `at`, in the Team `tx` runs as (#870): inside its Scan's
 * transaction, beside `markSeen`, once `reportAllowance` allows it, so a refused or rolled-back report changes
 * nothing. Like `last_seen_at`, it never moves back: a report received before the stored one (it waited for the
 * Team's Findings lock while a later one committed) leaves both as they are. One received at the same time replaces it.
 * Each login org is stored lower case, as a profile keeps its allowed orgs and the Scan compares them.
 */
export async function markReported(
  tx: Transaction<Database>,
  device: Pick<Device, "id" | "userId">,
  report: DeviceReportBody,
  at: Date,
): Promise<void> {
  const stored: DeviceReportBody = {
    ...report,
    agents: report.agents.map((agent) => ({
      ...agent,
      login_org: agent.login_org?.toLowerCase() ?? null,
    })),
  };
  await tx
    .$extendTables<DeviceTables>()
    .updateTable("devices")
    .set({ latest_report: JSON.stringify(stored), latest_report_at: at })
    .where("id", "=", device.id)
    .where("user_id", "=", device.userId)
    .where((eb) => eb.or([eb("latest_report_at", "is", null), eb("latest_report_at", "<=", at)]))
    .execute();
}

const requests = (tx: Transaction<Database>) =>
  tx.$extendTables<DeviceTables>().selectFrom("device_code_requests");

/**
 * `now` is the store's clock, in milliseconds: a test moves it past a code's expiry or the poll interval.
 * `linkVerified` writes a login's claim on its laptop user's pseudonym (the members module's, so `pseudonym_links`
 * keeps one writer); a test can make it throw. `findings` closes a replaced Device's Findings and a leaver's, and
 * re-stands a Device whose kind changed (ADR 0005: only Findings writes a Status), and holds the Team's Findings lock
 * for the whole poll or kind change, and in the leave step's transaction from the close on.
 */
export function createDevices({
  withTeam,
  now = Date.now,
  linkVerified,
  findings,
}: {
  withTeam: WithTeam;
  now?: () => number;
  linkVerified: LinkVerified;
  findings: Pick<Findings, "deviceChange" | "deviceChangeIn">;
}): Devices {
  return {
    start: (team, kind, pseudonym, replaces) =>
      withTeam(team, async (tx): Promise<Started> => {
        const exists = await tx.selectFrom("teams").select("id").executeTakeFirst();
        if (exists === undefined) return { kind: "no_such_team" };
        const at = new Date(now());
        const tables = tx.$extendTables<DeviceTables>();
        await tables.deleteFrom("device_code_requests").where("expires_at", "<=", at).execute();
        const deviceCode = newTeamSecret(team);
        for (let draw = 0; draw < USER_CODE_DRAWS; draw++) {
          const userCode = newUserCode();
          // A clash on the user code inserts nothing, and is drawn again; any other conflict throws.
          const inserted = await tables
            .insertInto("device_code_requests")
            .values({
              team_id: team,
              device_code_hash: hashOfSecret(deviceCode),
              user_code_hash: hashOfSecret(userCode),
              kind,
              expires_at: new Date(at.getTime() + DEVICE_CODE_SECONDS * 1000),
              pseudonym: pseudonym ?? null,
              replaces_device_id: replaces ?? null,
            })
            .onConflict((conflict) => conflict.constraint(ONE_USER_CODE).doNothing())
            .returning("team_id")
            .executeTakeFirst();
          if (inserted !== undefined) {
            return {
              kind: "started",
              deviceCode,
              userCode: `${userCode.slice(0, 4)}-${userCode.slice(4)}`,
            };
          }
        }
        throw new Error(`No free user code for a device-code login after ${USER_CODE_DRAWS} draws`);
      }),

    async approve(team, userId, typed) {
      const userCode = readUserCode(typed);
      if (userCode === undefined) return "no_such_code";
      return withTeam(team, async (tx): Promise<Approved> => {
        // The approver's Role row first, locked as the leave step's delete locks it first, so a leave under way is
        // waited for, never deadlocked with. A leaver's session token can still hold the Team: they're not in it.
        if (!(await inTeam(tx, userId))) return "not_in_team";
        // Locked, so two approvals at once take turns: the second sees the first's approver.
        const request = await requests(tx)
          .select(["device_code_hash", "expires_at", "approved_by"])
          .where("user_code_hash", "=", hashOfSecret(userCode))
          .forUpdate()
          .executeTakeFirst();
        if (request === undefined || request.expires_at.getTime() <= now()) return "no_such_code";
        // A Laptop profile says what the laptop's Guard Local does (#809): without one, nothing is approved, a code
        // already theirs included. It's held until the approval is written; a take-away under way is waited for (besides
        // the Team's Findings lock, which this never takes, it locks nothing this holds, so this can't deadlock with it).
        if (!(await holdsProfile(tx, userId))) return "no_profile";
        if (request.approved_by === userId) return "already_yours";
        if (request.approved_by !== null) return "already_approved";
        await tx
          .$extendTables<DeviceTables>()
          .updateTable("device_code_requests")
          .set({ approved_by: userId })
          .where("device_code_hash", "=", request.device_code_hash)
          .execute();
        return "approved";
      });
    },

    async poll(deviceCode) {
      const team = teamOfSecret(deviceCode);
      if (team === undefined) return { kind: "no_such_code" };
      // The Team's Findings lock first, before the Role row, the request and the Device: the order a report takes them
      // in, so a report on the Device this poll replaces is waited for, never deadlocked with (#886).
      const { polled } = await findings.deviceChange(team, async (tx): Promise<Polling> => {
        const tables = tx.$extendTables<DeviceTables>();
        const hash = hashOfSecret(deviceCode);
        // The approver's member row is locked before the request, in the leave step's order: its delete locks the
        // member row, then its cascade reaches the request. Taken the other way round, a poll and a leave deadlock.
        // `for share`, the mode `linkVerified` takes it in below, so that never upgrades a lock (#848 review).
        const seen = await requests(tx)
          .select("approved_by")
          .where("device_code_hash", "=", hash)
          .executeTakeFirst();
        if (seen === undefined) return { polled: { kind: "no_such_code" } };
        if (seen.approved_by !== null) {
          const approver = await tx
            .selectFrom("team_members")
            .select("user_id")
            .where("user_id", "=", seen.approved_by)
            .forShare()
            .executeTakeFirst();
          // They left while this poll waited: the cascade took the request with them.
          if (approver === undefined) return { polled: { kind: "no_such_code" } };
        }
        // Locked, so two polls at once take turns: the second finds the request gone, or polled just now.
        const request = await requests(tx)
          .selectAll()
          .where("device_code_hash", "=", hash)
          .forUpdate()
          .executeTakeFirst();
        if (request === undefined) return { polled: { kind: "no_such_code" } };
        const at = now();
        const byCode = tables
          .deleteFrom("device_code_requests")
          .where("device_code_hash", "=", hash);
        if (request.expires_at.getTime() <= at) {
          await byCode.execute();
          return { polled: { kind: "no_such_code" } };
        }
        const nextPoll =
          (request.last_polled_at?.getTime() ?? -Infinity) + POLL_INTERVAL_SECONDS * 1000;
        if (at < nextPoll) {
          return {
            polled: { kind: "slow_down", retryAfter: Math.ceil((nextPoll - at) / 1000) },
          };
        }
        // Approved since the first read, its approver's row isn't locked: still pending to this poll, issued at the next.
        if (request.approved_by === null || request.approved_by !== seen.approved_by) {
          await tables
            .updateTable("device_code_requests")
            .set({ last_polled_at: new Date(at) })
            .where("device_code_hash", "=", hash)
            .execute();
          return { polled: { kind: "pending" } };
        }
        // The approver's profile, checked once their Role row and the request are locked, as `approve` checks it: taken
        // away since their approval, the code is used up with nothing issued (#870). Held until the Device is written; a
        // take-away takes the Team's Findings lock first too (#886), so it ran before this poll or waits for it.
        if (!(await holdsProfile(tx, request.approved_by))) {
          await byCode.execute();
          return { polled: { kind: "no_profile" } };
        }
        // The claim on the login's pseudonym before any Device row is written: an Admin's clear deletes the link, then
        // its trigger forgets the name on the person's Devices (0038_device_pseudonym), so taken the other way round, a
        // clear and a poll that replaces a Device deadlock (#917).
        const link =
          request.pseudonym === null
            ? "none"
            : await linkVerified(tx, {
                team,
                userId: request.approved_by,
                pseudonym: request.pseudonym,
              });
        // The laptop's earlier Device, only when it's the approver's own: another person's stays theirs, and another
        // Team's is hidden by row-level security. Its token's hash goes with it, so the old token answers bad token.
        // After the Role row and the request, in `reportAllowance`'s order (Role row, then Device), so a report on it
        // under way is waited for, never deadlocked with; a report that comes after finds no Device (#875).
        const replaced =
          request.replaces_device_id === null
            ? undefined
            : await tables
                .deleteFrom("devices")
                .where("id", "=", request.replaces_device_id)
                .where("user_id", "=", request.approved_by)
                .returning("id")
                .executeTakeFirst();
        const deviceToken = newTeamSecret(team);
        const { id } = await tables
          .insertInto("devices")
          .values({
            team_id: team,
            user_id: request.approved_by,
            kind: request.kind,
            token_hash: hashOfSecret(deviceToken),
            created_at: new Date(at),
            // Kept whatever the claim came to, so the HTTP hook knows this laptop's user (#917).
            pseudonym: request.pseudonym,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await byCode.execute();
        const polled: Polled = { kind: "issued", deviceId: id, deviceToken, link };
        if (replaced === undefined) return { polled };
        // No later report can reach the replaced Device: its Findings close, the approver as their Actor (#886).
        const close = {
          devices: [replaced.id],
          by: request.approved_by,
          because: `a later login replaced it with Device ${id}`,
        };
        return { polled, change: { close } };
      });
      return polled;
    },

    async deviceFor(token) {
      const team = teamOfSecret(token);
      if (team === undefined) return undefined;
      const row = await withTeam(team, (tx) =>
        tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select(["id", "user_id", "kind", "last_seen_at"])
          .where("token_hash", "=", hashOfSecret(token))
          .executeTakeFirst(),
      );
      return row === undefined
        ? undefined
        : {
            team,
            id: row.id,
            userId: row.user_id,
            kind: row.kind,
            lastSeenAt: row.last_seen_at,
          };
    },

    read: (device) =>
      withTeam(device.team, async (tx): Promise<DeviceRead> => {
        const allowance = await reportAllowance(tx, device);
        if (allowance.kind !== "allowed") return allowance;
        // Locked by reportAllowance, so it's still there.
        const row = await tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select(["kind", "last_seen_at"])
          .where("id", "=", device.id)
          .executeTakeFirstOrThrow();
        return {
          kind: "device",
          device: { ...device, kind: row.kind, lastSeenAt: row.last_seen_at },
        };
      }),

    seen: (device, at) =>
      withTeam(device.team, async (tx) => {
        const allowance = await reportAllowance(tx, device);
        if (allowance.kind !== "allowed") return allowance.kind;
        return (await markSeen(tx, device, at)) ? "seen" : "no_device";
      }),

    profile: (device) =>
      withTeam(device.team, async (tx): Promise<DeviceProfile> => {
        const allowance = await reportAllowance(tx, device);
        if (allowance.kind !== "allowed") return allowance;
        // Only a Company device's target is read: a Personal device's key never leaves the database (#1093).
        if (allowance.deviceKind !== "company") {
          return { kind: "allowed", orgs: allowance.orgs, langfuse: null };
        }
        // Its orgs are read again with the target, in one statement, so both are one profile's: reportAllowance's
        // read came a statement earlier, and the profile may have changed since. Locked, so the assignment is there.
        const read = await profileWithLangfuseOf(tx, device.userId);
        return read === undefined
          ? { kind: "no_profile" }
          : { kind: "allowed", orgs: read.orgs, langfuse: read.langfuse };
      }),

    coversPseudonym: (team, pseudonym) =>
      withTeam(team, async (tx) => {
        const holder = await tx
          .selectFrom("pseudonym_links")
          .select("user_id")
          .where("pseudonym", "=", pseudonym)
          .executeTakeFirst();
        // A Device of a person who holds a Laptop profile.
        const profiled = tx
          .$extendTables<DeviceTables & LaptopProfileTables>()
          .selectFrom("devices as device")
          .innerJoin(
            "laptop_profile_assignments as assignment",
            "assignment.user_id",
            "device.user_id",
          )
          .select("device.id");
        // A held name stays its holder's: only their own Device covers it, never one whose login merely sent it.
        const row = await (
          holder === undefined
            ? profiled.where("device.pseudonym", "=", pseudonym)
            : profiled.where("device.user_id", "=", holder.user_id)
        )
          .limit(1)
          .executeTakeFirst();
        return row !== undefined;
      }),

    list: (team) =>
      withTeam(team, async (tx) => {
        const rows = await tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select([
            "id",
            "user_id",
            "kind",
            "created_at",
            "last_seen_at",
            "latest_report",
            "latest_report_at",
          ])
          .orderBy("user_id")
          .orderBy("created_at")
          .orderBy("id")
          .execute();
        return rows.map((row): TeamDeviceRow => ({
          id: row.id,
          userId: row.user_id,
          kind: row.kind,
          createdAt: row.created_at,
          lastSeenAt: row.last_seen_at,
          latestReport:
            row.latest_report === null || row.latest_report_at === null
              ? null
              : { receivedAt: row.latest_report_at, report: row.latest_report },
        }));
      }),

    hasDevice: (team, userId) =>
      withTeam(team, async (tx) => {
        const row = await tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select("id")
          .where("user_id", "=", userId)
          .limit(1)
          .executeTakeFirst();
        return row !== undefined;
      }),

    async setKind(team, id, kind, by) {
      // The Team's Findings lock first, then the Device: a report's order, so one under way is waited for (#887).
      const { set } = await findings.deviceChange(team, async (tx): Promise<KindSetting> => {
        const tables = tx.$extendTables<DeviceTables>();
        // Locked before it's written, so a Standing acceptance set under way reads it before or after, never between.
        // `for no key update`: the kind is no key, so a heartbeat's `for key share` needn't wait for the re-stand.
        const device = await tables
          .selectFrom("devices")
          .select(["user_id", "kind"])
          .where("id", "=", id)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (device === undefined) return { set: "no_such_device" };
        if (device.kind === kind) return { set: "set" };
        await tables.updateTable("devices").set({ kind }).where("id", "=", id).execute();
        const covers = await standingCoversFor(
          tx,
          { id, userId: device.user_id, kind },
          new Date(now()),
        );
        const restand = [{ device: id, covers, by, because: `its kind was changed to ${kind}` }];
        return { set: "set", change: { restand } };
      });
      return set;
    },

    async closeLeaversDevices(tx, team, leavers, keptAdmin) {
      // One close per leaver, as each names its own Actor. The first takes the Findings lock before any Device is read.
      for (const leaver of leavers) {
        await findings.deviceChangeIn(tx, team, async (locked) => {
          const devices = await locked
            .$extendTables<DeviceTables>()
            .selectFrom("devices")
            .select("id")
            .where("user_id", "=", leaver)
            .orderBy("id")
            .execute();
          const close = {
            devices: devices.map((row) => row.id),
            by: leaver,
            because: LEFT_THE_TEAM,
          };
          return { change: { close } };
        });
      }
      if (keptAdmin === undefined) return;
      // The kept Admin's row stays, so no cascade takes their Devices: they're deleted here, as a replace deletes one,
      // and their Findings closed in their name (#1165). The step keeps them at every People read until another Admin
      // is made, so it first looks without the Findings lock: once their Devices are gone, it takes none.
      const holds = await tx
        .$extendTables<DeviceTables>()
        .selectFrom("devices")
        .select("id")
        .where("user_id", "=", keptAdmin)
        .limit(1)
        .executeTakeFirst();
      if (holds === undefined) return;
      await findings.deviceChangeIn(tx, team, async (locked) => {
        const deleted = await locked
          .$extendTables<DeviceTables>()
          .deleteFrom("devices")
          .where("user_id", "=", keptAdmin)
          .returning("id")
          .execute();
        // Sorted here, as the leaver close above sorts in SQL: Postgres can't order a DELETE's RETURNING.
        const close = {
          devices: deleted.map((row) => row.id).sort(),
          by: keptAdmin,
          because: LEFT_THE_TEAM,
        };
        return { change: { close } };
      });
    },
  };
}
