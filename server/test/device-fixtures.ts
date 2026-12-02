// The Device API's test fixtures (Guard Local spec #562; #790, #823, #824), shared by the device-code login tests, the
// report tests and the heartbeat tests: the app with the Devices routes on one test clock, a Device API request, a linked Device, and the leave
// step. Each takes the suite's key, public key and `withTeam`, made in its `beforeAll`.
import { DeviceApiError, DeviceCodeStarted, DeviceTokenIssued } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { expect } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import type { ClerkOrganizations } from "../src/members.ts";
import { deviceRoutes } from "../src/modules/guard/device-routes.ts";
import { createDevices, type Devices } from "../src/modules/guard/devices.ts";
import type { AcceptedReleaseHashes } from "../src/modules/guard/release-hashes.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ADMIN, call, noClerk, testApp } from "./helpers.ts";

export const ALICE = "user_alice";
export const BOB = "user_bob";
export const CAROL = "user_carol";

/** What a suite makes in its `beforeAll`: the session key, its public half, and `withTeam` on the suite's database. */
export type DeviceSuite = { key: CryptoKey; publicPem: string; withTeam: WithTeam };

type App = Hono<AppEnv>;

/**
 * The app with the Devices routes on one test clock, and Clerk's membership list as `inClerk` holds it (the Admin,
 * Alice, Bob and Carol), so a case can drop a person and let the leave step run. Each app counts its limits afresh.
 * `wrap` swaps parts of the Devices store, and `wrapFindings` parts of the Findings, so a case can make a call throw,
 * or run something just before it. `acceptedHashes` is the routes' list of accepted release hashes; left out, they use
 * the committed `ACCEPTED_RELEASE_HASHES`.
 */
export function devicesApp(
  { publicPem, withTeam }: DeviceSuite,
  {
    wrap = (devices) => devices,
    wrapFindings = (findings) => findings,
    acceptedHashes,
  }: {
    wrap?: (devices: Devices) => Devices;
    wrapFindings?: (findings: Findings) => Findings;
    acceptedHashes?: AcceptedReleaseHashes;
  } = {},
) {
  const clock = { at: Date.parse("2026-12-01T09:00:00Z") };
  const now = () => clock.at;
  const inClerk = new Set([ADMIN, ALICE, BOB, CAROL]);
  const clerk: ClerkOrganizations = { ...noClerk, memberIds: async () => [...inClerk] };
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    moduleRoutes: [
      deviceRoutes({
        devices: wrap(createDevices({ withTeam, now })),
        findings: wrapFindings(createFindings({ withTeam, moveRules: MOVE_RULES })),
        behindCloudRun: true,
        now,
        acceptedHashes,
      }),
    ],
  });
  return { app, lines, clock, inClerk };
}

/** A Device API request with no session: `body` as JSON (or as it is, a string), `token` as the bearer. */
export async function device(
  app: App,
  method: string,
  path: string,
  { body, token, from = "203.0.113.7" }: { body?: unknown; token?: string; from?: string } = {},
) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": from,
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
}

/** The refusal's code, read as a DeviceApiError. */
export const codeOf = (answer: { body: unknown }) => DeviceApiError.parse(answer.body).code;

/** A Device for `as` in `team`: started, approved and polled, with the clock moved past the interval. */
export async function issued(
  { key }: DeviceSuite,
  app: App,
  clock: { at: number },
  as: string,
  team: string,
  kind = "company",
) {
  const start = await device(app, "POST", "/device-codes", { body: { team, kind } });
  expect(start.status).toBe(201);
  const codes = DeviceCodeStarted.parse(start.body);
  const approved = await call(app, key, "POST", "/api/me/device-codes/approve", {
    as,
    teamId: team,
    body: { userCode: codes.user_code },
  });
  expect(approved.status).toBe(204);
  clock.at += 5_000;
  const polled = await device(app, "POST", "/device-codes/token", {
    body: { device_code: codes.device_code },
  });
  expect(polled.status).toBe(201);
  return DeviceTokenIssued.parse(polled.body);
}

/** Lets the leave step run: Clerk no longer lists `who`, then the Admin lists the Team's people. */
export async function leave(
  { key }: DeviceSuite,
  app: App,
  inClerk: Set<string>,
  team: string,
  who: string,
): Promise<void> {
  inClerk.delete(who);
  expect(
    (await call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: team })).status,
  ).toBe(200);
}
