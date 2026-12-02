// Guard Local's story 2 on People (spec #562, #818): an Admin gives a person a Laptop profile in their row, and sends
// one with an invitation, against the real server in Kauri, signed in as Rosalind, its Admin. The global setup makes
// "Kauri shared laptops" there, given to no one (`seedKauriLaptopProfile`). The browsers of the full lane share one
// database, so the test only gives Chien-Shiung that profile, never takes it away, and each run invites an address of
// its own. The server's Clerk calls go to the Clerk fake, which logs each one (`E2E_FAKE_CLERK_LOG`), so the test reads
// the invitation Warden asked for. The layout check fakes the profiles list in the browser, with a long name, so it
// measures the same entries at each width. The controls' words, refusals and busy states are People.test.tsx's.
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import type { Logged } from "./fake-clerk.ts";
import { CHIEN_SHIUNG, expect, KAURI, KAURI_SHARED_LAPTOPS, ROSALIND, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;
const CHIEN_SHIUNG_NAME = `${CHIEN_SHIUNG.firstName} ${CHIEN_SHIUNG.lastName}`;

/** Every call the server's Clerk fake has logged so far, in the order it answered them. */
function logged(): Logged[] {
  const log = process.env.E2E_FAKE_CLERK_LOG;
  if (!log) throw new Error("E2E_FAKE_CLERK_LOG is unset: run the browser tests with `pnpm e2e`");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** The create calls the fake logged for `emailAddress` in Kauri's Organization. */
const invitationsTo = (emailAddress: string) =>
  logged().filter(
    (call) =>
      call.method === "POST" &&
      call.path === `/v1/organizations/${KAURI.id}/invitations` &&
      (call.body as { email_address?: unknown } | null)?.email_address === emailAddress,
  );

const rowPicker = (page: Page, name: string) =>
  page.getByRole("combobox", { name: `Laptop profile for ${name}` });
const invitationForm = (page: Page) => page.getByRole("form", { name: "Invite someone" });

test("story 2: an Admin gives a person a Laptop profile in their row, which a reload keeps, and sends one with an invitation", async ({
  page,
  signIn,
}, testInfo) => {
  await signIn(ROSALIND, KAURI);
  await page.goto("/people");

  const picker = rowPicker(page, CHIEN_SHIUNG_NAME);
  await picker.selectOption({ label: KAURI_SHARED_LAPTOPS });
  // Busy until the server answers; then the pick stays without a reload.
  await expect(picker).not.toHaveAttribute("aria-busy", "true");
  await expect(picker.locator("option:checked")).toHaveText(KAURI_SHARED_LAPTOPS);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.reload();
  await expect(rowPicker(page, CHIEN_SHIUNG_NAME).locator("option:checked")).toHaveText(
    KAURI_SHARED_LAPTOPS,
  );

  // An address of the run's own, so the create call found is this test's.
  const address = `invitee-${testInfo.project.name}-${Date.now()}@kauri.test`;
  const form = invitationForm(page);
  const profile = form.getByRole("combobox", { name: "Laptop profile" });
  const profileId = await profile
    .getByRole("option", { name: KAURI_SHARED_LAPTOPS, exact: true })
    .getAttribute("value");
  expect(profileId).toMatch(/^[0-9a-f-]{36}$/);
  await form.getByRole("textbox", { name: "Email address" }).fill(address);
  await profile.selectOption({ label: KAURI_SHARED_LAPTOPS });
  await form.getByRole("button", { name: "Send" }).click();

  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);
  await expect(profile.locator("option:checked")).toHaveText("No Laptop profile");
  const sent = invitationsTo(address);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.body).toMatchObject({ public_metadata: { laptopProfileId: profileId } });
});

/** Two profiles, one with a name near the most a name may have (80), so its select's width is measured too. */
const FAKED = {
  profiles: [
    {
      id: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
      name: "Kauri laptops",
      agents: ["claude-code"],
      mode: "flag",
      allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
      langfuseHost: "https://cloud.langfuse.com",
    },
    {
      id: "5a1d2b63-7a1f-4e9f-8a4b-1c7a3d0e2f22",
      // 76 characters.
      name: "Contractors on the long-running Kauri platform migration project, phase two",
      agents: ["claude-code"],
      mode: "block",
      allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
      langfuseHost: "https://cloud.langfuse.com",
    },
  ],
  assignments: [
    { userId: CHIEN_SHIUNG.userId, laptopProfileId: "5a1d2b63-7a1f-4e9f-8a4b-1c7a3d0e2f22" },
  ],
};

for (const width of WIDTHS) {
  test(`People's Laptop profile selects at ${width}px: nothing scrolls sideways, and each is a 44px target with a focus ring`, async ({
    page,
    signIn,
  }) => {
    await signIn(ROSALIND, KAURI);
    await page.route("**/api/team/laptop-profiles", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: FAKED }) : route.abort(),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/people");
    const selects = [
      rowPicker(page, `${ROSALIND.firstName} ${ROSALIND.lastName}`),
      rowPicker(page, CHIEN_SHIUNG_NAME),
      invitationForm(page).getByRole("combobox", { name: "Laptop profile" }),
    ];
    for (const select of selects) await expect(select).toBeVisible();

    await expectNoSidewaysScroll(page);
    await expectTargets(selects);
    await expectRings(page, selects);
  });
}
