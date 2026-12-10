// The Guard Local spec's story 6, the browser half (#797): a laptop starts a device-code login for Acme, and its person
// approves the code at `/device`. The laptop's side is played over HTTP, as `guard-local login` calls it (the real
// binary is #796's): the start, the poll, and the Device token's first call. A person in another Team never matches
// Acme's code, and one with no Laptop profile can't approve it (#809): Grace has one, given in the global setup. The page's words, states and refusals are DeviceApprovalPage.test.tsx's.
import type { Page } from "@playwright/test";
import type { DeviceBody } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { issuedToken, LOGIN_TEST_TIMEOUT_MS, pollLogin, startLogin } from "./laptop-login.ts";
import { ACME, ADA, BLUEBIRD, expect, GRACE, MARGARET, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

const APPROVED =
  "Approved. Your laptop finishes linking in a few seconds; you can close this page.";

const codeField = (page: Page) => page.getByRole("textbox", { name: "Code from your laptop" });
const approveButton = (page: Page) => page.getByRole("button", { name: "Approve" });

/** Types `code` at `/device` and presses Approve. */
async function approve(page: Page, code: string) {
  await page.goto("/device");
  await codeField(page).fill(code);
  // #1600: a WebKit run once sent an empty code; this says whether the fill never landed or was cleared after.
  await expect(codeField(page)).toHaveValue(code);
  await approveButton(page).click();
}

test("Grace approves her laptop's code at /device, and the laptop's next poll gets its Device token (story 6)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  // Its first poll, inside the start, is pending.
  const started = await startLogin(request, baseURL!, ACME);
  expect(started.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  await signIn(GRACE, ACME);
  // Typed as a person might: in lower case, without its hyphen. The server reads it either way.
  await approve(page, started.user_code.replace("-", "").toLowerCase());
  await expect(page.getByText(APPROVED)).toBeVisible();

  const { device_id, device_token } = await issuedToken(request, baseURL!, started.device_code);

  const device = await request.get(new URL("/api/v1/device", baseURL).toString(), {
    headers: { Authorization: `Bearer ${device_token}` },
  });
  expect(device.status()).toBe(200);
  expect((await device.json()) as DeviceBody).toEqual({
    device_id,
    kind: "company",
    last_seen_at: null,
  });
});

test("a person in another Team approving Acme's code is told no such code is waiting in their own Team, and Acme's login stays pending", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  const started = await startLogin(request, baseURL!, ACME);

  await signIn(MARGARET, BLUEBIRD);
  await approve(page, started.user_code);
  await expect(page.getByRole("alert")).toHaveText(
    "No code like that is waiting in Bluebird. Check it against your laptop, or run guard-local login again.",
  );

  expect((await pollLogin(request, baseURL!, started.device_code)).status()).toBe(202);
});

test("an Acme person with no Laptop profile approving Acme's code is told to ask their Admin for one, and the login stays pending (#809)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  const started = await startLogin(request, baseURL!, ACME);

  // Ada, Acme's Admin, has no profile: Grace's is the only one given (e2e/global-setup.ts).
  await signIn(ADA, ACME);
  await approve(page, started.user_code);
  await expect(page.getByRole("alert")).toHaveText(
    "You don't have a Laptop profile in this Team. Ask your Admin to give you one on People, then approve the code again.",
  );
  // She stays in Acme: the form is still there, with her code as typed.
  await expect(codeField(page)).toHaveValue(started.user_code);

  expect((await pollLogin(request, baseURL!, started.device_code)).status()).toBe(202);
});

test("/device signed out shows Warden's sign-in and no form", async ({ page }) => {
  await page.goto("/device");

  // Main's signed-out page (#892): Sign in with Discord, and the email link that keeps /device as the return path.
  await expect(page.getByRole("heading", { level: 1, name: "Sign in to Warden" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in with email" })).toHaveAttribute(
    "href",
    "/device?sign-in=email",
  );
  await expect(codeField(page)).toHaveCount(0);
  await expect(approveButton(page)).toHaveCount(0);

  await page.getByRole("link", { name: "Sign in with email" }).click();
  await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
  await expect(codeField(page)).toHaveCount(0);
});

for (const width of WIDTHS) {
  test(`at ${width}px, /device doesn't scroll sideways, its field and Approve are ringed 44px targets, and Approve ${
    width === 390 ? "wraps under the field" : "sits beside the field"
  }`, async ({ page, signIn }) => {
    await signIn(GRACE, ACME);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/device");
    await expect(page.getByRole("heading", { level: 1, name: "Approve a laptop" })).toBeVisible();

    await expectNoSidewaysScroll(page);
    const targets = [codeField(page), approveButton(page)];
    await expectTargets(targets);
    await expectRings(page, targets);

    // The typed code is in the mono font, as docs/design.md's row says (#797's verify).
    expect(await codeField(page).evaluate((el) => getComputedStyle(el).fontFamily)).toContain(
      "JetBrains Mono",
    );

    const field = (await codeField(page).boundingBox())!;
    const button = (await approveButton(page).boundingBox())!;
    if (width === 390) {
      expect(button.y).toBeGreaterThanOrEqual(field.y + field.height);
    } else {
      expect(button.y).toBeLessThan(field.y + field.height);
    }
  });
}
