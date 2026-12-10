// The Me page (People spec #561, stories 5 to 8; spec #1275, stories 3 and 4): Mae, Hazel's Member whom the global
// setup never opens Warden as, makes her first visit here. It opens Me on her first-day path at step 2 of 2, as Hazel
// has run no Scan and step 1 waits on it (#1533), and her header shows Findings and Me until she hides it (#1379);
// /me#connect-laptop opens step 2,
// where she links her laptop user name, and the pseudonym Me shows is the one the hook stores for an event sent with
// that name; she hides the first day and brings it back, each kept across a reload; her next visit lands on Me while it
// shows, and by her Role once she's hidden it. Then (story 8) a session she ends is judged with Hazel's own model, and
// Your sessions lists it, with its Finding, which opens in the detail card. Hazel's hook is at the Content tier
// (`seedHazelHook`). The second test needs the first one's link, so the file runs in order and stops at a failure.
// Grete, Fir's Lead, lands on her path at step 1, as Fir has a Scan she hasn't seen, and opening its Findings sets her
// up (story 3, #1533); Joan, Fir's Member, opens the Findings with her path hidden, and step 1 is done once she shows it
// again (#1553); with Fir answered as never scanned, Grete follows step 1's Scan now to Setup and starts one (story
// 4, #1388). Then Ada, Acme's Admin, watches a Scan
// on her path's step 3 (story 9). Ada's path done, You're set up says what's next, Your modules under it (story 12).
// A new Admin's path shows what Warden reads and keeps under her steps, linked to the README (story 13). A Team
// creator's Team of one skips step 4 with It's just me for now and is set up (#1533). Last, the
// sections under a path (Your modules, Your sessions, an Admin's Connect card) sit in the step card's column (#1413),
// and Your sessions doesn't move when an Admin's Your modules arrives above it (#1399).
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import type {
  CoverageSummaryBody,
  FirstDayBody,
  FirstDayStartBody,
  MeBody,
  RuleTopic,
} from "@warden/contracts";
import { createPool } from "../server/src/database.ts";
import { createLogger } from "../server/src/log.ts";
import { createAgentSessions } from "../server/src/modules/guard/agent-sessions.ts";
import { createWithTeam } from "../server/src/with-team.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expectAtFirstTop, recordFirstTop } from "./first-top.ts";
import {
  ADA,
  e2eDatabase,
  EMMY,
  expect,
  FIR,
  FIR_REPO,
  GRETE,
  HAZEL,
  HAZEL_DEVELOPER,
  HAZEL_SESSION_EVENTS,
  HAZEL_VERDICT,
  hazelFindings,
  JOAN,
  MAE,
  MAPLE,
  MARLYN,
  sendHazelSession,
  signInWithNoTeamOn,
  test,
} from "./session.ts";

test.describe.configure({ mode: "serial" });

const WIDTHS = [390, 1024, 1600] as const;

/** Mae's laptop user name: sent once to link it, and in the hook's header; stored only as a pseudonym, never shown. */
const MAE_DEVELOPER = "mae-e2e-laptop";

/** The pseudonym Hazel's hook stored for `sessionId`'s events, read as warden_app inside withTeam. */
async function storedDeveloper(sessionId: string): Promise<string | null | undefined> {
  const { host, port, database } = e2eDatabase();
  const pool = createPool(
    createLogger(() => {}),
    { host, port, user: "warden_app", database, max: 1 },
  );
  try {
    const record = await createAgentSessions({ withTeam: createWithTeam(pool) }).record(
      HAZEL.id,
      sessionId,
    );
    return record?.developer;
  } finally {
    await pool.end();
  }
}

/**
 * How far the page's last element, the end of Your sessions, runs below the top of the closed Ask Warden button's
 * dock once the page is scrolled to its foot: 0 or less when nothing of it sits under the button. At 390px the dock
 * is a strip across the window's bottom (#424), so the whole page must end above it. Waits for the section to load
 * first, since what ends it changes once it answers.
 */
async function footUnderAskWarden(page: Page): Promise<number> {
  const section = page.getByRole("region", { name: "Your sessions" });
  await expect(section.getByText("Loading your sessions…")).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const end = (await section.locator(":scope > :last-child").boundingBox())!;
  const dock = (await page.locator(".ask-warden-dock").boundingBox())!;
  return end.y + end.height - dock.y;
}

/** Me's first-day path: its column of steps, a step's button in it by its title, and the shown step's card. */
function firstDayPath(page: Page) {
  const firstDay = page.getByRole("region", { name: "Your first day" });
  const column = firstDay.getByRole("list", { name: "Your steps" });
  return {
    firstDay,
    column,
    step: (title: string) => column.getByRole("button", { name: new RegExp(`^${title}`) }),
    // The step card: once the path is done, You're set up is a second region under it (#1391).
    card: firstDay.locator(".path-card"),
    setUp: firstDay.getByRole("region", { name: "You're set up" }),
  };
}

/**
 * Me's sections under the path sit in the step card's column at `width` (#1413): each part's left edge at the card's
 * (within 1px), its right edge no further right than the card's, and its top below the card's foot. From 760px that's
 * the path's right-hand column; under 760px, where the column stacks above the card, the card's own left edge.
 */
async function expectInCardColumn(card: Locator, parts: Record<string, Locator>, width: number) {
  const column = (await card.boundingBox())!;
  for (const [what, part] of Object.entries(parts)) {
    const box = (await part.boundingBox())!;
    expect(Math.abs(box.x - column.x), `${what}'s left edge at ${width}px`).toBeLessThanOrEqual(1);
    expect(box.x + box.width, `${what}'s right edge at ${width}px`).toBeLessThanOrEqual(
      column.x + column.width + 1,
    );
    expect(box.y, `${what}'s top at ${width}px`).toBeGreaterThanOrEqual(column.y + column.height);
  }
}

/** Your sessions on Me: its region, its h2, and its line under the h2 once it has answered. */
function yourSessions(page: Page) {
  const section = page.getByRole("region", { name: "Your sessions" });
  return {
    section,
    heading: section.getByRole("heading", { level: 2, name: "Your sessions" }),
    line: section.locator(":scope > h2 + *"),
    loaded: () => expect(section.getByText("Loading your sessions…")).toHaveCount(0),
  };
}

/** An Admin's path's start with steps 1 to 3 Done and step 4, Invite your Team, not. */
const ADMIN_STEP_4: FirstDayStartBody = {
  productAdded: false,
  scanRun: true,
  hasFinding: true,
  githubConnected: true,
  reposChosen: true,
  invited: false,
  findingsSeen: false,
  inviteSkipped: false,
};

/** The path's start answered in the browser at an Admin's step 4. */
const atAdminStep4 = (page: Page) =>
  page.route("**/api/me/first-day/start", (route) => route.fulfill({ json: ADMIN_STEP_4 }));

/**
 * Shows Ada's first day: her stored one is hidden (the global setup), so the page's read and /api/me answer it shown,
 * leaving the stored flag as it is.
 */
async function showFirstDay(page: Page) {
  await page.route("**/api/me/first-day", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as FirstDayBody;
    await route.fulfill({ response, json: { ...body, dismissed: false } satisfies FirstDayBody });
  });
  await page.route("**/api/me", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as MeBody;
    await route.fulfill({ response, json: { ...body, firstDayShown: true } satisfies MeBody });
  });
}

/** The header's page links. */
const headerLinks = (page: Page) =>
  page.getByRole("banner").getByRole("navigation", { name: "Pages" }).getByRole("link");

const EVERY_PAGE = ["Findings", "Overview", "Products", "People", "Setup", "Me"];

/** The Ask Warden panel and its closed button: neither shows while a first-day path does. */
function askWarden(page: Page) {
  return page
    .getByRole("button", { name: /^Ask Warden/ })
    .or(page.getByRole("complementary", { name: "Ask Warden" }));
}

test("a first visit before her Team's first Scan opens Me at step 2 of the path, step 1 waiting; step 2's link shows the hook's pseudonym and marks it done; hiding and showing stay across reloads (stories 5 to 7; spec #1275 story 4)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  await signIn(MAE, HAZEL);
  await page.setViewportSize({ width: 390, height: 844 });

  // Spec #1275's story 4: the first visit opens Me on her path. Hazel has run no Scan, so step 1 waits on her Admin and
  // the path opens at step 2 (#1533). Ask Warden waits while the path shows; "Where to go next" and "Hide this" are gone.
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  const { firstDay, column, step, card } = firstDayPath(page);
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings",
    "Link your laptop (optional)",
  ]);
  await expect(step("Link your laptop")).toHaveAttribute("aria-current", "step");
  await expect(card).toHaveAccessibleName("Link your laptop");
  await expect(card.getByText(/^Step 2 of 2/)).toHaveText("Step 2 of 2 · optional");

  // #1533: step 1 says it waits on her Admin's first Scan, and its link is a secondary button.
  await step("See your Team's Findings").click();
  await expect(card).toHaveAccessibleName("See your Team's Findings");
  await expect(card.getByText(/^Step 1 of 2/)).toHaveText("Step 1 of 2 · waiting");
  await expect(
    card.getByText("Waiting on your Admin's first Scan.", { exact: true }),
  ).toBeVisible();
  const findings = card.getByRole("link", { name: "See your Team's Findings" });
  await expect(findings).toHaveAttribute("href", "/findings");
  await expect(findings).toHaveClass(/\bsecondary\b/);
  await expect(page.getByRole("list", { name: "Where to go next" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hide this" })).toHaveCount(0);
  await expect(askWarden(page)).toHaveCount(0);
  // Spec #1275's story 5 (#1379): her header shows only the pages her path has reached, Findings and Me, until Hazel's
  // first Scan.
  await expect(headerLinks(page)).toHaveText(["Findings", "Me"]);

  // The accessibility floor on step 1's controls: the header's two links, the column's steps, the card's link and What
  // does this mean?, Next step, and I know my way around; nothing scrolls sideways at any width.
  const hide = firstDay.getByRole("button", { name: "I know my way around: show every page" });
  const stepOne = [
    ...(await headerLinks(page).all()),
    ...(await column.getByRole("button").all()),
    findings,
    card.locator("summary", { hasText: "What does this mean?" }),
    card.getByRole("button", { name: "Next step →" }),
    hide,
  ];
  await expectTargets(stepOne);
  await expectRings(page, stepOne);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `step 1, at ${width}px`).toBeLessThanOrEqual(width);
  }

  // #1264: at 390px, a click 2px above the bottom of the link's box, its padding included, still goes to Findings.
  await page.setViewportSize({ width: 390, height: 844 });
  await findings.evaluate((a) => a.scrollIntoView({ block: "center" }));
  const box = (await findings.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 2);
  await expect(page).toHaveURL(/\/findings$/);

  // /me#connect-laptop opens the path at step 2 and brings its card into view, in a short window where it would start
  // below the fold. On a real host Me renders after the browser's own jump to the anchor, which then finds nothing:
  // Clerk loads from its own host first. A held /api/me stands in for that, as connect-laptop.spec.ts's Emmy test does.
  await page.setViewportSize({ width: 390, height: 500 });
  await page.route("**/api/me", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await route.continue();
  });
  await page.goto("about:blank");
  await page.goto("/me#connect-laptop");
  await expect(card).toHaveAccessibleName("Link your laptop");
  await expect(card.getByText(/^Step 2 of 2/)).toHaveText("Step 2 of 2 · optional");
  await expect(card).toBeInViewport();
  await expect
    .poll(() => page.evaluate(() => window.scrollY), { message: "scrolled to step 2's card" })
    .toBeGreaterThan(0);
  await expect(page.locator("#connect-laptop")).toHaveCount(1);
  await expect(card).toHaveAttribute("id", "connect-laptop");
  await page.unroute("**/api/me");

  // Step 2's card holds the link form, on the accessibility floor; How do I find it? (#635) opened so its steps are
  // measured too (its words are Me.test.tsx's).
  const field = card.getByRole("textbox", { name: "Your laptop user name" });
  const link = card.getByRole("button", { name: "Link" });
  const findIt = card.locator("summary", { hasText: "How do I find it?" });
  await expectTargets([field, link, findIt]);
  await expectRings(page, [field, link, findIt]);
  await findIt.click();
  await expect(card.locator("details.link-help")).toHaveAttribute("open", "");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `step 2, at ${width}px`).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // Story 5: Mae links her laptop user name, and Me shows the first 8 hex digits of the hook's pseudonym for it; step 2
  // shows done, with no reload.
  await field.fill(MAE_DEVELOPER);
  await link.click();
  const linked = card.getByText(/^Linked on /);
  await expect(linked).toHaveText(
    /^Linked on .+\. Your sessions show under the pseudonym [0-9a-f]{8}\.$/,
  );
  await expect(card.getByText(/^Step 2 of 2/)).toHaveText("Step 2 of 2 · done");
  await expect(step("Link your laptop")).toHaveAccessibleName(/\(done\)$/);
  const shown = await linked.locator("code").textContent();
  const sessionId = randomUUID();
  await sendHazelSession(request, baseURL, sessionId, MAE_DEVELOPER, [
    { hook_event_name: "SessionStart" },
  ]);
  const stored = await storedDeveloper(sessionId);
  expect(stored).toMatch(/^[0-9a-f]{64}$/);
  expect(shown).toBe(stored!.slice(0, 8));

  // Me opened again, at its own address rather than #connect-laptop, opens at step 1, waiting, as it's all that's left
  // (#1533); step 2 is done, still linked, with no field; the user name was never shown back.
  await page.goto("about:blank");
  await page.goto("/me");
  await expect(step("See your Team's Findings")).toHaveAttribute("aria-current", "step");
  await expect(step("Link your laptop")).toHaveAccessibleName(/\(done\)$/);
  await step("Link your laptop").click();
  await expect(linked).toHaveText(new RegExp(`the pseudonym ${shown}\\.$`));
  await expect(field).toHaveCount(0);
  expect(await page.content()).not.toContain(MAE_DEVELOPER);

  // Story 7: I know my way around leaves only Show your first day again, focused, and every page in the header with no
  // reload; Ask Warden is back, and the page's foot (the end of Your sessions) is clear of its closed button at 390px.
  await hide.click();
  const show = page.getByRole("button", { name: "Show your first day again" });
  await expect(show).toBeVisible();
  await expect(show).toBeFocused();
  await expect(firstDay).toHaveCount(0);
  await expect(headerLinks(page)).toHaveText(EVERY_PAGE);
  await expect(page.getByRole("button", { name: /^Ask Warden/ })).toBeVisible();
  await expectTargets([show]);
  await expectRings(page, [show]);
  expect(await footUnderAskWarden(page)).toBeLessThanOrEqual(0);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `hidden, at ${width}px`).toBeLessThanOrEqual(width);
  }

  // Hidden stays hidden after a reload; Show brings the path back, focus on Your first day, and it stays.
  await page.reload();
  await expect(show).toBeVisible();
  await expect(firstDay).toHaveCount(0);
  await show.click();
  await expect(firstDay).toBeVisible();
  await expect(firstDay.getByRole("heading", { level: 2, name: "Your first day" })).toBeFocused();
  await page.reload();
  await expect(firstDay).toBeVisible();
  await expect(show).toHaveCount(0);

  // Spec #1275's story 5: once Me has loaded, her next visit still lands on Me while her first day shows, and by her
  // Role, a Member's Findings, once she's hidden it.
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  await hide.click();
  await expect(show).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(/\/findings$/);
});

test("story 8: Mae's session, judged with Hazel's own model, reads Not covered on Me, and its Finding opens in the detail card naming her pseudonym", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  // The Judge's run starts in a child process after SessionEnd, and waits for its turn behind any other Judge run.
  test.setTimeout(120_000);
  // Mae is linked by the test before. Her session holds the events Hazel's fake model flags; Octavia's isn't hers.
  const mine = randomUUID();
  const notMine = randomUUID();
  await sendHazelSession(request, baseURL, mine, MAE_DEVELOPER, HAZEL_SESSION_EVENTS);
  await sendHazelSession(request, baseURL, notMine, HAZEL_DEVELOPER, [
    { hook_event_name: "SessionStart" },
  ]);
  let flagged: string | undefined;
  await expect
    .poll(
      async () => {
        const finding = (await hazelFindings()).find(
          (f) => f.asset.kind === "agent_session" && f.asset.ref === mine,
        );
        flagged = finding?.id;
        return finding?.rule_id;
      },
      { timeout: 100_000, intervals: [1_000] },
    )
    .toBe(HAZEL_VERDICT.rule_id);
  const pseudonym = await storedDeveloper(mine);
  expect(pseudonym).toMatch(/^[0-9a-f]{64}$/);

  await signIn(MAE, HAZEL);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/me");
  const section = page.getByRole("region", { name: "Your sessions" });
  const row = section.locator(`li.my-session[data-session="${mine}"]`);
  await expect(
    row
      .getByRole("term")
      .filter({ hasText: /^Outcome$/ })
      .locator("xpath=following-sibling::dd[1]"),
  ).toHaveText("Not covered");
  await expect(section.locator(`[data-session="${notMine}"]`)).toHaveCount(0);
  const finding = row.getByRole("button").and(row.locator(`[data-finding="${flagged}"]`));
  await expect(finding).toBeVisible();

  // The listed section at each width: nothing sideways, and the Finding a 44px target with the focus ring.
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectTargets([finding]);
  }
  await expectRings(page, [finding]);

  // Pressing it opens the detail card, whose Session section names her pseudonym, never her user name.
  await finding.click();
  const sessionSection = page.locator(".detail-card").getByRole("region", { name: "Session" });
  await expect(
    sessionSection
      .getByRole("term")
      .filter({ hasText: /^Developer$/ })
      .locator("xpath=following-sibling::dd[1]"),
  ).toHaveText(`pseudonym ${pseudonym!.slice(0, 12)}…`);
  // Not kept in the address: Me stays Me.
  await expect(page).toHaveURL(/\/me$/);
  expect(await page.content()).not.toContain(MAE_DEVELOPER);
});

// Spec #1275, story 3, with #1533: Grete, Fir's Lead, whose first day shows, lands on Me at step 1, as Fir has run a
// Scan whose Findings she hasn't opened; step 1's What does this mean? says what a Scan does (its full words are
// Me.test.tsx's). She opens the Findings from step 1, which marks it seen; back on Me, step 1 is done and You're set up
// shows.
test("a Lead in a Team with a Scan lands on Me at step 1 of her path, opens the Findings from it, and is set up (spec #1275 story 3, #1533)", async ({
  page,
  signIn,
}) => {
  await signIn(GRETE, FIR);
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByRole("banner").locator(".role")).toHaveText("Lead");
  const { column, step, card, setUp } = firstDayPath(page);
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings",
    "Link your laptop (optional)",
  ]);
  await expect(step("See your Team's Findings")).toHaveAttribute("aria-current", "step");
  await expect(card).toHaveAccessibleName("See your Team's Findings");
  await expect(card.getByText(/^Step 1 of 2/)).toHaveText("Step 1 of 2");
  // Step 1 isn't done until she opens the Findings, so she isn't set up yet. Fir has a Scan, so her header shows every
  // page all the same (#1379, #1533 review).
  await expect(setUp).toHaveCount(0);
  await expect(headerLinks(page)).toHaveText(EVERY_PAGE);

  const means = card.locator("details.path-means");
  await expect(means).not.toHaveAttribute("open", "");
  await means.locator("summary", { hasText: "What does this mean?" }).click();
  await expect(means).toHaveAttribute("open", "");
  await expect(means.getByText(/^Warden checks with rules, not an AI model\./)).toBeVisible();
  // Your sessions sits in the step card's column, from 760px right of the steps (#1413).
  const sessions = yourSessions(page);
  await expect(sessions.heading).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectInCardColumn(card, { "Your sessions' h2": sessions.heading }, width);
  }

  // #1533: opening the Findings marks step 1 seen, and her path is done.
  const seen = page.waitForResponse(
    (res) =>
      res.request().method() === "PUT" && new URL(res.url()).pathname === "/api/me/first-day",
  );
  await card.getByRole("link", { name: "See your Team's Findings" }).click();
  await expect(page).toHaveURL(/\/findings$/);
  expect((await seen).status()).toBe(200);
  await expect(headerLinks(page)).toHaveText(EVERY_PAGE);

  await page.goto("/me");
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings (done)",
    "Link your laptop (optional)",
  ]);
  await expect(setUp.getByRole("heading", { level: 3 })).toHaveText("You're set up");
});

// #1553: Joan, Fir's Member, whose first day shows at step 1 as Fir has a Scan, hides her path, then opens the Findings
// from the header. The shell reads no start while it's hidden, so the Findings page reads her own facts and marks step 1
// seen all the same: shown again, step 1 is done. Her first day shows again at the end, as the global setup left it.
test("with the first day hidden, opening the Findings still marks step 1 seen, so it shows done once the path is shown again (#1553)", async ({
  page,
  signIn,
}) => {
  await signIn(JOAN, FIR);
  await page.goto("/me");
  const { firstDay, column, step } = firstDayPath(page);
  await expect(step("See your Team's Findings")).toHaveAttribute("aria-current", "step");
  await expect(step("See your Team's Findings")).not.toHaveAccessibleName(/\(done\)$/);

  await firstDay.getByRole("button", { name: "I know my way around: show every page" }).click();
  const show = page.getByRole("button", { name: "Show your first day again" });
  await expect(show).toBeVisible();

  const seen = page.waitForResponse(
    (res) =>
      res.request().method() === "PUT" && new URL(res.url()).pathname === "/api/me/first-day",
  );
  await headerLinks(page).getByText("Findings", { exact: true }).click();
  await expect(page).toHaveURL(/\/findings$/);
  const sent = await seen;
  expect(sent.request().postDataJSON()).toEqual({ findingsSeen: true });
  expect(sent.status()).toBe(200);

  await headerLinks(page).getByText("Me", { exact: true }).click();
  await show.click();
  await expect(firstDay).toBeVisible();
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings (done)",
    "Link your laptop (optional)",
  ]);
});

// Spec #1275, story 4 (#1388): Grete, Fir's Lead, before her Team's first Scan, runs it from her path. Fir has a Scan,
// so the path's start is answered in the browser with Repos chosen and none run, and Setup's Repos and the Scan's start
// are too, so no Scan of Fir's is started: no other spec reads Fir's Findings, and a real Scan would change them.
test("a Lead in a Team with Repos and no Scan follows Scan now from step 1 on Me to Setup, and starts the Scan (spec #1275 story 4)", async ({
  page,
  signIn,
}) => {
  const asset = { kind: "repo", ref: FIR_REPO.ref } as const;
  let started = false;
  const theScan = () => ({
    id: "8c1f5a0e-3b7d-4e2a-9f61-2d4c8b7a9e30",
    module: "guard",
    state: "queued",
    progress: { current: null, done: [] },
    assets: [asset],
    rules: ["guard/secret-in-repo"],
    queued_at: "2026-12-08T09:00:00.000Z",
    started_at: null,
    ended_at: null,
  });
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({
      json: {
        productAdded: false,
        scanRun: false,
        hasFinding: false,
        githubConnected: true,
        reposChosen: true,
        invited: false,
        findingsSeen: false,
        inviteSkipped: false,
      } satisfies FirstDayStartBody,
    }),
  );
  await page.route("**/api/repos", (route) =>
    route.fulfill({
      json: {
        repos: [
          {
            asset,
            installation_id: 42,
            listed_at: "2026-11-25T09:00:00.000Z",
            last_scan: started ? theScan() : null,
          },
        ],
      },
    }),
  );
  await page.route("**/api/scans", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    started = true;
    return route.fulfill({ status: 202, json: theScan() });
  });
  await signIn(GRETE, FIR);
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByRole("banner").locator(".role")).toHaveText("Lead");
  // With no Scan, step 1 waits and the path opens at step 2 (#1533): she opens step 1 from the column.
  const { card, step } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Link your laptop");
  await step("See your Team's Findings").click();
  await expect(card).toHaveAccessibleName("See your Team's Findings");
  await expect(card.getByText(/^Nothing to see yet/)).toHaveText(
    "Nothing to see yet: your Team's Findings show once its first Scan has run. You can run it: Scan now on Setup.",
  );

  // Dressed as Findings' own Scan now (#1388's verify): a 44px target in the accent, with the solid focus ring.
  const link = card.getByRole("link", { name: "Scan now" });
  await expectTargets([link]);
  await expectRings(page, [link]);
  const accent = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(link).toHaveCSS("color", accent);

  await link.click();
  await expect(page).toHaveURL(/\/setup#setup-repos$/);
  const repos = page.getByRole("region", { name: "Repos" });
  const scanNow = repos.getByRole("button", { name: "Scan now" });
  await expect(scanNow).toBeInViewport();
  await scanNow.click();
  await expect(repos.getByRole("status")).toHaveText("Starting the Scan…");
});

// Spec #1275, story 9: Ada, Acme's Admin, whose first day shows, watches a Scan of three Repos on her path's step 3, as
// Setup's panel shows it. The e2e server can't read a Repo, so, as Setup's progress test does, `GET /api/repos`, the
// path's start and What Warden checked are answered in the browser, each with the Scan as far as the test has moved it:
// the second of three Repos being read, then done. Her stored first day stays hidden (the global setup).
test("an Admin on her path's step 3 watches a Scan of three Repos, then sees its result, step 3 Done and the card still on step 3, with no reload (spec #1275 story 9)", async ({
  page,
  signIn,
}) => {
  // The page reads the Repos again only every 5 s.
  test.setTimeout(60_000);
  const ref = (name: string) => `https://github.com/acme/${name}`;
  const asset = (name: string) => ({ kind: "repo" as const, ref: ref(name) });
  const THREE = ["robot-arm", "planner", "docs-site"];
  const read = (name: string, found: number) => ({ asset: asset(name), outcome: "read", found });
  const progressAt = [
    { state: "running", progress: { current: asset("planner"), done: [read("robot-arm", 1)] } },
    {
      state: "done",
      progress: {
        current: null,
        done: [read("robot-arm", 1), read("planner", 0), read("docs-site", 2)],
      },
    },
  ];
  /** How far the Scan is: the second Repo being read, then done. */
  let at = 0;
  const ended = () => at === 1;
  await page.route("**/api/repos", (route) =>
    route.fulfill({
      json: {
        repos: THREE.map((name) => ({
          asset: asset(name),
          installation_id: 42,
          listed_at: "2026-11-25T09:00:00.000Z",
          last_scan: {
            id: "5d0c8a8e-6c39-4f7e-9f0b-8d1f4c3a2b10",
            module: "guard",
            ...progressAt[at]!,
            assets: THREE.map(asset),
            rules: ["guard/secret-in-repo"],
            queued_at: "2026-12-08T09:00:00.000Z",
            started_at: "2026-12-08T09:00:20.000Z",
            ended_at: ended() ? "2026-12-08T09:01:00.000Z" : null,
          },
        })),
      },
    }),
  );
  // The path's start: GitHub connected and Repos chosen, so it opens at step 3; the Scan has run once it's done.
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({
      json: {
        productAdded: false,
        scanRun: ended(),
        hasFinding: ended(),
        githubConnected: true,
        reposChosen: true,
        invited: false,
        findingsSeen: false,
        inviteSkipped: false,
      } satisfies FirstDayStartBody,
    }),
  );
  // What the Scan checked: three Rules over the three Repos, one found something, two passed.
  const rule = (id: string, topic: RuleTopic, found: boolean) => ({
    rule_id: `guard/${id}`,
    topic,
    title: id,
    found: found ? [asset("robot-arm")] : [],
    passed: (found ? THREE.slice(1) : THREE).map(asset),
    not_checked: [],
  });
  await page.route("**/api/guard/coverage", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as CoverageSummaryBody;
    await route.fulfill({
      response,
      json: {
        ...body,
        last_scan: {
          id: "5d0c8a8e-6c39-4f7e-9f0b-8d1f4c3a2b10",
          started_at: "2026-12-08T09:00:20.000Z",
          repos: THREE.map(asset),
          rules: [
            rule("secret-in-repo", "secrets", true),
            rule("agent-can-read-env", "agent_permissions", false),
            rule("mcp-server-unpinned", "agent_tools", false),
          ],
        },
      } satisfies CoverageSummaryBody,
    });
  });
  await showFirstDay(page);
  await signIn(ADA);
  await page.goto("/me");

  const { step, card } = firstDayPath(page);
  const status = card.getByRole("status");
  const bar = card.getByRole("progressbar", { name: "Scan progress" });
  const lines = card.locator(".scan-progress-repos li");
  const CHECKING_FOR = "Checking for: secrets, agent permissions and agent tools.";
  await expect(card).toHaveAccessibleName("Run your first Scan");
  await expect(status).toHaveText(`Checking ${ref("planner")} · 2 of 3 Repos`);
  await expect(bar).toHaveAttribute("aria-valuetext", "1 of 3 Repos");
  await expect(lines).toHaveText([
    `✓${ref("robot-arm")} 1 Finding`,
    `…${ref("planner")} checking`,
    `·${ref("docs-site")}`,
  ]);
  await expect(card.getByText(CHECKING_FOR)).toBeVisible();
  // The panel stands in for What you'll get and the step's link while the Scan is under way.
  await expect(card.getByText("What you'll get:")).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Scan now on Setup" })).toHaveCount(0);

  at = 1;
  await expect(status).toHaveText("Scan done.", { timeout: 10_000 });
  await expect(bar).toHaveAttribute("aria-valuenow", "3");
  await expect(lines).toHaveText([
    `✓${ref("robot-arm")} 1 Finding`,
    `✓${ref("planner")} clean`,
    `✓${ref("docs-site")} 2 Findings`,
  ]);
  // The start read again says the Scan ran: step 3 is Done, with what it checked, and the card stays on it.
  await expect(card.getByText(/^Step 3 of 4/)).toHaveText("Step 3 of 4 · done");
  await expect(card).toHaveAccessibleName("See your Findings");
  await expect(step("See your Findings")).toHaveAttribute("aria-current", "step");
  await expect(card.locator(".path-get")).toHaveText(
    "Done. Last Scan: 3 Repos, 3 Rules in secrets, agent permissions and agent tools. 2 passed, 1 found something.",
  );
  await expect(card.getByRole("button", { name: "Back to step 4" })).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
  }
});

// Spec #1275, story 12 (#1391): Ada, Acme's Admin, whose four steps are Done, sees You're set up under the step card,
// with five things she could do next, and her started modules under it while her first day still shows. The path's
// start is answered in the browser, every step Done; the rest of the page reads the e2e server.
test("an Admin whose four steps are Done sees You're set up with five Next items, Your modules under it, at three widths (spec #1275 story 12)", async ({
  page,
  signIn,
}) => {
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({
      json: {
        productAdded: false,
        scanRun: true,
        hasFinding: true,
        githubConnected: true,
        reposChosen: true,
        invited: true,
        findingsSeen: false,
        inviteSkipped: false,
      } satisfies FirstDayStartBody,
    }),
  );
  await showFirstDay(page);
  await signIn(ADA);
  await page.goto("/me");

  const { firstDay, card, setUp } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Invite your Team");
  await expect(setUp.getByRole("heading", { level: 3 })).toHaveText("You're set up");
  await expect(setUp.getByText("Next, you could…")).toBeVisible();
  const nextList = setUp.getByRole("list", { name: "Next, you could…" });
  const next = nextList.getByRole("link");
  await expect(next).toHaveText([
    "Let Warden open Fix PRs",
    "Turn on the agent hook",
    "Install Guard Local",
    "Patch · vulnerable Dependencies (CVEs): add a Product",
    "Vouch · audit readiness: turn on a Catalogue",
  ]);
  // Read with `evaluate` on the list, never `evaluateAll` on its links: `evaluateAll` finds them in the page's own world,
  // where naming the list and You're set up (their `aria-labelledby`, read as `ariaLabelledByElements`) crashes
  // Firefox's page process; `evaluate` finds the list in Playwright's isolated world first (#1417, as #1233).
  const hrefs = await nextList.evaluate((list) =>
    [...list.querySelectorAll("a")].map((a) => a.getAttribute("href")),
  );
  expect(hrefs).toEqual([
    "/setup#setup-write",
    "/setup#setup-hook",
    "/setup#setup-laptop-profiles",
    "/products",
    "/setup#setup-catalogues",
  ]);
  // Fix PRs' What does this mean? stays closed until she opens it.
  const means = setUp.locator("details.path-means");
  await expect(means).toHaveCount(1);
  await expect(means).not.toHaveAttribute("open", "");
  await expect(means.getByText(/^A separate app with write access\./)).toBeHidden();
  await means.locator("summary", { hasText: "What does this mean?" }).click();
  await expect(means).toHaveAttribute("open", "");
  await expect(means.getByText(/^A separate app with write access\./)).toBeVisible();

  // Your modules shows under You're set up, the first day still showing.
  const modules = page.getByRole("region", { name: "Your modules" });
  await expect(
    modules.getByRole("heading", { level: 3, name: "Guard · AI agent and repo checks" }),
  ).toBeVisible();
  await expect(firstDay).toBeVisible();
  const below = await setUp.evaluate(
    (set, after) => (set.compareDocumentPosition(after!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    await modules.elementHandle(),
  );
  expect(below).toBe(true);

  // You're set up, Your modules and Your sessions each sit in the step card's column, from 760px right of the steps
  // (#1413).
  const sessions = yourSessions(page);
  await expect(sessions.heading).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectTargets(await next.all());
    await expectInCardColumn(
      card,
      {
        "You're set up": setUp,
        "Your modules' h2": modules.getByRole("heading", { level: 2, name: "Your modules" }),
        "Your modules": modules,
        "Your sessions' h2": sessions.heading,
      },
      width,
    );
  }
  await expectRings(page, await next.all());
});

/** An Admin's path's start with every step Done and a Product added, so Patch's card shows on Your modules too. */
const ADMIN_DONE_WITH_PRODUCT: FirstDayStartBody = {
  ...ADMIN_STEP_4,
  invited: true,
  productAdded: true,
};

/**
 * How many lines a part's text takes, and where its last line ends, read from the text's own boxes (a Range), not the
 * part's: a Next item's link box is its 45px target, taller than its text.
 */
function textLines(part: Locator): Promise<{ lines: number; bottom: number }> {
  return part.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
    return {
      lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
      bottom: Math.max(...rects.map((rect) => rect.bottom)),
    };
  });
}

// #1619: the tagged module names (#1527) wrap at 390px, and a wrapped Next item kept no gap above its line, as its
// text filled the 45px target that a one-line title sits centred in. Each item's gap, from its title's last line of
// text to the line under it, is measured for Patch's (two lines) and Install Guard Local (one line).
test("at 390px, a Next item whose title wraps keeps the same gap to its line as a one-line item (#1619)", async ({
  page,
  signIn,
}) => {
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({ json: ADMIN_DONE_WITH_PRODUCT }),
  );
  await showFirstDay(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(ADA);
  await page.goto("/me");

  const nextList = firstDayPath(page).setUp.getByRole("list", { name: "Next, you could…" });
  await expect(nextList.getByRole("link")).toHaveCount(5);
  const item = async (title: string) => {
    const listItem = nextList
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: title, exact: true }) });
    const { lines, bottom } = await textLines(listItem.getByRole("link"));
    const line = (await listItem.locator(":scope > p").boundingBox())!;
    return { lines, gap: line.y - bottom };
  };
  const patch = await item("Patch · vulnerable Dependencies (CVEs): add a Product");
  const guard = await item("Install Guard Local");
  expect(patch.lines, "Patch's title wraps at 390px").toBeGreaterThan(1);
  expect(guard.lines, "Install Guard Local's title takes one line").toBe(1);
  expect(
    Math.abs(patch.gap - guard.gap),
    `Patch's gap ${patch.gap}px, Install Guard Local's ${guard.gap}px`,
  ).toBeLessThanOrEqual(1);
});

// #1619: side by side at 1600px, Patch's tagged heading takes two lines and Guard's one; each card's first line under
// its heading (what the module gives) still sits at the same y in both.
test("at 1600px, Your modules' Guard and Patch cards line up their lines under the heading whatever its line count (#1619)", async ({
  page,
  signIn,
}) => {
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({ json: ADMIN_DONE_WITH_PRODUCT }),
  );
  await showFirstDay(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await signIn(ADA);
  await page.goto("/me");

  const modules = page.getByRole("region", { name: "Your modules" });
  const card = (heading: string) => modules.getByRole("region", { name: heading });
  const guard = card("Guard · AI agent and repo checks");
  const patch = card("Patch · vulnerable Dependencies (CVEs)");
  await expect(guard).toBeVisible();
  await expect(patch).toBeVisible();

  const guardBox = (await guard.boundingBox())!;
  const patchBox = (await patch.boundingBox())!;
  expect(Math.abs(guardBox.y - patchBox.y), "the cards sit side by side").toBeLessThanOrEqual(1);
  const lines = async (part: Locator) =>
    (await textLines(part.getByRole("heading", { level: 3 }))).lines;
  expect(await lines(patch), "Patch's heading wraps").toBe(2);
  expect(await lines(guard), "Guard's heading takes one line").toBe(1);
  const gives = async (part: Locator) => (await part.locator(".module-gives").boundingBox())!.y;
  expect(Math.abs((await gives(guard)) - (await gives(patch)))).toBeLessThanOrEqual(1);
  const state = async (part: Locator) => (await part.locator(".module-state").boundingBox())!.y;
  expect(Math.abs((await state(guard)) - (await state(patch)))).toBeLessThanOrEqual(1);
});

// Spec #1275, story 13 (#1401): Ada, Acme's Admin, on a new Team's path, sees under her steps what Warden reads and
// keeps, linked to the README's section on GitHub: left of the step card from 760px, above it under 760px. The path's
// start is answered in the browser, nothing done; the test checks the link's address, never GitHub.
test("a new Admin sees under her steps what Warden reads and keeps, linked to the README, at three widths (spec #1275 story 13)", async ({
  page,
  signIn,
}) => {
  await page.route("**/api/me/first-day/start", (route) =>
    route.fulfill({
      json: {
        productAdded: false,
        scanRun: false,
        hasFinding: false,
        githubConnected: false,
        reposChosen: false,
        invited: false,
        findingsSeen: false,
        inviteSkipped: false,
      } satisfies FirstDayStartBody,
    }),
  );
  await showFirstDay(page);
  await signIn(ADA);
  await page.goto("/me");

  const { firstDay, column, card } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Connect GitHub");
  const line = firstDay.getByText("Read-only · keeps no copy of your code · uninstall any time.");
  const link = firstDay.getByRole("link", { name: "What Warden reads and keeps" });
  await expect(line).toBeVisible();
  await expect(link).toHaveAttribute(
    "href",
    "https://github.com/DerykHopley/warden/blob/main/README.md#what-warden-reads-and-keeps",
  );

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectTargets([link]);
    const steps = (await column.boundingBox())!;
    const words = (await line.boundingBox())!;
    const target = (await link.boundingBox())!;
    const stepCard = (await card.boundingBox())!;
    // Under the steps, at every width.
    expect(words.y, `at ${width}px`).toBeGreaterThanOrEqual(steps.y + steps.height);
    expect(target.y, `at ${width}px`).toBeGreaterThanOrEqual(steps.y + steps.height);
    if (width >= 760) {
      // Left of the step card, in the column.
      expect(
        Math.max(words.x + words.width, target.x + target.width),
        `at ${width}px`,
      ).toBeLessThanOrEqual(stepCard.x);
    } else {
      // Above the step card.
      expect(target.y + target.height, `at ${width}px`).toBeLessThanOrEqual(stepCard.y);
    }
  }
  await expectRings(page, [link]);
});

// #1533: Marlyn, on the Team creators list, creates a Team of one and skips its step 4 with It's just me for now. The
// path's start is the server's own, answered in the browser with GitHub connected, Repos chosen and a Scan run, as the
// e2e server can't read a Repo; It's just me for now is stored on the server. Ruth's creates are name-your-team.spec's.
test("a Team creator skips step 4 with It's just me for now, is set up, and once she hides the path lands by her Role (#1533)", async ({
  page,
  baseURL,
}) => {
  await page.route("**/api/me/first-day/start", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as FirstDayStartBody;
    await route.fulfill({
      response,
      json: {
        ...body,
        githubConnected: true,
        reposChosen: true,
        scanRun: true,
      } satisfies FirstDayStartBody,
    });
  });
  await signInWithNoTeamOn(page, baseURL!, MARLYN);
  await page.goto("/");
  const nameForm = page.getByRole("form", { name: "Name your Team" });
  await nameForm.getByRole("textbox", { name: "Team name" }).fill("Marlyn's Team");
  await nameForm.getByRole("button", { name: "Create" }).click();
  await expect(page).toHaveURL(/\/me$/);

  const { firstDay, step, card, setUp } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Invite your Team");
  await expect(setUp).toHaveCount(0);
  const skip = card.getByRole("button", { name: "It's just me for now" });
  await expect(skip).toHaveClass(/\bsecondary\b/);
  await skip.click();

  await expect(step("Invite your Team")).toHaveAccessibleName(/\(done\)$/);
  await expect(step("Invite your Team")).toContainText("· skipped");
  await expect(setUp.getByRole("heading", { level: 3 })).toHaveText("You're set up");
  await expect(skip).toHaveCount(0);

  // Kept on the server: a reload shows it skipped still.
  await page.reload();
  await expect(step("Invite your Team")).toHaveAccessibleName(/\(done\)$/);
  await expect(setUp.getByRole("heading", { level: 3 })).toHaveText("You're set up");

  await firstDay.getByRole("button", { name: "I know my way around: show every page" }).click();
  await expect(page.getByRole("button", { name: "Show your first day again" })).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(/\/overview$/);
});

// #1413, the owner's Ready feedback: Ada, Acme's Admin, at step 4 of 4, her path not done. Your sessions, its h2 and
// its line, sits in the step card's column, from 760px right of the steps, not at the page's left edge under them.
test("an Admin at step 4 of her path sees Your sessions in the step card's column, at three widths (#1413)", async ({
  page,
  signIn,
}) => {
  await atAdminStep4(page);
  await showFirstDay(page);
  await signIn(ADA);
  await page.goto("/me");

  const { card } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Invite your Team");
  await expect(card.getByText(/^Step 4 of 4/)).toBeVisible();
  const sessions = yourSessions(page);
  await sessions.loaded();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectInCardColumn(
      card,
      {
        "Your sessions' h2": sessions.heading,
        "Your sessions' line": sessions.line,
        "Your sessions": sessions.section,
      },
      width,
    );
  }
});

// #1413: Emmy, Maple's Admin with a Laptop profile, at step 4 of 4: the card under Your sessions with her Connect step
// sits in the step card's column too. The path's start is answered in the browser; her stored first day is hidden.
test("an Admin with a Laptop profile at step 4 of her path sees her Connect step's card in the step card's column, at three widths (#1413)", async ({
  page,
  signIn,
}) => {
  await atAdminStep4(page);
  await showFirstDay(page);
  await signIn(EMMY, MAPLE);
  await page.goto("/me");

  const { card } = firstDayPath(page);
  await expect(card).toHaveAccessibleName("Invite your Team");
  const connect = page.getByRole("heading", { level: 3, name: "Connect your laptop" });
  await expect(connect).toBeVisible();
  // The card the Connect step's heading opens.
  const connectCard = connect.locator("..");
  const sessions = yourSessions(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectInCardColumn(
      card,
      { "the Connect step's card": connectCard, "Your sessions' h2": sessions.heading },
      width,
    );
  }
});

// #1413: with the first day hidden there's no column to line up with, so Your sessions keeps the page's left edge.
test("with the first day hidden, Your sessions starts at the page's left edge, under Me, at 1600px (#1413)", async ({
  page,
  signIn,
}) => {
  await atAdminStep4(page);
  await showFirstDay(page);
  await signIn(ADA);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/me");

  // Ada's stored first day is hidden already, so hiding it here stores what was stored.
  await page.getByRole("button", { name: "I know my way around: show every page" }).click();
  await expect(page.getByRole("button", { name: "Show your first day again" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Your first day" })).toHaveCount(0);
  const me = (await page.getByRole("heading", { level: 1, name: "Me" }).boundingBox())!;
  const heading = (await yourSessions(page).heading.boundingBox())!;
  expect(Math.abs(heading.x - me.x)).toBeLessThanOrEqual(1);
});

// #1413: while the path's start read is unanswered ("Loading your page…"), Your sessions already sits where it will
// once the path shows, so it doesn't jump sideways when the read answers.
test("while the path's start read is held, Your sessions already sits in the step card's column, at 1600px (#1413)", async ({
  page,
  signIn,
}) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/me/first-day/start", async (route) => {
    await held;
    await route.fulfill({ json: ADMIN_STEP_4 });
  });
  await showFirstDay(page);
  await signIn(ADA);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/me");

  const { card } = firstDayPath(page);
  const sessions = yourSessions(page);
  await expect(page.getByText("Loading your page…")).toBeVisible();
  await expect(sessions.heading).toBeVisible();
  await expect(card).toHaveCount(0);
  const loading = (await sessions.heading.boundingBox())!;

  release();
  await expect(card).toHaveAccessibleName("Invite your Team");
  await expect(page.getByText("Loading your page…")).toHaveCount(0);
  const shown = (await sessions.heading.boundingBox())!;
  expect(
    Math.abs(shown.x - loading.x),
    "Your sessions' left edge, before and after",
  ).toBeLessThanOrEqual(1);
  await expectInCardColumn(card, { "Your sessions' h2": sessions.heading }, 1600);
});

// #1399: an Admin's Your modules lands above Your sessions once its read answers, so the sections under it wait for
// that read, at most the page's bound (READ_WAIT_MS, 1 s), and nothing moves when it lands. GET /api/overview, the read
// both cases share, is held OVERVIEW_DELAY_MS, well under the bound, then answered by the e2e server. Ada's path is
// done (answered in the browser, as story 12's), or her stored first day is hidden (the global setup). Your sessions'
// heading top is recorded in the page the moment it first shows under her path's card, or under Show your first day
// again (`recordFirstTop`). For the done path, the page's read answers before the path's start, the order that moved
// it (#1399 verify): the start is held until the page has rendered its read (Your sessions is in the page, hidden or
// not), so until then the page can't know her path is done and Your modules will show under it. Recorded from the
// first DOM change, not under the path's card, so Your sessions showing under "Loading your page…" counts as a move.
const OVERVIEW_DELAY_MS = 300;

for (const { who, open, under } of [
  {
    who: "whose path is done",
    open: async (page: Page) => {
      await page.route("**/api/me/first-day/start", async (route) => {
        await page.locator(".your-sessions").waitFor({ state: "attached" });
        await route.fulfill({
          json: { ...ADMIN_STEP_4, invited: true } satisfies FirstDayStartBody,
        });
      });
      await showFirstDay(page);
    },
    under: undefined,
  },
  { who: "whose first day is hidden", open: async () => {}, under: ".first-day-again" },
]) {
  test(`for an Admin ${who}, Your sessions doesn't move when Your modules arrives inside the wait (#1399)`, async ({
    page,
    signIn,
  }) => {
    await open(page);
    await signIn(ADA);
    await page.route("**/api/overview", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, OVERVIEW_DELAY_MS));
      await route.continue();
    });
    await recordFirstTop(page, "Your sessions", { after: under });
    await page.goto("/me");

    const modules = page.getByRole("region", { name: "Your modules" });
    await expect(modules.getByRole("heading", { level: 3 }).first()).toBeVisible();
    const { heading } = yourSessions(page);
    await expect(heading).toBeVisible();

    await expectAtFirstTop(heading, { read: "GET /api/overview", ms: OVERVIEW_DELAY_MS });
  });
}
