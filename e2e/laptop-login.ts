// A laptop's `guard-local login`, played over HTTP as Guard Local calls it, for the specs that log a laptop in and
// approve its code with the person's session (e2e/devices.spec.ts, e2e/connect-laptop.spec.ts).
import type { APIRequestContext } from "@playwright/test";
import type { DeviceCodeStarted, DeviceTokenIssued } from "@warden/contracts";
import { expect, type Team } from "./session.ts";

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

/** Starts a Company login for `team`, as `guard-local login` does, and polls once: pending. */
export async function startLogin(request: APIRequestContext, baseURL: string, team: Team) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes", {
    team: team.id,
    kind: "company",
  });
  expect(res.status()).toBe(201);
  const started = (await res.json()) as DeviceCodeStarted;
  const pending = await laptopPost(request, baseURL, "/api/v1/device-codes/token", {
    device_code: started.device_code,
  });
  expect(pending.status()).toBe(202);
  return started;
}

/** The laptop's next poll, once its code is approved: its Device token. */
export async function issuedToken(request: APIRequestContext, baseURL: string, deviceCode: string) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes/token", {
    device_code: deviceCode,
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as DeviceTokenIssued;
}
