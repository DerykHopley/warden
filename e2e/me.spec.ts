// The Me page (People spec #561, stories 5 to 8): Mae, Hazel's Member whom the global setup never opens Warden as,
// makes her first visit here. It opens Me, she links her laptop user name, and the pseudonym Me shows is the one the
// hook stores for an event sent with that name; she hides the first-day section and brings it back, each kept across a
// reload; her next visit lands on Me while it shows, and by her Role once she's hidden it. Then (story 8) a session
// she ends is judged with Hazel's own model, and Your sessions lists it, with its Finding, which opens in the detail
// card. Hazel's hook is at the Content tier (`seedHazelHook`). The second test needs the first one's link, so the file
// runs in order and stops at a failure.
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

test("a first visit opens Me; the link shows the hook's pseudonym; hiding and showing stay across reloads (stories 5 to 7)", async ({
  page,
  signIn,
  request,
  baseURL,
}) => {
  await signIn(MAE, HAZEL);
  await page.setViewportSize({ width: 390, height: 844 });

  // Story 6: the first visit opens Me, saying the tier Hazel's hook is at (the lines themselves are Me.test.tsx's).
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  const firstDay = page.getByRole("region", { name: "Your first day" });
  await expect(
    firstDay.getByRole("list", { name: "What Warden collects about you" }).getByRole("listitem"),
  ).toContainText(["at your Team's Privacy tier: Content: adds tool output and prompts"]);
  const nextSteps = firstDay.getByRole("list", { name: "Where to go next" }).getByRole("link");

  // The accessibility floor, and the page's foot (the end of Your sessions, under Hide this) clear of the closed Ask
  // Warden button at 390px.
  const field = firstDay.getByRole("textbox", { name: "Your laptop user name" });
  const link = firstDay.getByRole("button", { name: "Link" });
  const hide = page.getByRole("button", { name: "Hide this" });
  // How do I find it? (#635), opened so its steps are measured too; its words are Me.test.tsx's.
  const findIt = firstDay.locator("summary", { hasText: "How do I find it?" });
  const controls = [field, link, findIt, hide, ...(await nextSteps.all())];
  await expectTargets(controls);
  await expectRings(page, controls);
  await findIt.click();
  await expect(firstDay.locator("details.link-help")).toHaveAttribute("open", "");
  expect(await footUnderAskWarden(page)).toBeLessThanOrEqual(0);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // Story 5: Mae links her laptop user name, and Me shows the first 8 hex digits of the hook's pseudonym for it.
  await field.fill(MAE_DEVELOPER);
  await link.click();
  const linked = firstDay.getByText(/^Linked on /);
  await expect(linked).toHaveText(
    /^Linked on .+\. Your sessions show under the pseudonym [0-9a-f]{8}\.$/,
  );
  const shown = await linked.locator("code").textContent();
  const sessionId = randomUUID();
  await sendHazelSession(request, baseURL, sessionId, MAE_DEVELOPER, [
    { hook_event_name: "SessionStart" },
  ]);
  const stored = await storedDeveloper(sessionId);
  expect(stored).toMatch(/^[0-9a-f]{64}$/);
  expect(shown).toBe(stored!.slice(0, 8));

  // A reload is still linked, with no field; the user name was never shown back.
  await page.reload();
  await expect(linked).toHaveText(new RegExp(`the pseudonym ${shown}\\.$`));
  await expect(field).toHaveCount(0);
  expect(await page.content()).not.toContain(MAE_DEVELOPER);

  // Story 7: Hide this leaves only Show your first day again, and the foot is still clear of Ask Warden.
  await hide.click();
  const show = page.getByRole("button", { name: "Show your first day again" });
  await expect(show).toBeVisible();
  await expect(firstDay).toHaveCount(0);
  await expectTargets([show]);
  await expectRings(page, [show]);
  expect(await footUnderAskWarden(page)).toBeLessThanOrEqual(0);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `hidden, at ${width}px`).toBeLessThanOrEqual(width);
  }

  // Hidden stays hidden after a reload; Show brings the section back, and it stays.
  await page.reload();
  await expect(show).toBeVisible();
  await expect(firstDay).toHaveCount(0);
  await show.click();
  await expect(firstDay).toBeVisible();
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
