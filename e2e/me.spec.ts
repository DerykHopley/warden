// The Me page (People spec #561, stories 5 to 8; spec #1275, stories 3 and 4): Mae, Hazel's Member whom the global
// setup never opens Warden as, makes her first visit here. It opens Me on her first-day path, at step 1 of 2, as Hazel
// has run no Scan, and her header shows Findings and Me until she hides it (#1379); /me#connect-laptop opens step 2, where she links her laptop user name, and the pseudonym Me shows is
// the one the hook stores for an event sent with that name; she hides the first day and brings it back, each kept
// across a reload; her next visit lands on Me while it shows, and by her Role once she's hidden it. Then (story 8) a
// session she ends is judged with Hazel's own model, and Your sessions lists it, with its Finding, which opens in the
// detail card. Hazel's hook is at the Content tier (`seedHazelHook`). The second test needs the first one's link, so
// the file runs in order and stops at a failure. Last, Grete, Fir's Lead, lands on her path at step 2, as Fir has a
// Scan (story 3).
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { createPool } from "../server/src/database.ts";
import { createLogger } from "../server/src/log.ts";
import { createAgentSessions } from "../server/src/modules/guard/agent-sessions.ts";
import { createWithTeam } from "../server/src/with-team.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import {
  e2eDatabase,
  expect,
  FIR,
  GRETE,
  HAZEL,
  HAZEL_DEVELOPER,
  HAZEL_SESSION_EVENTS,
  HAZEL_VERDICT,
  hazelFindings,
  MAE,
  sendHazelSession,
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
    card: firstDay.getByRole("region"),
  };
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

test("a first visit opens Me at step 1 of the path; step 2's link shows the hook's pseudonym and marks it done; hiding and showing stay across reloads (stories 5 to 7; spec #1275 story 4)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  await signIn(MAE, HAZEL);
  await page.setViewportSize({ width: 390, height: 844 });

  // Spec #1275's story 4: the first visit opens Me on her path, at step 1 of 2, as Hazel has run no Scan. Ask Warden
  // waits while the path shows; "Where to go next" and "Hide this" are gone.
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  const { firstDay, column, step, card } = firstDayPath(page);
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings",
    "Link your laptop (optional)",
  ]);
  await expect(step("See your Team's Findings")).toHaveAttribute("aria-current", "step");
  await expect(card).toHaveAccessibleName("See your Team's Findings");
  await expect(card.getByText(/^Step 1 of 2/)).toHaveText("Step 1 of 2");
  await expect(card.getByText(/^Nothing to see yet:/)).toBeVisible();
  const findings = card.getByRole("link", { name: "See your Team's Findings" });
  await expect(findings).toHaveAttribute("href", "/findings");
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

  // Me opened again, at its own address rather than #connect-laptop, opens at step 1, as Hazel still has no Scan; step
  // 2 is done, still linked, with no field; the user name was never shown back.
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
  await expect(headerLinks(page)).toHaveText(["Findings", "Me"]);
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

// Spec #1275, story 3: Grete, Fir's Lead, whose first day shows, lands on Me at step 2, as Fir has run a Scan; step 1,
// done, opens from the column, and its What does this mean? says what a Scan does (its full words are Me.test.tsx's).
test("a Lead in a Team with a Scan lands on Me at step 2 of her path, and opens step 1's What does this mean? from the column (spec #1275 story 3)", async ({
  page,
  signIn,
}) => {
  await signIn(GRETE, FIR);
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByRole("banner").locator(".role")).toHaveText("Lead");
  const { column, step, card } = firstDayPath(page);
  // Step 1 is done: its "(done)" is read out, not shown.
  await expect(column.getByRole("button")).toHaveText([
    "See your Team's Findings (done)",
    "Link your laptop (optional)",
  ]);
  await expect(step("Link your laptop")).toHaveAttribute("aria-current", "step");
  await expect(card).toHaveAccessibleName("Link your laptop");
  await expect(card.getByText(/^Step 2 of 2/)).toHaveText("Step 2 of 2 · optional");
  // Fir has a Scan, so her path is done (step 2 is optional) and her header shows every page (#1379).
  await expect(headerLinks(page)).toHaveText(EVERY_PAGE);

  await step("See your Team's Findings").click();
  await expect(card).toHaveAccessibleName("See your Team's Findings");
  await expect(card.getByText(/^Step 1 of 2/)).toHaveText("Step 1 of 2 · done");
  const means = card.locator("details.path-means");
  await expect(means).not.toHaveAttribute("open", "");
  await means.locator("summary", { hasText: "What does this mean?" }).click();
  await expect(means).toHaveAttribute("open", "");
  await expect(means.getByText(/^Warden checks with rules, not an AI model\./)).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
  }
});
