// The Guard Local spec's story 8, end to end (#896): Rachel's laptop logs in to Maple as a Company device and reports,
// which opens a Device Finding; Emmy, Maple's Admin, sees the Device on People with Rachel's name, its kind, when it was
// last seen and its latest report, and changes it to a Personal device, which stays; on Findings, the Device Finding's
// Asset then reads "Rachel Carson's Personal device" (#897). The laptop's side is played over
// HTTP, as `guard-local` calls it (e2e/device-login.spec.ts does the same). Each test logs its own Device in and reports
// from it with its own signed-in org, so it finds its own row whatever else Maple's tests left there. The section's
// words, states and refusals are PeopleDevices.test.tsx's.
import { randomBytes, randomUUID } from "node:crypto";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { DeviceCodeStarted, DeviceReportBody, DeviceTokenIssued } from "@warden/contracts";
import { FindingsBody } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { asAdmin, expect, MAPLE, RACHEL, sessionToken, signingKey, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

const RACHELS_DEVICE = "Kind for Rachel Carson's Device";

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

/** Starts a Company login for Maple, as `guard-local login` does, and polls once: pending. */
async function startLogin(request: APIRequestContext, baseURL: string) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes", {
    team: MAPLE.id,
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
async function issuedToken(request: APIRequestContext, baseURL: string, deviceCode: string) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes/token", {
    device_code: deviceCode,
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as DeviceTokenIssued;
}

/**
 * A report as Guard Local sends one: Claude Code signed in to `loginOrg`, which isn't among the allowed orgs of
 * Rachel's Laptop profile (the global setup's has one random org), so the report opens a Device Finding.
 */
const reportSignedInTo = (loginOrg: string): DeviceReportBody => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.4.2", sha256: randomBytes(32).toString("hex") },
  safeagents: { sha256: randomBytes(32).toString("hex") },
  plugin: null,
});

async function sendReport(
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
 * Logs a laptop of Rachel's in and reports from it, all over HTTP, Rachel approving its code as her `/device` page
 * would. The width tests' Device: they look at the section, not at how it got there.
 */
async function rachelsReportedLaptop(request: APIRequestContext, baseURL: string) {
  const started = await startLogin(request, baseURL);
  const token = await sessionToken(await signingKey(), baseURL, RACHEL, MAPLE, "member");
  const approved = await request.post(new URL("/api/me/device-codes/approve", baseURL).toString(), {
    headers: { Authorization: `Bearer ${token}` },
    data: { userCode: started.user_code },
  });
  expect(approved.status()).toBe(204);
  const { device_token } = await issuedToken(request, baseURL, started.device_code);
  const loginOrg = randomUUID();
  await sendReport(request, baseURL, device_token, reportSignedInTo(loginOrg));
  return loginOrg;
}

const devicesTable = (page: Page) => page.getByRole("table", { name: "Devices" });

/** The Devices table's row of the Device whose latest report signed in to `loginOrg`. */
const deviceRow = (page: Page, loginOrg: string) =>
  devicesTable(page).getByRole("row").filter({ hasText: loginOrg });

const kindSelect = (row: Locator) => row.getByRole("combobox", { name: RACHELS_DEVICE });

/** Today as the page says a day: in the browser's own locale and time zone. */
const todayInPage = (page: Page) =>
  page.evaluate(() => new Date().toLocaleDateString(undefined, { dateStyle: "medium" }));

test("Rachel's laptop logs in as a Company device and reports; Emmy sees it on People and changes it to a Personal device, which stays (story 8)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  const started = await startLogin(request, baseURL!);
  await signIn(RACHEL, MAPLE);
  await page.goto("/device");
  await page.getByRole("textbox", { name: "Code from your laptop" }).fill(started.user_code);
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(/^Approved\./)).toBeVisible();
  const { device_id, device_token } = await issuedToken(request, baseURL!, started.device_code);

  const loginOrg = randomUUID();
  const report = reportSignedInTo(loginOrg);
  await sendReport(request, baseURL!, device_token, report);

  // The report opened a Device Finding on this Device: its signed-in org is outside the profile's allowed orgs.
  const { origin, headers } = await asAdmin(MAPLE);
  const listed = await fetch(`${origin}/api/findings`, { headers });
  expect(listed.ok).toBe(true);
  const { findings } = FindingsBody.parse(await listed.json());
  const deviceFinding = findings.find(
    (f) =>
      f.asset.kind === "device" &&
      f.asset.ref === device_id &&
      f.rule_id === "guard/device-login-outside-org",
  );
  expect(deviceFinding).toBeDefined();

  await signIn(MAPLE.admin, MAPLE);
  await page.goto("/people");
  const row = deviceRow(page, loginOrg);
  await expect(row).toHaveCount(1);
  const today = await todayInPage(page);
  await expect(row.getByRole("cell").first()).toHaveText(/Rachel Carson/);
  await expect(kindSelect(row)).toHaveValue("company");
  await expect(kindSelect(row).locator("option:checked")).toHaveText("Company device");
  await expect(row.getByRole("cell").nth(2)).toHaveText(today);
  await expect(row.getByRole("listitem")).toHaveText([
    `Reported on ${today}`,
    "Guard Local 0.4.2",
    `Claude Code: signed in to org ${loginOrg}`,
    "SafeAgents installed",
    "Plugin not installed",
  ]);

  // The reload reads what the server holds, so it waits for the change's answer first.
  const changed = page.waitForResponse(
    (res) =>
      res.request().method() === "PUT" &&
      new URL(res.url()).pathname === `/api/team/devices/${device_id}/kind`,
  );
  await kindSelect(row).selectOption({ label: "Personal device" });
  expect((await changed).status()).toBe(204);
  await expect(kindSelect(row)).not.toHaveAttribute("aria-busy", "true");
  await expect(kindSelect(row)).toHaveValue("personal");

  await page.reload();
  await expect(kindSelect(deviceRow(page, loginOrg))).toHaveValue("personal");
  await expect(kindSelect(deviceRow(page, loginOrg)).locator("option:checked")).toHaveText(
    "Personal device",
  );

  // On Findings, the Device Finding's Asset is the Device's name, as text, never its id (#897). Contained, not equal:
  // a second Personal device of Rachel's from another test would read "(2)" after it.
  await page.goto(`/findings?status=all&finding=${deviceFinding!.id}`);
  const selected = page.getByRole("table", { name: "All Findings" }).locator("tbody tr.selected");
  await expect(selected).toHaveCount(1);
  await expect(selected.locator(".asset-ref")).toContainText("Rachel Carson's Personal device");
  await expect(selected.locator(".asset-ref")).not.toHaveAttribute("href");
  const card = page.locator(".detail-card");
  await expect(card).toContainText("Rachel Carson's Personal device");
  await expect(page.locator("body")).not.toContainText(device_id);
});

for (const width of WIDTHS) {
  test(`at ${width}px, People's Devices section doesn't scroll sideways, and a Device's kind select is a ringed 44px target`, async ({
    page,
    signIn,
    request,
    baseURL,
  }) => {
    const loginOrg = await rachelsReportedLaptop(request, baseURL!);
    await signIn(MAPLE.admin, MAPLE);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/people");
    // At 390 the latest report's column is hidden (docs/design.md's narrow People table), so its row is found by the
    // org in the row's text, which is there either way.
    const select = kindSelect(deviceRow(page, loginOrg));
    await expect(select).toHaveValue("company");

    await expectNoSidewaysScroll(page);
    await expectTargets([select]);
    await expectRings(page, [select]);
  });
}
