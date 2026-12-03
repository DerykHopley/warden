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
import type { Logged as DiscordLogged } from "./fake-discord.ts";
import {
  expect,
  IRENE,
  IVY,
  KAREN,
  signInEachTest,
  signInOn,
  SIGNS_IN_ITSELF,
  test,
} from "./session.ts";

signInEachTest(IRENE, IVY);

/**
 * Where Clerk sends a person who opens an invitation's email with no Clerk account yet: the invitation's redirect URL
 * (the dashboard's origin) with the ticket and its verification outcome. The ticket here is any value: the stand-in
 * never reads it.
 */
const SIGN_UP_LANDING = "/?__clerk_ticket=e2e-ticket&__clerk_status=sign_up";

/** Every call the server's Clerk fake has logged so far, in the order it answered them. */
function logged(): Logged[] {
  const log = process.env.E2E_FAKE_CLERK_LOG;
  if (!log) throw new Error("E2E_FAKE_CLERK_LOG is unset: run the browser tests with `pnpm e2e`");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** Every call the server's Discord fake has logged so far (`E2E_FAKE_DISCORD_LOG`), in the order it answered them. */
function discordLogged(): DiscordLogged[] {
  const log = process.env.E2E_FAKE_DISCORD_LOG;
  if (!log) throw new Error("E2E_FAKE_DISCORD_LOG is unset: run the browser tests with `pnpm e2e`");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as DiscordLogged);
}

/** The create calls the fake logged for `emailAddress` in Ivy's Organization. */
const invitationsTo = (emailAddress: string) =>
  logged().filter(
    (call) =>
      call.method === "POST" &&
      call.path === `/v1/organizations/${IVY.id}/invitations` &&
      (call.body as { email_address?: unknown } | null)?.email_address === emailAddress,
  );

/** The revoke calls the fake logged for invitations in Ivy's Organization. */
const revokesInIvy = () =>
  logged().filter(
    (call) =>
      call.method === "POST" &&
      new RegExp(`^/v1/organizations/${IVY.id}/invitations/[^/]+/revoke$`).test(call.path),
  );

/** People's invitation form, opened as Irene. */
async function openInvitationForm(page: Page) {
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
  baseURL,
}) => {
  // A new address each run, so the create call found is this test's.
  const address = `invitee-${randomUUID().slice(0, 8)}@ivy.test`;
  const { email, role, send } = await openInvitationForm(page);
  await email.fill(address);
  await role.selectOption({ label: "Admin" });
  await send.click();

  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);
  // The ticket names this test as story 1's check, Clerk role included (#575 criterion 1). Every invitation goes to
  // Clerk as `org:member`: an invited Admin is raised to `org:admin` at their first visit, only while the inviter is
  // still an Admin (#612).
  const calls = invitationsTo(address);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body).toMatchObject({
    email_address: address,
    role: "org:member",
    public_metadata: { wardenRole: "admin" },
    // The email's link comes back to the dashboard, where Warden's sign-in signs a new person up (#636).
    redirect_url: new URL(baseURL!).origin,
  });
});

test(
  "a new person opening the invitation's link gets Warden's sign-in, on Warden's origin, with sign-up offered",
  SIGNS_IN_ITSELF,
  async ({ page, baseURL }) => {
    await page.goto(SIGN_UP_LANDING);
    expect(new URL(page.url()).origin).toBe(new URL(baseURL!).origin);
    await expect(page.getByRole("heading", { name: "Warden" })).toBeVisible();
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
  },
);

test("a person invited as Lead opens Warden for the first time as a Lead", async ({
  page,
  browser,
  baseURL,
}) => {
  const { email, role, send } = await openInvitationForm(page);
  await email.fill(KAREN.email);
  await role.selectOption({ label: "Lead" });
  await send.click();
  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${KAREN.email}.`);
  expect(invitationsTo(KAREN.email).at(-1)!.body).toMatchObject({
    role: "org:member",
    public_metadata: { wardenRole: "lead" },
  });

  // Karen, in her own browser: two sign-ins on one page have no fixed order.
  const karen = await browser.newContext({ baseURL });
  const clerkFrom = logged().length;
  const discordFrom = discordLogged().length;
  try {
    const karenPage = await karen.newPage();
    await signInOn(karenPage, baseURL!, KAREN, IVY);
    // The invitation's link, once Clerk has signed her up there: her first visit to Ivy opens Me.
    await karenPage.goto(SIGN_UP_LANDING);
    await expect(karenPage).toHaveURL(new URL("/me", baseURL).href);
    await expect(karenPage.getByRole("banner")).toContainText("Lead");
  } finally {
    await karen.close();
  }

  // Joining by Invitation asks nothing of Discord, under the e2e server's `discord` limit (spec #845, story 9): no read
  // of her Discord token from Clerk, and no Discord call for anyone but the Discord fake's staged people, whose calls
  // are other workers' Team creations.
  const tokenReads = logged()
    .slice(clerkFrom)
    .filter((call) => call.path.startsWith(`/v1/users/${KAREN.userId}/oauth_access_tokens/`));
  expect(tokenReads).toEqual([]);
  expect(
    discordLogged()
      .slice(discordFrom)
      .filter((call) => call.userId === null),
  ).toEqual([]);
});

test("an Admin sees an invitation not accepted yet under the form, and revokes it (story 2)", async ({
  page,
}) => {
  // A new address each run, so the row found is this test's.
  const address = `pending-${randomUUID().slice(0, 8)}@ivy.test`;
  const { email, role, send } = await openInvitationForm(page);
  await email.fill(address);
  await role.selectOption({ label: "Lead" });
  await send.click();
  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);

  const pending = page.getByRole("table", { name: "Invited, not joined yet" });
  const row = pending.getByRole("row", { name: new RegExp(address) });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Lead");
  // The day it was sent: Clerk's created-at, a moment ago (the words are date-words' unit tests').
  const today = new Date().toISOString().slice(0, 10);
  await expect(row.locator("time")).toHaveAttribute("datetime", new RegExp(`^${today}`));

  const revokesBefore = revokesInIvy().length;
  await row.getByRole("button", { name: `Revoke the invitation to ${address}` }).click();
  await expect(row).toHaveCount(0);

  // Warden asked Clerk to revoke one invitation of Ivy's, naming Irene as the requesting user.
  const revokes = revokesInIvy();
  expect(revokes).toHaveLength(revokesBefore + 1);
  expect(revokes.at(-1)!.body).toMatchObject({ requesting_user_id: IRENE.userId });

  // Revoked stays revoked: a fresh read of People doesn't list it.
  await page.reload();
  await expect(page.getByRole("form", { name: "Invite someone" })).toBeVisible();
  await expect(page.getByRole("row", { name: new RegExp(address) })).toHaveCount(0);
});

test("the invitation form meets the accessibility floor, and People scrolls nothing sideways at each width", async ({
  page,
}) => {
  for (const width of [390, 1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    const { email, role, send } = await openInvitationForm(page);
    await expectTargets([email, role, send]);
    await expectRings(page, [email, role, send]);
    await expectNoSidewaysScroll(page);
  }
});
