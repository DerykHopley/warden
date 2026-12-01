// Device-code login's routes (Guard Local spec #562, story 6; #790), mounted by the app through `moduleRoutes` (ADR
// 0005). On the Device API (ADR 0010): the start (`POST /api/v1/device-codes`) and the poll (`POST
// /api/v1/device-codes/token`) take no token; `GET /api/v1/device` is the first route behind the Device token check,
// `requireDevice`, which later routes reuse. On the dashboard API: a signed-in person, at any Role, approves a user code
// for their own Team (`POST /api/me/device-codes/approve`). Every refusal is a `DeviceApiError`. The app's request line
// is the only line these write, and it holds no body, so no code or token is logged.
import {
  type DeviceApiError,
  type DeviceBody,
  DeviceCodeApproveBody,
  DeviceCodePollBody,
  DeviceCodeStartBody,
  type DeviceCodeStarted,
  type DeviceTokenIssued,
  type NoTeamBody,
} from "@warden/contracts";
import type { Context } from "hono";
import type { AppEnv, MountRoutes } from "../../app.ts";
import { refusedBody } from "../../refused-body.ts";
import { requestAddress } from "../../sign-in-limit.ts";
import { createDeviceLimits } from "./device-limits.ts";
import {
  DEVICE_CODE_SECONDS,
  type Device,
  type Devices,
  POLL_INTERVAL_SECONDS,
} from "./devices.ts";

/** The bearer token in an Authorization header. */
const BEARER = /^Bearer (\S+)$/i;

type RefusalStatus = 400 | 401 | 403 | 404 | 409 | 429;

const refuse = (c: Context<AppEnv>, status: RefusalStatus, error: string, code?: string) =>
  c.json({ error, ...(code === undefined ? {} : { code }) } satisfies DeviceApiError, status);

/** A 429 `DeviceApiError` with its Retry-After. */
function held(c: Context<AppEnv>, retryAfter: number, error: string, code = "rate_limited") {
  c.header("Retry-After", String(retryAfter));
  return refuse(c, 429, error, code);
}

/** The request's body as JSON, or undefined when it isn't JSON, which a schema refuses like a missing field. */
const jsonBody = (c: Context<AppEnv>) => c.req.json().catch(() => undefined) as Promise<unknown>;

/**
 * The token check for a Device API route that needs the Device token: the Device the request's bearer token belongs
 * to, or the 401 `bad_token` that refuses it. Only the Authorization header is read, never a query string.
 */
export async function requireDevice(
  c: Context<AppEnv>,
  devices: Pick<Devices, "deviceFor">,
): Promise<Device | Response> {
  const token = BEARER.exec(c.req.header("Authorization") ?? "")?.[1];
  const device = token === undefined ? undefined : await devices.deviceFor(token);
  return device ?? refuse(c, 401, "Not a valid Device token", "bad_token");
}

export function deviceRoutes({
  devices,
  behindCloudRun,
  now = Date.now,
}: {
  devices: Devices;
  behindCloudRun: boolean;
  /** The limits' clock, in milliseconds: a test moves it. */
  now?: () => number;
}): MountRoutes {
  const limits = createDeviceLimits({ now });

  return (app, requireRole) => {
    app.post("/api/v1/device-codes", async (c) => {
      const fromAddress = limits.startFrom(requestAddress(c, behindCloudRun));
      if (fromAddress !== undefined)
        return held(c, fromAddress, "Too many starts from this address");
      const parsed = DeviceCodeStartBody.safeParse(await jsonBody(c));
      if (!parsed.success) return refuse(c, 400, refusedBody(parsed.error));
      const { team, kind } = parsed.data;
      const forTeam = limits.startFor(team);
      if (forTeam !== undefined) return held(c, forTeam, "Too many starts for this Team");
      const started = await devices.start(team, kind);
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
      const parsed = DeviceCodePollBody.safeParse(await jsonBody(c));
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
        case "issued":
          return c.json(
            {
              device_id: polled.deviceId,
              device_token: polled.deviceToken,
            } satisfies DeviceTokenIssued,
            201,
          );
      }
    });

    app.get("/api/v1/device", async (c) => {
      const device = await requireDevice(c, devices);
      if (device instanceof Response) return device;
      return c.json({ device_id: device.id, kind: device.kind } satisfies DeviceBody);
    });

    // The Team and the approver are always the session's, never the body's.
    app.post("/api/me/device-codes/approve", requireRole("member"), async (c) => {
      const userId = c.get("session").userId;
      const wait = limits.approval(userId);
      if (wait !== undefined) return held(c, wait, "Too many approvals of codes that don't match");
      const parsed = DeviceCodeApproveBody.safeParse(await jsonBody(c));
      if (!parsed.success) {
        limits.notRefused(userId);
        return refuse(c, 400, "Send JSON with the code your laptop shows as userCode");
      }
      const approved = await devices.approve(c.get("team"), userId, parsed.data.userCode);
      // Only a code that matches nothing live counts toward the limit.
      if (approved !== "no_such_code") limits.notRefused(userId);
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
      }
    });
  };
}
