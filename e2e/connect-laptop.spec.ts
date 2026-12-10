// The Guard Local spec's story 4 on Me (#910): a person with a Laptop profile sees how to install Guard Local and log
// in, in the typed-link form's place, with this server's origin and their Team's id filled in. Grace has Acme's
// profile, given in the global setup (`seedGraceLaptopProfile`); Ada, Acme's Admin, has none. Another spec may link
// Grace's laptop first (device-login.spec.ts), so this passes either way. The step's words, its states and the
// refusals are MeConnectStep.test.tsx's. Grace's own laptop logged in with no user name is a Device of hers with no
// link, which Your sessions names rather than telling her to connect it (#1535).
//
// Guard's card in an Admin's Your modules has a 5th step, their own laptop (#1214): Emmy, Maple's Admin, holds
// `MAPLE_LAPTOPS` (the global setup's `seedMapleLaptopProfile`), so hers is "Connect your laptop", Done once she logs a
// laptop in; Linus, Bluebird's Admin, has none in a Team with none, so his is "Add a Laptop profile"; Ada has none in
// a Team with Grace's, so hers is "Use a Laptop profile on your laptop", which wraps at 390px, for the ring round the whole
// step (#1225) and for a click on the bottom of its box (#1264). The refused reads are your-modules.test.ts's and
// Me.test.tsx's. Each Admin's first day is hidden (the global setup), so Me shows Your modules, and a module shows only
// once one of its steps is Done from the Team's data (#1358).
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { FirstDayBody, FirstDayStartBody, MeBody } from "@warden/contracts";
import {
  blurAndScrollBy,
  expectNoSidewaysScroll,
  expectRings,
  expectTargets,
  focusInPlace,
  ringBox,
  ringGrow,
  windowBottomEdge,
} from "./a11y.ts";
import { expectAtFirstTop, recordFirstTop } from "./first-top.ts";
import { approveCode, issuedToken, LOGIN_TEST_TIMEOUT_MS, startLogin } from "./laptop-login.ts";
import {
  ACME,
  ADA,
  BLUEBIRD,
  EMMY,
  expect,
  GRACE,
  MAPLE,
  sessionToken,
  signingKey,
  test,
} from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

/**
 * Answers the page's read of its first day as shown (`dismissed: false`), and /api/me's `firstDayShown` with it, so the
 * shell reads the start the path opens on (#1378), leaving the stored flag as it is.
 */
const showFirstDay = (page: Page) =>
  Promise.all([
    page.route("**/api/me/first-day", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as FirstDayBody;
      await route.fulfill({ response, json: { ...body, dismissed: false } satisfies FirstDayBody });
    }),
    page.route("**/api/me", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as MeBody;
      await route.fulfill({ response, json: { ...body, firstDayShown: true } satisfies MeBody });
    }),
  ]);

/** Answers the first-day start read with the Team's Findings opened (#1533), the rest as the server says. */
const findingsSeen = (page: Page) =>
  page.route("**/api/me/first-day/start", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as FirstDayStartBody;
    await route.fulfill({
      response,
      json: { ...body, findingsSeen: true } satisfies FirstDayStartBody,
    });
  });

test("Grace, given a Laptop profile, sees the Connect step's two commands for Acme, and no typed-link form (story 4)", async ({
  page,
  signIn,
  baseURL,
}) => {
  // Grace's stored first day is hidden, so she lands on Findings in other tests (the global setup): this page's read
  // shows it, and her stored flag stays as it is.
  await showFirstDay(page);
  await findingsSeen(page);
  await signIn(GRACE, ACME);
  await page.goto("/me");
  const firstDay = page.getByRole("region", { name: "Your first day" });

  // Acme has a Scan and she has opened its Findings (#1533), so her path opens at step 2, linked or not, whose card
  // holds the Connect step (#1378).
  const card = firstDay.getByRole("region", { name: "Link your laptop" });
  await expect(card.getByText(/^Step 2 of 2/)).toBeVisible();
  await expect(card.getByRole("heading", { level: 4, name: "Connect your laptop" })).toBeVisible();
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

/** The Connect step's paragraph under its heading, and under the connected line when it shows (#1587). */
const CONNECT_PARAGRAPH =
  "Your Team gave you a Laptop profile, so Guard Local runs on the laptop you code on (Linux or macOS). Run these " +
  "in a terminal there, as yourself, not with sudo.";
/** The connected-not-linked line in step 2 (#1551). */
const STEP_CONNECTED_LINE = "Your laptop is connected, but its user name isn't linked to you yet.";

/**
 * Logs Grace's laptop in to Acme over HTTP, as `guard-local login` calls it, sending no user name, and approves its code
 * as /device would: a Device of hers, with no link. Returns her session token.
 */
async function connectGracesLaptop(request: APIRequestContext, baseURL: string) {
  const started = await startLogin(request, baseURL, ACME);
  const token = await sessionToken(await signingKey(), baseURL, GRACE, ACME, "member");
  await approveCode(request, baseURL, token, started.user_code);
  expect((await issuedToken(request, baseURL, started.device_code)).device_token).toBeTruthy();
  return token;
}

/** Grace's step 2 card, and its Connect step's heading, connected line and paragraph. */
function step2(page: Page) {
  const card = page
    .getByRole("region", { name: "Your first day" })
    .getByRole("region", { name: "Link your laptop" });
  return {
    card,
    heading: card.getByRole("heading", { level: 4, name: "Connect your laptop" }),
    line: card.getByText(STEP_CONNECTED_LINE, { exact: true }),
    paragraph: card.getByText(CONNECT_PARAGRAPH, { exact: true }),
  };
}

test("Grace logs her laptop in with no user name, hides her first day, and on a reload Your sessions says her laptop is connected but not linked (#1535)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  const token = await connectGracesLaptop(request, baseURL!);
  // Her first day hidden, as Hide does: the global setup stores it hidden already, so this keeps it so.
  const hidden = await request.put(new URL("/api/me/first-day", baseURL).toString(), {
    headers: { Authorization: `Bearer ${token}` },
    data: { dismissed: true },
  });
  expect(hidden.ok()).toBe(true);

  await signIn(GRACE, ACME);
  await page.goto("/me");
  await page.reload();
  await expect(page.getByRole("button", { name: "Show your first day again" })).toBeVisible();
  const sessions = page.getByRole("region", { name: "Your sessions" });
  await expect(
    sessions.getByText(
      "Your laptop is connected, but its user name isn't linked to you yet, so its sessions can't show here.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(sessions.getByText(/connect your laptop there/)).toHaveCount(0);

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
  }

  // With her first day showing (this page's read only, so her stored flag stays hidden for the other tests), step 2's
  // Connect step says the same (#1551), as she still has to link. Where the line sits is MeConnectStep.test.tsx's.
  await showFirstDay(page);
  await findingsSeen(page);
  await page.reload();
  const step = step2(page);
  await expect(step.card.getByText(/^Step 2 of 2 · optional/)).toBeVisible();
  await expect(step.line).toBeVisible();
  await expect(step.heading).toBeVisible();
  await expect(
    step.card.getByText(`guard-local login --team ${ACME.id}`, { exact: true }),
  ).toBeVisible();

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect(step.line).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
});

/**
 * How long the #1556 case holds Your sessions' read: inside step 2's wait for it (READ_WAIT_MS, 1 s, #1588), as the
 * other specs' held reads inside a page's wait are. Past it, the step shows without the line, which then comes in under
 * the heading (the #1587 case).
 */
const SESSIONS_DELAY_MS = 300;
/** How long after that answer the #1556 case still finds the paragraph where it first showed: the ticket's 1 s. */
const AFTER_ANSWER_MS = 1_000;
/** The step's 12px paragraph gap (#1557): heading to line, and line to paragraph. */
const STEP_GAP_PX = 12;

/** Checks the line sits under the heading and over the paragraph, the step's 12px gap on each side, at `width`. */
async function expectLineGaps(
  { heading, line, paragraph }: ReturnType<typeof step2>,
  width: number,
) {
  const [headingBox, lineBox, paragraphBox] = await Promise.all(
    [heading, line, paragraph].map(async (l) => (await l.boundingBox())!),
  );
  const above = lineBox!.y - (headingBox!.y + headingBox!.height);
  const under = paragraphBox!.y - (lineBox!.y + lineBox!.height);
  expect(
    Math.abs(above - STEP_GAP_PX),
    `the heading-to-line gap at ${width}px: ${above}`,
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(under - STEP_GAP_PX),
    `the line-to-paragraph gap at ${width}px: ${under}`,
  ).toBeLessThanOrEqual(1);
}

test("Grace's step 2 waits for a slow sessions read, so nothing in her Connect step drops when the connected line arrives, and the line has the step's paragraph gap round it (#1556, #1557)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  await connectGracesLaptop(request, baseURL!);

  await showFirstDay(page);
  await findingsSeen(page);
  await page.route("**/api/me/sessions", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await new Promise((resolve) => setTimeout(resolve, SESSIONS_DELAY_MS));
    await route.fallback();
  });
  // The line sits under the heading (#1587), so the paragraph under the line is what would drop.
  await recordFirstTop(page, CONNECT_PARAGRAPH, { tag: "p" });
  await signIn(GRACE, ACME);
  await page.setViewportSize({ width: 1024, height: 900 });
  const answered = page.waitForResponse(
    (res) => res.request().method() === "GET" && new URL(res.url()).pathname === "/api/me/sessions",
  );
  await page.goto("/me");

  const step = step2(page);
  await (await answered).finished();
  await expect(step.line).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, AFTER_ANSWER_MS));
  // Where the paragraph first showed is where it is a second after the answer: the line was over it from its first paint.
  await expectAtFirstTop(step.paragraph, { read: "GET /api/me/sessions", ms: SESSIONS_DELAY_MS });

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectLineGaps(step, width);
  }
});

test("Grace's step 2 shows Connect your laptop when her first sessions read is refused, and a Retry that finds her laptop brings the connected line in under the heading without moving it (#1587)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  await connectGracesLaptop(request, baseURL!);

  await showFirstDay(page);
  await findingsSeen(page);
  // Her first sessions read is refused; the ones after it are the server's.
  let refused = false;
  await page.route("**/api/me/sessions", async (route) => {
    if (route.request().method() !== "GET" || refused) return route.fallback();
    refused = true;
    await route.fulfill({ status: 500, json: { error: "boom" } });
  });
  await signIn(GRACE, ACME);
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/me");

  const step = step2(page);
  await expect(step.heading).toBeVisible();
  await expect(step.line).toHaveCount(0);
  const sessions = page.getByRole("region", { name: "Your sessions" });
  const retry = sessions.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  // Its top in the page, not the window: pressing Retry, under Your sessions, scrolls the page to it.
  const pageTop = (h: HTMLElement | SVGElement) => h.getBoundingClientRect().top + window.scrollY;
  const before = await step.heading.evaluate(pageTop);

  await retry.click();
  await expect(step.line).toBeVisible();
  const after = await step.heading.evaluate(pageTop);
  expect(
    Math.abs(after - before),
    `the heading moved from ${before} to ${after}`,
  ).toBeLessThanOrEqual(1);

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect(step.line).toBeVisible();
    await expectLineGaps(step, width);
    await expectNoSidewaysScroll(page);
  }
});

/** How long the #1591 case holds Your sessions' read: past step 2's wait for it (READ_WAIT_MS, 1 s, #1588). */
const HELD_SESSIONS_MS = 2_500;

test("Grace opens /me#connect-laptop at 390px with a slow sessions read: step 2's card comes into view before it answers, and stays put when it does (#1591)", async ({
  page,
  signIn,
}) => {
  await showFirstDay(page);
  await findingsSeen(page);
  let sessionsAnswered = false;
  await page.route("**/api/me/sessions", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await new Promise((resolve) => setTimeout(resolve, HELD_SESSIONS_MS));
    await route.fallback();
  });
  await signIn(GRACE, ACME);
  // A narrow, short window, so step 2's card starts below it: Me opened at its top doesn't show it.
  await page.setViewportSize({ width: 390, height: 700 });
  const answered = page
    .waitForResponse(
      (res) =>
        res.request().method() === "GET" && new URL(res.url()).pathname === "/api/me/sessions",
    )
    .then((res) => {
      sessionsAnswered = true;
      return res;
    });
  await page.goto("/me#connect-laptop");

  // The Connect step shows once the wait for the sessions runs out, and the page lands on its card then: at its top, a
  // little of the card shows at the window's bottom, so the scroll, not the card in view, is what says it landed.
  const step = step2(page);
  await expect(step.heading).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(sessionsAnswered, "the sessions read answered before the page landed").toBe(false);
  await expect(step.card).toBeInViewport();
  const windowTop = (card: HTMLElement | SVGElement) => card.getBoundingClientRect().top;
  const before = await step.card.evaluate(windowTop);

  await (await answered).finished();
  await expect(
    page.getByRole("region", { name: "Your sessions" }).getByText("Loading your sessions…"),
  ).toHaveCount(0);
  const after = await step.card.evaluate(windowTop);
  expect(Math.abs(after - before), `the card moved from ${before} to ${after}`).toBeLessThanOrEqual(
    1,
  );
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
 * Answers the first-day start read with GitHub connected, the rest as the server says, so Guard's first step is Done
 * and its card shows on Me: Bluebird has done none of Guard's steps (unless a Setup test linked one), and Linus has no
 * Device to start it.
 */
const connectGitHub = (page: Page) =>
  page.route("**/api/me/first-day/start", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as FirstDayStartBody;
    await route.fulfill({
      response,
      json: { ...body, githubConnected: true } satisfies FirstDayStartBody,
    });
  });

/**
 * The reads Your modules waits on, each answered in full: the Team's start (the first-day start read and the Overview,
 * #1391) and, for Guard's laptop step, the Admin's own laptop (the Team's Devices, for an Admin with a Laptop profile).
 * Start it before Me opens. Until they answer, no card shows, so a card's absence proves nothing.
 */
function yourModulesReads(page: Page) {
  const paths = ["/api/me/first-day/start", "/api/overview", "/api/team/devices"];
  return Promise.all(
    paths.map(async (path) => {
      const response = await page.waitForResponse(
        (res) => res.request().method() === "GET" && new URL(res.url()).pathname === path,
      );
      await response.finished();
    }),
  );
}

/** A step's link, the one control in its item. */
const stepLink = (item: Locator) => item.getByRole("link");

/**
 * The accessibility floor on a step at each width: no sideways scroll, its link a 44px target, and the ring round the
 * whole item while the link has keyboard focus (#1225).
 */
async function expectFloor(page: Page, item: Locator) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets([stepLink(item)]);
  }
  await expectRings(page, [item], stepLink);
}

test("Ada, Acme's Admin with no Laptop profile, sees no Connect step (story 4)", async ({
  page,
  signIn,
}) => {
  await signIn(ADA, ACME);
  await page.goto("/me");

  // Your sessions loads with the page's read, so by then the first day, step or not, has too.
  await expect(page.getByRole("region", { name: "Your sessions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect your laptop" })).toHaveCount(0);
  await expect(page.getByText(/^guard-local login /)).toHaveCount(0);
});

/**
 * What the ring round a step holds: the link's box (its padding included), one box per line the link sits on, and the
 * "(optional)" after it, whether the link draws a ring of its own, and how many lines the step's words take.
 */
const stepInside = (item: Locator) =>
  item.evaluate((li) => {
    const box = (r: DOMRect) => ({ top: r.top, right: r.right, bottom: r.bottom, left: r.left });
    const link = li.querySelector("a")!;
    const texts: Text[] = [];
    const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) texts.push(walker.currentNode as Text);
    const rects = (node: Text) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects());
    };
    const optional = texts.find((t) => t.data.includes("(optional)"))!;
    const range = document.createRange();
    range.setStart(optional, optional.data.indexOf("("));
    range.setEnd(optional, optional.data.indexOf(")") + 1);
    return {
      link: box(link.getBoundingClientRect()),
      linkLines: Array.from(link.getClientRects()).map(box),
      linkOutline: getComputedStyle(link).outlineStyle,
      optional: box(range.getBoundingClientRect()),
      lines: new Set(texts.flatMap((t) => rects(t).map((rect) => Math.round(rect.top)))).size,
    };
  });

test("Ada, Acme's Admin with no Laptop profile, tabs to Use a Laptop profile on your laptop at 390px, and the ring goes round the whole step, (optional) included (#1225)", async ({
  page,
  signIn,
}) => {
  await signIn(ADA, ACME);
  await page.goto("/me");

  const item = laptopItem(page, "Use a Laptop profile on your laptop");
  await expect(item).toHaveText(/^Use a Laptop profile on your laptop \(optional\)$/);
  await expect(stepLink(item)).toHaveAttribute("href", "/setup#setup-laptop-profiles");
  await expectFloor(page, item);

  // At 390px the step wraps: "(optional)" goes under the link's words, or after the last of them where the link wraps
  // itself, as the font sets it. The ring, the item's, holds every line of it, and the link draws none of its own.
  await page.setViewportSize({ width: 390, height: 900 });
  await expectRings(page, [item], stepLink);
  const grow = await ringGrow(item);
  const ring = await ringBox(item, grow);
  const { link, linkOutline, optional, lines } = await stepInside(item);
  expect(lines).toBeGreaterThan(1);
  expect(linkOutline).toBe("none");
  for (const [what, inside] of [
    ["the link", link],
    ["(optional)", optional],
  ] as const) {
    expect(inside.top, `${what}'s top`).toBeGreaterThanOrEqual(ring.top);
    expect(inside.bottom, `${what}'s bottom`).toBeLessThanOrEqual(ring.bottom);
    expect(inside.left, `${what}'s left`).toBeGreaterThanOrEqual(ring.left);
    expect(inside.right, `${what}'s right`).toBeLessThanOrEqual(ring.right);
  }

  // Tabbed to from the step before it, focus scrolls the step into view so its whole ring stops above the closed Ask
  // Warden strip across the window's bottom, not only the link: "(optional)", on the line under it, and the ring's
  // bottom edge were left under the strip (#1248). The page is scrolled so the link's last line sits just above the
  // strip, its ring reaching under it, where the browser saw the link in view and didn't scroll: the strip's top midway
  // between the link's bottom and the ring's, however far below the link the font leaves the ring (#1449).
  const stripTop = await windowBottomEdge(page);
  const midway = ((await stepInside(item)).link.bottom + (await ringBox(item, grow)).bottom) / 2;
  await blurAndScrollBy(page, midway - stripTop);
  // Preconditions, true by the scroll above, not the test's proof: they guard the setup if the layout moves.
  expect((await stepInside(item)).link.bottom, "the link, above the strip").toBeLessThan(stripTop);
  expect((await ringBox(item, grow)).bottom, "the ring, reaching under the strip").toBeGreaterThan(
    stripTop,
  );
  await focusInPlace(stepLink(item.locator("xpath=preceding-sibling::li[1]")));
  await page.keyboard.press("Tab");
  await expect(stepLink(item)).toBeFocused();
  expect((await ringBox(item, grow)).bottom, "the ring's bottom").toBeLessThanOrEqual(stripTop);
});

test("Ada, Acme's Admin with no Laptop profile, presses Use a Laptop profile on your laptop and lands on Setup's Laptop profiles, where Acme laptops offers Use on my laptop (#1248)", async ({
  page,
  signIn,
}) => {
  await signIn(ADA, ACME);

  const link = stepLink(laptopItem(page, "Use a Laptop profile on your laptop"));
  for (const width of WIDTHS) {
    await page.goto("/me");
    // A short window, so Setup's Laptop profiles section starts below it unless the page lands there.
    await page.setViewportSize({ width, height: 500 });
    await link.click();
    await expect(page).toHaveURL(/\/setup#setup-laptop-profiles$/);
    const heading = page.getByRole("heading", { level: 2, name: "Laptop profiles" });
    await expect(heading).toBeInViewport();
    const give = page.getByRole("button", { name: "Use Acme laptops on my laptop", exact: true });
    await expect(give).toHaveText("Use on my laptop");
    await expect(give).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
});

test("#1264: at 390px, Ada, Acme's Admin, clicks the bottom of the wrapped Use a Laptop profile on your laptop link's box and lands on Setup's Laptop profiles", async ({
  page,
  signIn,
}) => {
  await signIn(ADA, ACME);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/me");

  const item = laptopItem(page, "Use a Laptop profile on your laptop");
  const link = stepLink(item);
  await expect(link).toHaveAttribute("href", "/setup#setup-laptop-profiles");
  // In the window's middle, clear of the closed Ask Warden strip across its bottom.
  await link.evaluate((a) => a.scrollIntoView({ block: "center" }));
  // At 390px the step wraps, "(optional)" on a line under one of the link's lines (its words', or its first where the
  // link wraps itself, as the font sets it), inside that line's bottom padding: a click there, 2px above the bottom of
  // that line's box (its padding included), over "(optional)", follows the link.
  const { lines, linkLines, optional } = await stepInside(item);
  expect(lines).toBeGreaterThan(1);
  // The line whose bottom padding, 2px above its bottom, reaches over "(optional)"'s top: where the click lands.
  const above = linkLines.find((line) => line.top < optional.top && line.bottom - 2 > optional.top);
  if (!above) throw new Error("no line of the link has (optional) inside its bottom padding");
  const left = Math.max(above.left, optional.left);
  const right = Math.min(above.right, optional.right);
  expect(right).toBeGreaterThan(left);
  await page.mouse.click((left + right) / 2, above.bottom - 2);
  await expect(page).toHaveURL(/\/setup#setup-laptop-profiles$/);

  // #1264's own case: a click 2px above the bottom of the link's last line's box, in its bottom padding, follows the
  // link too. With this font nothing sits under the last line, so the click above is the one that fails without the
  // link's positioning; this one keeps the last line's padding a target, as docs/design.md's Your modules row says.
  await page.goto("/me");
  await link.evaluate((a) => a.scrollIntoView({ block: "center" }));
  const last = (await stepInside(item)).linkLines.at(-1);
  if (!last) throw new Error("the link has no line boxes");
  await page.mouse.click((last.left + last.right) / 2, last.bottom - 2);
  await expect(page).toHaveURL(/\/setup#setup-laptop-profiles$/);
});

test("Linus, Bluebird's Admin in a Team with no Laptop profile, presses Add a Laptop profile and lands on Setup's Laptop profiles (#1214)", async ({
  page,
  signIn,
}) => {
  await connectGitHub(page);
  await signIn(BLUEBIRD.admin, BLUEBIRD);
  await page.goto("/me");

  const item = laptopItem(page, "Add a Laptop profile");
  await expect(item).toHaveText(/^Add a Laptop profile \(optional\)$/);
  const link = item.getByRole("link");
  await expect(link).toHaveAttribute("href", "/setup#setup-laptop-profiles");
  await expectFloor(page, item);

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

test("Emmy logs her laptop in, and on a reload her Guard card's Connect your laptop is Done and lands on her Connect step (story 4, #1214)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  test.setTimeout(LOGIN_TEST_TIMEOUT_MS);
  // Me open before her laptop logs in: once the Team's Devices and its start have answered, she has none, and Maple has
  // done none of Guard's steps, so Guard's card doesn't show: a module shows once one of its steps is Done (#1358).
  await signIn(EMMY, MAPLE);
  const reads = yourModulesReads(page);
  await page.goto("/me");
  await reads;
  await expect(page.getByRole("region", { name: "Your sessions" })).toBeVisible();
  await expect(guardCard(page)).toHaveCount(0);
  const item = laptopItem(page, "Connect your laptop");

  // Her laptop logs in to Maple over HTTP, as `guard-local login` calls it, and she approves its code as /device would.
  const started = await startLogin(request, baseURL!, MAPLE);
  const token = await sessionToken(await signingKey(), baseURL!, EMMY, MAPLE, "admin");
  await approveCode(request, baseURL!, token, started.user_code);
  expect((await issuedToken(request, baseURL!, started.device_code)).device_token).toBeTruthy();

  // Done is read when Me loads: the page open since shows it only on a reload. Her own Device alone starts Guard's card.
  await page.reload();
  await expect(item).toHaveText(/^Connect your laptop \(optional\) Done$/);
  // Her login sent no user name, so the Device has no link: Your sessions says so rather than "connect below" (#1224).
  await expect(
    page
      .getByRole("region", { name: "Your sessions" })
      .getByText(
        "Your laptop is connected, but its user name isn't linked to you yet, so its sessions can't show here.",
        { exact: true },
      ),
  ).toBeVisible();
  const link = item.getByRole("link");
  await expect(link).toHaveAttribute("href", "/me#connect-laptop");
  await expectFloor(page, item);

  // A narrow, short window at the page's top, so the Connect step starts below it until the link lands there.
  await page.setViewportSize({ width: 390, height: 500 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const heading = page.getByRole("heading", { level: 3, name: "Connect your laptop" });
  await expect(heading).not.toBeInViewport();
  await link.click();
  await expect(page).toHaveURL(/\/me#connect-laptop$/);
  await expect(heading).toBeInViewport();
});
