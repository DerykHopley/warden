// The Guard Local spec's story 18, end to end (#1160): a person who leaves the Team's Clerk Organization loses their
// Device at its next request, with nobody opening People. Jane, Maple's Member who holds "Maple laptops", logs a laptop
// in as a Company device and Emmy, its Admin, lists it; Jane then leaves, by her user id being written to the Clerk
// fake's leavers file (`E2E_FAKE_CLERK_LEFT`), as e2e/people-left.spec.ts does, before her token's first use. Her
// laptop's next request is refused as a token Warden doesn't know, and it runs the leave step, so Emmy's next list no
// longer has the Device. Jane stays gone for the rest of the run; devices.spec.ts's Rachel is never left. The laptop's
// side is played over HTTP, as `guard-local` calls it (e2e/device-login.spec.ts does the same).
import { appendFileSync } from "node:fs";
import type { APIRequestContext } from "@playwright/test";
import {
  DeviceApiError,
  TeamDevicesBody,
  type DeviceCodeStarted,
  type DeviceTokenIssued,
} from "@warden/contracts";
import { LOGIN_TEST_TIMEOUT_MS } from "./laptop-login.ts";
import { asAdmin, expect, JANE, MAPLE, sessionToken, signingKey, test } from "./session.ts";

/**
 * Posts to the laptop's `path` until it answers other than 429: the server holds a start or a poll that comes too soon
 * (another test's start from the same address, a poll inside the interval) with a Retry-After, which the laptop waits.
 */
async function laptopPost(request: APIRequestContext, baseURL: string, path: string, data: object) {
  for (;;) {
    const res = await request.post(new URL(path, baseURL).toString(), { data });
    if (res.status() !== 429) return res;
    const wait = Number(res.headers()["retry-after"] ?? "5");
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** Maple's Devices, as Emmy, its Admin, lists them: what People's Devices section reads. */
async function mapleDeviceIds(): Promise<string[]> {
  const { origin, headers } = await asAdmin(MAPLE);
  const res = await fetch(`${origin}/api/team/devices`, { headers });
  expect(res.status).toBe(200);
  return TeamDevicesBody.parse(await res.json()).devices.map((device) => device.id);
}

test("a person who leaves the Team loses their Device at its next request, with nobody opening People (story 18)", async ({
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  const left = process.env.E2E_FAKE_CLERK_LEFT;
  if (!left) throw new Error("E2E_FAKE_CLERK_LEFT is unset: run the browser tests with `pnpm e2e`");

  // Jane's laptop logs in to Maple as a Company device, and she approves its code as her /device page would.
  const start = await laptopPost(request, baseURL!, "/api/v1/device-codes", {
    team: MAPLE.id,
    kind: "company",
  });
  expect(start.status()).toBe(201);
  const started = (await start.json()) as DeviceCodeStarted;
  const token = await sessionToken(await signingKey(), baseURL!, JANE, MAPLE, "member");
  const approved = await request.post(new URL("/api/me/device-codes/approve", baseURL).toString(), {
    headers: { Authorization: `Bearer ${token}` },
    data: { userCode: started.user_code },
  });
  expect(approved.status()).toBe(204);
  const polled = await laptopPost(request, baseURL!, "/api/v1/device-codes/token", {
    device_code: started.device_code,
  });
  expect(polled.status()).toBe(201);
  const { device_id, device_token } = (await polled.json()) as DeviceTokenIssued;
  expect(await mapleDeviceIds()).toContain(device_id);

  // She leaves Maple's Clerk Organization before her laptop first uses its token; nobody opens People.
  appendFileSync(left, `${JANE.userId}\n`);

  const profile = await request.get(new URL("/api/v1/device/profile", baseURL).toString(), {
    headers: { Authorization: `Bearer ${device_token}` },
  });
  expect(profile.status()).toBe(401);
  expect(DeviceApiError.parse(await profile.json()).code).toBe("bad_token");

  expect(await mapleDeviceIds()).not.toContain(device_id);
});
