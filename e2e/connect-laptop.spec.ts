// The Guard Local spec's story 4 on Me (#910): a person with a Laptop profile sees how to install Guard Local and log
// in, in the typed-link form's place, with this server's origin and their Team's id filled in. Grace has Acme's
// profile, given in the global setup (`seedGraceLaptopProfile`); Ada, Acme's Admin, has none. Another spec may link
// Grace's laptop first (device-login.spec.ts), so this passes either way. The step's words, its states and the
// refusals are MeConnectStep.test.tsx's.
//
// Guard's card in an Admin's Your modules has a 5th step, their own laptop (#1214): Emmy, Maple's Admin, holds
// `MAPLE_LAPTOPS` (the global setup's `seedMapleLaptopProfile`), so hers is "Connect your laptop", Done once she logs a
// laptop in; Ada has no profile while Acme has Grace's, so hers is "Give yourself a Laptop profile"; Linus, Bluebird's
// Admin, has none in a Team with none, so his is "Add a Laptop profile". The step's forms and the refused reads are
// your-modules.test.ts's and Me.test.tsx's.
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type {
  DeviceCodeStarted,
  DeviceTokenIssued,
  FirstDayPlaceChangeBody,
} from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import {
  ACME,
  ADA,
  BLUEBIRD,
  EMMY,
  expect,
  GRACE,
  MAPLE,
  sendAsAdmin,
  sessionToken,
  signingKey,
  test,
  type Team,
} from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

test("Grace, given a Laptop profile, sees the Connect step's two commands for Acme, and no typed-link form (story 4)", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(GRACE, ACME);
  await page.goto("/me");
  const firstDay = page.getByRole("region", { name: "Your first day" });

  await expect(
    firstDay.getByRole("heading", { level: 3, name: "Connect your laptop" }),
  ).toBeVisible();
  const origin = new URL(baseURL!).origin;
  await expect(
    firstDay.getByText(`curl -fsSL ${origin}/api/guard-local/install.sh | sh`, { exact: true }),
  ).toBeVisible();
  await expect(
    firstDay.getByText(`guard-local login --team ${ACME.id}`, { exact: true }),
  ).toBeVisible();
  await expect(firstDay.getByRole("textbox", { name: "Your laptop user name" })).toHaveCount(0);

  // The accessibility floor: the /device link has a ring and a 44px target, and nothing scrolls sideways.
  const device = firstDay.getByRole("link", { name: `${origin}/device` });
  await expect(device).toHaveAttribute("href", "/device");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets([device]);
  }
  await expectRings(page, [device]);
});

/** Guard's card in Me's Your modules. */
const guardCard = (page: Page) =>
  page.getByRole("region", { name: "Your modules" }).getByRole("region", { name: "Guard" });

/** The 5th step's item on Guard's card: its link is named by the step's words. */
const laptopItem = (page: Page, words: string) =>
  guardCard(page)
    .getByRole("list", { name: "Guard steps" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: words, exact: true }) });

/**
 * Saves `team`'s Admin's place with Guard started, as the conversation does when they choose it, so Guard's card shows
 * on Me: Acme and Bluebird have done none of Guard's steps, and Ada and Linus have no Device to start it. The place is
 * the conversation's end, so it asks nothing more; no other test reads either Admin's place.
 */
const startGuard = (team: Team) =>
  sendAsAdmin(team, "PUT", "/api/me/first-day/place", {
    place: { at: { at: "end" }, asked: ["guard"], started: ["guard"] },
  } satisfies FirstDayPlaceChangeBody);

/** The accessibility floor on the step's link at each width: no sideways scroll, a 44px target, and its ring. */
async function expectFloor(page: Page, link: Locator) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets([link]);
  }
  await expectRings(page, [link]);
}

test("Ada, Acme's Admin with no Laptop profile, sees no Connect step, and Guard's card offers to give herself Acme's (story 4, #1214)", async ({
  page,
  signIn,
}) => {
  await startGuard(ACME);
  await signIn(ADA, ACME);
  await page.goto("/me");

  // Your sessions loads with the page's read, so by then the first day, step or not, has too.
  await expect(page.getByRole("region", { name: "Your sessions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect your laptop" })).toHaveCount(0);
  await expect(page.getByText(/^guard-local login /)).toHaveCount(0);

  // Acme has a Laptop profile (Grace's), so the 5th step sends Ada to People to give herself one; never Done.
  const item = laptopItem(page, "Give yourself a Laptop profile");
  await expect(item).toHaveText(/^Give yourself a Laptop profile \(optional\)$/);
  const link = item.getByRole("link");
  await expect(link).toHaveAttribute("href", "/people");
  await expect(guardCard(page).getByText(/^\d of 5 done$|^Set up$/)).toBeVisible();
  await expectFloor(page, link);
});

test("Linus, Bluebird's Admin in a Team with no Laptop profile, presses Add a Laptop profile and lands on Setup's Laptop profiles (#1214)", async ({
  page,
  signIn,
}) => {
  await startGuard(BLUEBIRD);
  await signIn(BLUEBIRD.admin, BLUEBIRD);
  await page.goto("/me");

  const item = laptopItem(page, "Add a Laptop profile");
  await expect(item).toHaveText(/^Add a Laptop profile \(optional\)$/);
  const link = item.getByRole("link");
  await expect(link).toHaveAttribute("href", "/setup#setup-laptop-profiles");
  await expectFloor(page, link);

  // A short window, so Setup's Laptop profiles section starts below it unless the page lands there.
  await page.setViewportSize({ width: 1024, height: 500 });
  await link.click();
  await expect(page).toHaveURL(/\/setup#setup-laptop-profiles$/);
  await expect(page.getByRole("heading", { level: 2, name: "Laptop profiles" })).toBeInViewport();
  await expectNoSidewaysScroll(page);
});

test("Emmy, Maple's Admin with a Laptop profile, opens /me#connect-laptop and lands on her Connect step (#1214)", async ({
  page,
  signIn,
}) => {
  await signIn(EMMY, MAPLE);
  // A narrow, short window, so the Connect step starts below it: Me opened at its top doesn't show it.
  await page.setViewportSize({ width: 390, height: 500 });
  await page.goto("/me");
  const heading = page.getByRole("heading", { level: 3, name: "Connect your laptop" });
  await expect(heading).toBeVisible();
  await expect(heading).not.toBeInViewport();

  // On a real host Me renders after the browser's own jump to the anchor, which then finds nothing: Clerk loads from
  // its own host first. A held /api/me stands in for that here, as setup.spec.ts's #342 test does.
  await page.route("**/api/me", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.continue();
  });
  // Opened anew, not as a jump within the page already open.
  await page.goto("about:blank");
  await page.goto("/me#connect-laptop");
  await expect(heading).toBeInViewport();
  await expect(
    page.getByText(`guard-local login --team ${MAPLE.id}`, { exact: true }),
  ).toBeVisible();
  await expectNoSidewaysScroll(page);
});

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

test("Emmy logs her laptop in, and on a reload her Guard card's Connect your laptop is Done and lands on her Connect step (story 4, #1214)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  // Her laptop logs in to Maple over HTTP, as `guard-local login` calls it, and she approves its code as /device would.
  const start = await laptopPost(request, baseURL!, "/api/v1/device-codes", {
    team: MAPLE.id,
    kind: "company",
  });
  expect(start.status()).toBe(201);
  const started = (await start.json()) as DeviceCodeStarted;
  const token = await sessionToken(await signingKey(), baseURL!, EMMY, MAPLE, "admin");
  const approved = await request.post(new URL("/api/me/device-codes/approve", baseURL).toString(), {
    headers: { Authorization: `Bearer ${token}` },
    data: { userCode: started.user_code },
  });
  expect(approved.status()).toBe(204);
  const polled = await laptopPost(request, baseURL!, "/api/v1/device-codes/token", {
    device_code: started.device_code,
  });
  expect(polled.status()).toBe(201);
  expect(((await polled.json()) as DeviceTokenIssued).device_token).toBeTruthy();

  await signIn(EMMY, MAPLE);
  await page.goto("/me");
  await page.reload();

  const item = laptopItem(page, "Connect your laptop");
  await expect(item).toHaveText(/^Connect your laptop \(optional\) Done$/);
  const link = item.getByRole("link");
  await expect(link).toHaveAttribute("href", "/me#connect-laptop");
  await expectFloor(page, link);

  // A narrow, short window at the page's top, so the Connect step starts below it until the link lands there.
  await page.setViewportSize({ width: 390, height: 500 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const heading = page.getByRole("heading", { level: 3, name: "Connect your laptop" });
  await expect(heading).not.toBeInViewport();
  await link.click();
  await expect(page).toHaveURL(/\/me#connect-laptop$/);
  await expect(heading).toBeInViewport();
});
