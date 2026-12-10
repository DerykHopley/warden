// A laptop's `guard-local login`, played over HTTP as Guard Local calls it, for the specs that log a laptop in and
// approve its code with the person's session (e2e/devices.spec.ts, e2e/connect-laptop.spec.ts), and a laptop of
// Rachel's logged in to Maple and reporting, for the specs that measure People's Devices (e2e/layout.spec.ts too).
import { randomBytes, randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import type { DeviceCodeStarted, DeviceReportBody, DeviceTokenIssued } from "@warden/contracts";
import { expect, MAPLE, RACHEL, sessionToken, signingKey, type Team } from "./session.ts";

/**
 * How long a test that starts a login gets (`test.setTimeout`): its start may wait out the server's per-address limit,
 * up to a minute, while other specs log laptops in from the same address (#1535).
 */
export const LOGIN_TEST_TIMEOUT_MS = 90_000;

/**
 * Posts to the laptop's `path` until it answers other than 429: the server holds a start or a poll that comes too soon
 * (another test's start from the same address, a poll inside the interval) with a Retry-After, which the laptop waits.
 */
export async function laptopPost(
  request: APIRequestContext,
  baseURL: string,
  path: string,
  data: object,
) {
  for (;;) {
    const res = await request.post(new URL(path, baseURL).toString(), { data });
    if (res.status() !== 429) return res;
    const wait = Number(res.headers()["retry-after"] ?? "5");
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** The laptop's poll of its login, as Guard Local makes it, waiting out a 429 `slow_down` as the laptop does. */
export const pollLogin = (request: APIRequestContext, baseURL: string, deviceCode: string) =>
  laptopPost(request, baseURL, "/api/v1/device-codes/token", { device_code: deviceCode });

/**
 * Starts a Company login for `team`, as `guard-local login` does, with the laptop's `userName` when given, and polls
 * once: pending.
 */
export async function startLogin(
  request: APIRequestContext,
  baseURL: string,
  team: Team,
  userName?: string,
) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes", {
    team: team.id,
    kind: "company",
    ...(userName === undefined ? {} : { user_name: userName }),
  });
  expect(res.status()).toBe(201);
  const started = (await res.json()) as DeviceCodeStarted;
  expect((await pollLogin(request, baseURL, started.device_code)).status()).toBe(202);
  return started;
}

/** Approves the laptop's `userCode` with the person's session `token`, as their `/device` page does. */
export async function approveCode(
  request: APIRequestContext,
  baseURL: string,
  token: string,
  userCode: string,
) {
  const res = await request.post(new URL("/api/me/device-codes/approve", baseURL).toString(), {
    headers: { Authorization: `Bearer ${token}` },
    data: { userCode },
  });
  expect(res.status()).toBe(204);
}

/** The laptop's next poll, once its code is approved: its Device token. */
export async function issuedToken(request: APIRequestContext, baseURL: string, deviceCode: string) {
  const res = await pollLogin(request, baseURL, deviceCode);
  expect(res.status()).toBe(201);
  return (await res.json()) as DeviceTokenIssued;
}

/**
 * A report as Guard Local sends one: Claude Code signed in to `loginOrg`, which isn't among the allowed orgs of
 * Rachel's Laptop profile (the global setup's has one random org), so the report opens a Device Finding.
 */
export const reportSignedInTo = (loginOrg: string): DeviceReportBody => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.4.2", sha256: randomBytes(32).toString("hex") },
  safeagents: { sha256: randomBytes(32).toString("hex") },
  plugin: null,
});

export async function sendReport(
  request: APIRequestContext,
  baseURL: string,
  deviceToken: string,
  report: DeviceReportBody,
) {
  const res = await request.post(new URL("/api/v1/device/reports", baseURL).toString(), {
    headers: { Authorization: `Bearer ${deviceToken}` },
    data: report,
  });
  expect(res.status()).toBe(204);
}

/**
 * Logs a laptop of Rachel's in to Maple and reports from it, all over HTTP, Rachel approving its code as her `/device`
 * page would. Returns the org its report signed in to, which finds its row. The width tests' Device: they look at
 * People's Devices section, not at how it got there.
 */
export async function rachelsReportedLaptop(request: APIRequestContext, baseURL: string) {
  const started = await startLogin(request, baseURL, MAPLE);
  const token = await sessionToken(await signingKey(), baseURL, RACHEL, MAPLE, "member");
  await approveCode(request, baseURL, token, started.user_code);
  const { device_token } = await issuedToken(request, baseURL, started.device_code);
  const loginOrg = randomUUID();
  await sendReport(request, baseURL, device_token, reportSignedInTo(loginOrg));
  return loginOrg;
}
