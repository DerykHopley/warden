// The Guard Local spec's story 7, end to end (#849): a typed laptop link is unverified until a Guard Local login
// verifies it. In Larch, as Hertha, its Admin, who holds no Laptop profile: she types a laptop user name on her Me (in
// the link card an Admin's hidden first day leaves, #945), and People and Me say the link is unverified. A laptop then logs in with that user name, played over HTTP as
// e2e/device-login.spec.ts plays it, and Lise, Larch's Member, who holds a Laptop profile, approves it at /device: the
// name is Hertha's, so the login leaves a pending claim. Hertha confirms it on People, the link moves to Lise, verified,
// and Hertha's Me asks for a link again. The words, states and refusals are People.test.tsx's and Me.test.tsx's.
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { DeviceCodeStarted, DeviceTokenIssued } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { LOGIN_TEST_TIMEOUT_MS, laptopPost } from "./laptop-login.ts";
import { expect, HERTHA, LARCH, LISE, signInOn, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

/** The laptop user name Hertha types, and Lise's laptop logs in with. Never shown back. */
const USER_NAME = "larch-e2e-laptop";

const UNVERIFIED =
  "Unverified: you typed this user name in. Logging in with Guard Local verifies it.";

/**
 * Starts a Company login for Larch with the laptop's user name, as `guard-local login` does, waiting out a 429 as the
 * laptop does.
 */
async function startLogin(request: APIRequestContext, baseURL: string) {
  const res = await laptopPost(request, baseURL, "/api/v1/device-codes", {
    team: LARCH.id,
    kind: "company",
    user_name: USER_NAME,
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as DeviceCodeStarted;
}

/** How many polls the laptop makes before the test gives up on a poll that keeps answering 429. */
const POLL_TRIES = 10;

/** Polls as the laptop does, waiting out each 429 `slow_down`'s Retry-After, up to `POLL_TRIES` times. */
async function poll(request: APIRequestContext, baseURL: string, deviceCode: string) {
  for (let tries = 1; tries <= POLL_TRIES; tries++) {
    const res = await request.post(new URL("/api/v1/device-codes/token", baseURL).toString(), {
      data: { device_code: deviceCode },
    });
    if (res.status() !== 429) return res;
    const wait = Number(res.headers()["retry-after"] ?? "5");
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
  throw new Error(`The poll kept answering 429 slow_down after ${POLL_TRIES} tries`);
}

/** A person's row on People, by the name its first cell starts with: a claim's line names someone else too. */
const personRow = (page: Page, name: string) =>
  page.getByRole("row").filter({ has: page.getByRole("cell", { name: new RegExp(`^${name}`) }) });

/** At each width, nothing scrolls sideways, and each of `targets` is a 44px target that shows the focus ring. */
async function expectFloor(page: Page, targets: Locator[]) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectTargets(targets);
    await expectRings(page, targets);
  }
}

test("a typed link is unverified until a Guard Local login claims it and an Admin confirms it on People (story 7)", async ({
  page,
  signIn,
  browser,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  await signIn(HERTHA, LARCH);

  // Hertha types her laptop user name on Me: the link is unverified. An Admin's first day is the conversation, hidden
  // in this Team (#945), so her link step waits under Your sessions.
  await page.goto("/me");
  await page.getByRole("textbox", { name: "Your laptop user name" }).fill(USER_NAME);
  await page.getByRole("button", { name: "Link" }).click();
  await expect(page.getByText(/^Linked on /)).toBeVisible();
  await expect(page.getByText(UNVERIFIED)).toBeVisible();
  await expectFloor(page, [page.getByRole("button", { name: "Show your first day again" })]);

  // People says so in her row, with Clear link.
  await page.goto("/people");
  const hertha = personRow(page, "Hertha Ayrton");
  const lise = personRow(page, "Lise Meitner");
  await expect(hertha.getByText(/^Laptop linked on /)).toHaveText(
    /^Laptop linked on .+, unverified$/,
  );
  await expect(lise.getByText(/^Laptop (linked|login) on /)).toHaveCount(0);

  // Lise's laptop logs in with that user name, and she approves it at /device: the name is Hertha's, so it waits.
  const started = await startLogin(request, baseURL!);
  const context = await browser.newContext();
  try {
    const hers = await context.newPage();
    await signInOn(hers, baseURL!, LISE, LARCH);
    await hers.goto("/device");
    await hers.getByRole("textbox", { name: "Code from your laptop" }).fill(started.user_code);
    await hers.getByRole("button", { name: "Approve" }).click();
    await expect(hers.getByText(/^Approved\./)).toBeVisible();
  } finally {
    await context.close();
  }
  const issued = await poll(request, baseURL!, started.device_code);
  expect(issued.status()).toBe(201);
  expect(((await issued.json()) as DeviceTokenIssued).link).toBe("pending");

  // People shows Hertha's link as it was, and Lise's claim naming her, with Confirm link.
  await page.reload();
  await expect(hertha.getByText(/^Laptop linked on /)).toHaveText(
    /^Laptop linked on .+, unverified$/,
  );
  await expect(lise.getByText(/^Laptop login on /)).toHaveText(
    /^Laptop login on .+ claims a user name Hertha Ayrton has linked$/,
  );
  const confirm = lise.getByRole("button", { name: "Confirm link for Lise Meitner" });
  await expectFloor(page, [
    hertha.getByRole("button", { name: "Clear link for Hertha Ayrton" }),
    confirm,
  ]);

  // Confirmed, the link is Lise's, verified, and Hertha has none: without a reload.
  await confirm.click();
  await expect(lise.getByText(/^Laptop linked on /)).toBeVisible();
  await expect(lise.getByText(/^Laptop linked on /)).not.toHaveText(/unverified/);
  await expect(lise.getByText(/^Laptop login on /)).toHaveCount(0);
  await expect(confirm).toHaveCount(0);
  await expect(hertha.getByText(/^Laptop (linked|login) on /)).toHaveCount(0);

  // Hertha's Me asks for a link again.
  await page.goto("/me");
  await expect(page.getByRole("textbox", { name: "Your laptop user name" })).toBeVisible();
  await expect(page.getByText(UNVERIFIED)).toHaveCount(0);
});
