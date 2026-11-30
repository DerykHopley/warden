// The People spec's stories 1 and 3 (spec #561): an Admin invites someone from People with a Role, and the person
// invited opens Warden for the first time with that Role. In Ivy, as Irene, its Admin: no other spec reads Ivy's
// People. The server's Clerk calls go to the Clerk fake (`fake-clerk.ts`), which logs each one
// (`E2E_FAKE_CLERK_LOG`), so a test reads what Warden sent; Karen accepting her invitation is staged by the fake's
// membership answer, as Clerk's own email and sign-up are not in the browser tests.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import type { Logged } from "./fake-clerk.ts";
import { expect, IRENE, IVY, KAREN, signInEachTest, signInOn, test } from "./session.ts";

signInEachTest(IRENE, IVY);

/** Every call the server's Clerk fake has logged so far, in the order it answered them. */
function logged(): Logged[] {
  const log = process.env.E2E_FAKE_CLERK_LOG;
  if (!log) throw new Error("E2E_FAKE_CLERK_LOG is unset: run the browser tests with `pnpm e2e`");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** The create calls the fake logged for `emailAddress` in Ivy's Organization. */
const invitationsTo = (emailAddress: string) =>
  logged().filter(
    (call) =>
      call.method === "POST" &&
      call.path === `/v1/organizations/${IVY.id}/invitations` &&
      (call.body as { email_address?: unknown } | null)?.email_address === emailAddress,
  );

/** People's invite form, opened as Irene. */
async function openInviteForm(page: Page) {
  await page.goto("/people");
  const form = page.getByRole("form", { name: "Invite someone" });
  await expect(form).toBeVisible();
  return {
    form,
    email: form.getByRole("textbox", { name: "Email address" }),
    role: form.getByRole("combobox", { name: "Role" }),
    send: form.getByRole("button", { name: "Send" }),
  };
}

test("an Admin invites someone as Admin from People, and Warden asks Clerk for that address and Role", async ({
  page,
}) => {
  // A new address each run, so the create call found is this test's.
  const address = `invitee-${randomUUID().slice(0, 8)}@ivy.test`;
  const { email, role, send } = await openInviteForm(page);
  await expect(role).toHaveValue("member");
  await email.fill(address);
  await role.selectOption({ label: "Admin" });
  await send.click();

  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);
  await expect(email).toHaveValue("");
  await expect(role).toHaveValue("member");
  const calls = invitationsTo(address);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body).toMatchObject({
    email_address: address,
    role: "org:admin",
    public_metadata: { wardenRole: "admin" },
  });
});

test("a person invited as Lead opens Warden for the first time as a Lead", async ({
  page,
  browser,
  baseURL,
}) => {
  const { email, role, send } = await openInviteForm(page);
  await email.fill(KAREN.email);
  await role.selectOption({ label: "Lead" });
  await send.click();
  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${KAREN.email}.`);
  expect(invitationsTo(KAREN.email).at(-1)?.body).toMatchObject({
    role: "org:member",
    public_metadata: { wardenRole: "lead" },
  });

  // Karen, in her own browser: two sign-ins on one page have no fixed order.
  const karen = await browser.newContext({ baseURL });
  try {
    const karenPage = await karen.newPage();
    await signInOn(karenPage, baseURL!, KAREN, IVY);
    await karenPage.goto("/");
    await expect(karenPage.getByRole("banner")).toContainText("Lead");
  } finally {
    await karen.close();
  }
});

test("the invite form meets the accessibility floor, and People scrolls nothing sideways at each width", async ({
  page,
}) => {
  for (const width of [390, 1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    const { email, role, send } = await openInviteForm(page);
    await expectTargets([email, role, send]);
    await expectRings(page, [email, role, send]);
    await expectNoSidewaysScroll(page);
  }
});
