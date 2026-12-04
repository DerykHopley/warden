// Device-code login's routes (Guard Local spec #562, story 6; #790), mounted by the app through `moduleRoutes` (ADR
// 0005). On the Device API (ADR 0010): the start (`POST /api/v1/device-codes`) and the poll (`POST
// /api/v1/device-codes/token`) take no token; `GET /api/v1/device` is the first route behind the Device token check,
// which `createRequireDevice` makes and later routes reuse, as `POST /api/v1/device/reports` does (#823): a Device's
// report, reconciled as one Guard Scan of it. `POST /api/v1/device/heartbeat` (#824) only sets the Device's
// `last_seen_at`, which an accepted report sets too. `GET /api/v1/device/profile` (#827) answers the allowed orgs of
// the Laptop profile the Device's person holds, so a Personal device reports only the agents in them, and on a Company
// device only, the profile's Langfuse host and Application key (#1093). Every route
// behind the token answers 403 `no_laptop_profile` while the Device's person holds no profile, and an accepted report
// is stored as the Device's latest (#870). On the dashboard
// API: a signed-in person, at any Role, approves a user code for their own Team (`POST /api/me/device-codes/approve`).
// Every refusal is a `DeviceApiError`. The app's request line, which holds no body, is the only line these write but
// one: an Application key that won't open, logged by its profile's id alone. No code, token or key is logged.
import {
  DEVICE_CODE_BODY_LIMIT_BYTES,
  DEVICE_REPORT_BODY_LIMIT_BYTES,
  type DeviceApiError,
  type DeviceBody,
  DeviceCodeApproveBody,
  DeviceCodePollBody,
  DeviceCodeStartBody,
  type DeviceCodeStarted,
  type DeviceLangfuseTarget,
  type DeviceProfileBody,
  DeviceReportBody,
  type DeviceTokenIssued,
  type NoTeamBody,
} from "@warden/contracts";
import type { Context } from "hono";
import type { AppEnv, MountRoutes } from "../../app.ts";
import { boundedBody, TOO_LARGE } from "../../bounded-body.ts";
import type { Findings } from "../../findings/index.ts";
import type { Logger } from "../../log.ts";
import { MEMBERSHIP_CHECK_SECONDS, type Members } from "../../members.ts";
import { refusedBody } from "../../refused-body.ts";
import { createSignInLimit, requestAddress } from "../../sign-in-limit.ts";
import { createDeviceLimits, DEVICE_TOKEN_REFUSALS_PER_MINUTE } from "./device-limits.ts";
import { deviceReportCoverage, deviceReportObservations } from "./device-report.ts";
import {
  DEVICE_CODE_SECONDS,
  type Device,
  type Devices,
  markReported,
  markSeen,
  POLL_INTERVAL_SECONDS,
  type ReportAllowance,
  reportAllowance,
} from "./devices.ts";
import type { SealedLangfuseTarget } from "./laptop-profiles.ts";
import { openApplicationKey } from "./profile-secrets.ts";
import { ACCEPTED_RELEASE_HASHES, type AcceptedReleaseHashes } from "./release-hashes.ts";
import { standingCoversFor } from "./standing-acceptances.ts";

/**
 * A Company device's Langfuse target as its profile answer carries it: the host and the Application key, opened under
 * the profile secrets key. Null with no key set; null, and one line naming only the profile, when the key won't open
 * (another key sealed it, or its bytes are spoilt), so the allowed orgs are still answered (#1093).
 */
function openedTarget(
  target: SealedLangfuseTarget | null,
  team: string,
  profileSecretsKey: Buffer | undefined,
  logger: Logger,
): DeviceLangfuseTarget | null {
  if (target === null || profileSecretsKey === undefined) return null;
  try {
    const pair = openApplicationKey(
      profileSecretsKey,
      { team, profile: target.profileId },
      target.sealedKey,
    );
    return { host: target.host, public_key: pair.publicKey, secret_key: pair.secretKey };
  } catch {
    // Neither the error nor anything of the profile but its id: the line must never carry the key or the host.
    logger.warn(
      "A Laptop profile's Application key would not open; its Device got no Langfuse target",
      {
        profile: target.profileId,
      },
    );
    return null;
  }
}

type RefusalStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503;

/** The 403 every route behind the Device token gives when the Device's person holds no Laptop profile. */
export const NO_LAPTOP_PROFILE =
  "This Device's person has no Laptop profile in the Team. Ask your Admin to give you one on People.";

const refuse = (c: Context<AppEnv>, status: RefusalStatus, error: string, code?: string) =>
  c.json({ error, ...(code === undefined ? {} : { code }) } satisfies DeviceApiError, status);

/** The 401 for a token that isn't a live Device's: unknown, or its Device gone since (a leave). */
export const badToken = (c: Context<AppEnv>) =>
  refuse(c, 401, "Not a valid Device token", "bad_token");

/** The 403 `no_laptop_profile` for a Device whose person holds no Laptop profile. */
export const noLaptopProfile = (c: Context<AppEnv>) =>
  refuse(c, 403, NO_LAPTOP_PROFILE, "no_laptop_profile");

/**
 * The 503 `membership_unchecked` while Clerk can't say whether the person is still in the Team (#1160), with a
 * Retry-After of one kept answer's life: nothing is served or stored.
 */
const membershipUnchecked = (c: Context<AppEnv>) => {
  c.header("Retry-After", String(MEMBERSHIP_CHECK_SECONDS));
  return refuse(
    c,
    503,
    "Warden couldn't check with Clerk that you're still in the Team. Try again in a minute.",
    "membership_unchecked",
  );
};

/** A 429 `DeviceApiError` with its Retry-After. */
function held(c: Context<AppEnv>, retryAfter: number, error: string, code = "rate_limited") {
  c.header("Retry-After", String(retryAfter));
  return refuse(c, 429, error, code);
}

/**
 * The request's body as JSON, read within `limit` bytes (device-code login's, unless given); undefined when it isn't
 * JSON, which a schema refuses like a missing field; `TOO_LARGE` past the limit.
 */
async function jsonBody(
  c: Context<AppEnv>,
  limit = DEVICE_CODE_BODY_LIMIT_BYTES,
): Promise<unknown> {
  const text = await boundedBody(c, limit);
  if (text === TOO_LARGE) return TOO_LARGE;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const tooLarge = (c: Context<AppEnv>, limit = DEVICE_CODE_BODY_LIMIT_BYTES) =>
  refuse(c, 413, `The body is over ${limit / 1024} KiB`);

/** The Device a request's bearer token belongs to, or the answer that refuses it. */
export type RequireDevice = (c: Context<AppEnv>) => Promise<Device | Response>;

/**
 * The token check for a Device API route that needs the Device token: the Device the request's bearer token belongs
 * to, or the 401 `bad_token` that refuses it. Only the Authorization header is read, never a query string. Refused
 * tokens are counted per address, as hook tokens are: past `DEVICE_TOKEN_REFUSALS_PER_MINUTE`, the address is held
 * back with a 429 before its token reaches the database. Every route behind the token shares one check.
 *
 * A found token's person is then checked against Clerk (`stillInTeam`, #1160), before the route does any work and
 * outside any transaction: someone who has left gets the same 401 `bad_token` (and their check runs the leave step,
 * so the Device goes), and while Clerk can't be read with no answer kept, a 503 `membership_unchecked`.
 */
export function createRequireDevice({
  devices,
  members,
  behindCloudRun,
  now = Date.now,
}: {
  devices: Pick<Devices, "deviceFor">;
  members: Pick<Members, "stillInTeam">;
  behindCloudRun: boolean;
  now?: () => number;
}): RequireDevice {
  const refusedTokens = createSignInLimit({
    max: DEVICE_TOKEN_REFUSALS_PER_MINUTE,
    windowMs: 60_000,
    now,
  });
  return async (c) => {
    const checked = await refusedTokens.check(
      requestAddress(c, behindCloudRun),
      c.req.header("Authorization"),
      (token) => devices.deviceFor(token),
    );
    if ("heldFor" in checked) return held(c, checked.heldFor, "Too many refused Device tokens");
    if ("refused" in checked) return badToken(c);
    const device = checked.found;
    switch (await members.stillInTeam(device.team, device.userId)) {
      case "in_team":
        return device;
      case "left":
        return badToken(c);
      case "unreadable":
        return membershipUnchecked(c);
    }
  };
}

/** Thrown inside a report's Scan to roll it back: its Device is gone (a leave), or its person has no Laptop profile. */
class ReportRefused extends Error {
  readonly reason: Exclude<ReportAllowance["kind"], "allowed">;
  constructor(reason: Exclude<ReportAllowance["kind"], "allowed">) {
    super(`report refused: ${reason}`);
    this.reason = reason;
  }
}

/** Runs `call`, taking back the count `uncount` gives back when it throws: a store that failed refused nothing. */
async function uncountingOnThrow<T>(call: () => Promise<T>, uncount: () => void): Promise<T> {
  try {
    return await call();
  } catch (error) {
    uncount();
    throw error;
  }
}

export function deviceRoutes({
  devices,
  members,
  findings,
  behindCloudRun,
  now = Date.now,
  acceptedHashes = ACCEPTED_RELEASE_HASHES,
  pseudonymOf,
  profileSecretsKey,
  logger,
  requireDevice = createRequireDevice({ devices, members, behindCloudRun, now }),
}: {
  devices: Devices;
  /** Whether a token's person, or a code's approver, is still in the Team's Clerk Organization (#1160). */
  members: Pick<Members, "stillInTeam">;
  /**
   * WARDEN_PROFILE_SECRETS_KEY's 32 bytes, which open a Company device's Application key for its profile answer, or
   * undefined when this server has none: the answer then carries no Langfuse target (#1093).
   */
  profileSecretsKey: Buffer | undefined;
  /** Where the profile route says a key wouldn't open, naming only the profile. */
  logger: Logger;
  /**
   * The Device token check, shared with every other route behind the token (`POST /api/v1/device/events` is mounted
   * by `hookEventRoutes`), so an address's refused tokens are counted once. Left out, the routes make their own.
   */
  requireDevice?: RequireDevice;
  /**
   * The pseudonym a laptop user name gives in a Team, as `AppDeps.pseudonymOf` gives it (`pseudonymOfUserName`), or
   * undefined with no pseudonym key: a login's start then keeps none, and still goes on (#804).
   */
  pseudonymOf: ((team: string, userName: string) => string | undefined) | undefined;
  /** Where a report's Scan is reconciled. */
  findings: Pick<Findings, "scanLocked">;
  behindCloudRun: boolean;
  /**
   * The routes' clock, in milliseconds: the limits', a report's time of receipt and a heartbeat's. A test moves it.
   */
  now?: () => number;
  /** Each component's accepted release hashes, which a report's are checked against. A test gives its own. */
  acceptedHashes?: AcceptedReleaseHashes;
}): MountRoutes {
  const limits = createDeviceLimits({ now });

  return (app, requireRole) => {
    app.post("/api/v1/device-codes", async (c) => {
      const fromAddress = limits.startFrom(requestAddress(c, behindCloudRun));
      if (fromAddress !== undefined)
        return held(c, fromAddress, "Too many starts from this address");
      const body = await jsonBody(c);
      if (body === TOO_LARGE) return tooLarge(c);
      const parsed = DeviceCodeStartBody.safeParse(body);
      if (!parsed.success) return refuse(c, 400, refusedBody(parsed.error));
      const { team, kind, user_name: userName, replaces_device_id: replaces } = parsed.data;
      const forTeam = limits.startFor(team);
      if (forTeam !== undefined) return held(c, forTeam, "Too many starts for this Team");
      // Only the pseudonym goes on: the user name is never stored or logged. None without a key or a name that gives one.
      const pseudonym = userName === undefined ? undefined : pseudonymOf?.(team, userName);
      // The laptop's earlier Device is kept on the request; only the issue acts on it, and only for the approver's own.
      const started = await uncountingOnThrow(
        () => devices.start(team, kind, pseudonym, replaces),
        () => limits.takeBackStart(team),
      );
      if (started.kind === "no_such_team") {
        limits.takeBackStart(team);
        return refuse(c, 404, "No such Team", "no_such_team");
      }
      return c.json(
        {
          device_code: started.deviceCode,
          user_code: started.userCode,
          expires_in: DEVICE_CODE_SECONDS,
          interval: POLL_INTERVAL_SECONDS,
        } satisfies DeviceCodeStarted,
        201,
      );
    });

    app.post("/api/v1/device-codes/token", async (c) => {
      const fromAddress = limits.pollFrom(requestAddress(c, behindCloudRun));
      if (fromAddress !== undefined)
        return held(c, fromAddress, "Too many polls from this address");
      const body = await jsonBody(c);
      if (body === TOO_LARGE) return tooLarge(c);
      const parsed = DeviceCodePollBody.safeParse(body);
      if (!parsed.success) return refuse(c, 400, refusedBody(parsed.error));
      const polled = await devices.poll(parsed.data.device_code);
      switch (polled.kind) {
        case "pending":
          return c.body(null, 202);
        case "slow_down":
          return held(c, polled.retryAfter, "Polled sooner than the interval", "slow_down");
        case "no_such_code":
          return refuse(
            c,
            404,
            "No such device code: it's unknown, expired or used",
            "no_such_code",
          );
        case "no_profile":
          return refuse(
            c,
            403,
            "Your Laptop profile was taken away before this laptop was linked. Ask your Admin to give you one on People, then run `guard-local login` again.",
            "no_laptop_profile",
          );
        case "issued":
          return c.json(
            {
              device_id: polled.deviceId,
              device_token: polled.deviceToken,
              link: polled.link,
            } satisfies DeviceTokenIssued,
            201,
          );
      }
    });

    // Read again with its person's profile in one transaction (#870), so an Admin's kind change is answered at once.
    app.get("/api/v1/device", async (c) => {
      const token = await requireDevice(c);
      if (token instanceof Response) return token;
      const read = await devices.read(token);
      switch (read.kind) {
        case "no_device":
          return badToken(c);
        case "no_profile":
          return refuse(c, 403, NO_LAPTOP_PROFILE, "no_laptop_profile");
        case "device":
          // Reading the Device isn't seeing it: only a heartbeat or an accepted report sets last_seen_at.
          return c.json({
            device_id: read.device.id,
            kind: read.device.kind,
            last_seen_at: read.device.lastSeenAt?.toISOString() ?? null,
          } satisfies DeviceBody);
      }
    });

    // The profile is always the token's person's, read in the token's Team. Reading it isn't being seen. A Company
    // device's answer carries the Application key, so no answer is kept by a cache on the way (#1093).
    app.get("/api/v1/device/profile", async (c) => {
      const device = await requireDevice(c);
      if (device instanceof Response) return device;
      const profile = await devices.profile(device);
      switch (profile.kind) {
        case "no_device":
          return badToken(c);
        case "no_profile":
          return refuse(c, 403, NO_LAPTOP_PROFILE, "no_laptop_profile");
        case "allowed":
          c.header("Cache-Control", "no-store");
          return c.json({
            allowed_orgs: profile.orgs,
            langfuse: openedTarget(profile.langfuse, device.team, profileSecretsKey, logger),
          } satisfies DeviceProfileBody);
      }
    });

    // The Device is always the token's. A heartbeat counts against its limits once its token is good; only a store
    // call that throws takes the count back. Its body, if any, is never read.
    app.post("/api/v1/device/heartbeat", async (c) => {
      const device = await requireDevice(c);
      if (device instanceof Response) return device;
      const wait = limits.heartbeat(device);
      if (wait !== undefined)
        return held(c, wait, "Too many heartbeats from this Device or its Team");
      const seen = await uncountingOnThrow(
        () => devices.seen(device, new Date(now())),
        () => limits.takeBackHeartbeat(device),
      );
      switch (seen) {
        // Gone since the token check: its person left the Team, and their Devices went with them.
        case "no_device":
          return badToken(c);
        case "no_profile":
          return refuse(c, 403, NO_LAPTOP_PROFILE, "no_laptop_profile");
        case "seen":
          return c.body(null, 204);
      }
    });

    // The Team, the Device and its person are always the token's, never the body's. A report counts against the limits
    // once its token is good, whatever its body; only a store call that throws takes the count back. A report refused
    // inside the Scan (a leave or a take-away that just landed) keeps its count, as a refused body does.
    app.post("/api/v1/device/reports", async (c) => {
      const device = await requireDevice(c);
      if (device instanceof Response) return device;
      const wait = limits.report(device);
      if (wait !== undefined) return held(c, wait, "Too many reports from this Device or its Team");
      const receivedAt = new Date(now()).toISOString();
      const body = await jsonBody(c, DEVICE_REPORT_BODY_LIMIT_BYTES);
      if (body === TOO_LARGE) return tooLarge(c, DEVICE_REPORT_BODY_LIMIT_BYTES);
      const parsed = DeviceReportBody.safeParse(body);
      if (!parsed.success) return refuse(c, 400, refusedBody(parsed.error));
      // The Device and its person's Laptop profile are read inside the Scan's transaction, locked as a leave or a
      // take-away locks them, so neither lands between the check and the Scan: a refused report writes no Scan.
      const report = parsed.data;
      try {
        await findings.scanLocked(deviceReportCoverage(device, receivedAt), async (scan, tx) => {
          const allowance = await reportAllowance(tx, device);
          if (allowance.kind !== "allowed") throw new ReportRefused(allowance.kind);
          // The Device is locked by reportAllowance, so it's still there: a Scan that rolls back undoes these too. The
          // report is stored as its latest unless a later one already is (#870).
          await markSeen(tx, device, new Date(receivedAt));
          await markReported(tx, device, report, new Date(receivedAt));
          // The Standing acceptances in force for this Device at the report's receipt (#837): a Finding the Scan opens,
          // or sees again after it was Fixed, under one of their Rules is Accepted. Its kind is the one this
          // transaction read, never the token check's, which an Admin's kind change may have passed since (#870).
          const covered = { ...device, kind: allowance.deviceKind };
          for (const cover of await standingCoversFor(tx, covered, new Date(receivedAt))) {
            scan.standing(cover);
          }
          const observations = deviceReportObservations(
            device,
            report,
            allowance.orgs,
            acceptedHashes,
          );
          for (const seen of observations) scan.saw(seen);
        });
      } catch (error) {
        if (!(error instanceof ReportRefused)) {
          limits.takeBackReport(device);
          throw error;
        }
        if (error.reason === "no_device") return badToken(c);
        return refuse(c, 403, NO_LAPTOP_PROFILE, "no_laptop_profile");
      }
      return c.body(null, 204);
    });

    // The Team and the approver are always the session's, never the body's. A session token can still carry an
    // Organization its person has left, so Clerk is asked, afresh and kept for nothing (#1160): a leaver gets `no_team`,
    // as `not_in_team` does, and their check runs the leave step; while Clerk can't be read, a 503. Either way the code
    // stays unapproved, and neither counts as a wrong code. Not kept, so the Device it issues is asked about again at its
    // token's first use. Clerk is asked only after the wrong-code limit and the body are checked, and at most
    // `APPROVAL_CHECKS_PER_MINUTE` times a minute for one person, so no loop of approvals uses up the Backend API key.
    app.post("/api/me/device-codes/approve", requireRole("member"), async (c) => {
      const userId = c.get("session").userId;
      const wait = limits.countRefusal(userId);
      if (wait !== undefined) return held(c, wait, "Too many approvals of codes that don't match");
      const body = await jsonBody(c);
      if (body === TOO_LARGE) {
        limits.uncountRefusal(userId);
        return tooLarge(c);
      }
      const parsed = DeviceCodeApproveBody.safeParse(body);
      if (!parsed.success) {
        limits.uncountRefusal(userId);
        return refuse(c, 400, "Send JSON with the code your laptop shows as userCode");
      }
      const checkWait = limits.approvalCheck(userId);
      if (checkWait !== undefined) {
        limits.uncountRefusal(userId);
        return held(c, checkWait, "Too many approvals in a minute");
      }
      const membership = await uncountingOnThrow(
        () => members.stillInTeam(c.get("team"), userId, { fresh: true }),
        () => limits.uncountRefusal(userId),
      );
      if (membership !== "in_team") {
        limits.uncountRefusal(userId);
        if (membership === "unreadable") return membershipUnchecked(c);
        return c.json({ error: "Choose a Team first", code: "no_team" } satisfies NoTeamBody, 403);
      }
      const approved = await uncountingOnThrow(
        () => devices.approve(c.get("team"), userId, parsed.data.userCode),
        () => limits.uncountRefusal(userId),
      );
      // Only a code that matches nothing live counts toward the limit.
      if (approved !== "no_such_code") limits.uncountRefusal(userId);
      switch (approved) {
        case "approved":
        case "already_yours":
          return c.body(null, 204);
        case "already_approved":
          return refuse(c, 409, "Someone else has approved this code", "already_approved");
        case "no_such_code":
          return refuse(
            c,
            404,
            "No such code in your Team: check it, or start the login again",
            "no_such_code",
          );
        case "not_in_team":
          return c.json(
            { error: "Choose a Team first", code: "no_team" } satisfies NoTeamBody,
            403,
          );
        case "no_profile":
          return refuse(
            c,
            403,
            "You don't have a Laptop profile in this Team. Ask your Admin to give you one on People, then approve the code again.",
            "no_laptop_profile",
          );
      }
    });
  };
}
