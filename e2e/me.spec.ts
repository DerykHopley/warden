// The Me page (People spec #561, stories 5 to 8): Mae, Hazel's Member whom the global setup never opens Warden as,
// makes her first visit here. It opens Me, she links her laptop user name, and the pseudonym Me shows is the one the
// hook stores for an event sent with that name; she hides the first-day section and brings it back, each kept across a
// reload; her next visit lands by her Role. Then (story 8) a session she ends is judged with Hazel's own model, and
// Your sessions lists it, with its Finding, which opens in the detail card. Hazel's hook is at the Content tier
// (`seedHazelHook`). The second test needs the first one's link, so the file runs in order and stops at a failure.
import { randomUUID } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { createPool } from "../server/src/database.ts";
import { createLogger } from "../server/src/log.ts";
import { createAgentSessions } from "../server/src/modules/guard/agent-sessions.ts";
import { HOOK_EVENTS_PATH } from "../server/src/modules/guard/managed-settings.ts";
import { createWithTeam } from "../server/src/with-team.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { isOnTop } from "./on-top.ts";
import {
  e2eDatabase,
  expect,
  HAZEL,
  HAZEL_DEVELOPER,
  HAZEL_SESSION_EVENTS,
  HAZEL_VERDICT,
  hazelFindings,
  hazelHookToken,
  MAE,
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

/** Sends each hook body in `events` for `sessionId` through Hazel's hook, as the laptop user name `developer`. */
async function sendSession(
  request: APIRequestContext,
  baseURL: string | undefined,
  sessionId: string,
  developer: string,
  events: readonly object[],
) {
  for (const event of events) {
    const res = await request.post(new URL(HOOK_EVENTS_PATH, baseURL).toString(), {
      headers: { Authorization: `Bearer ${hazelHookToken()}`, "X-Warden-Developer": developer },
      data: { session_id: sessionId, ...event },
    });
    expect(res.status()).toBe(204);
  }
}

/** Scrolls the page to its foot, where Hide this or Show your first day again sits, with Ask Warden closed. */
async function scrollToBottom(page: Page) {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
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

  // The accessibility floor, and nothing covering Hide this at the page's foot at 390px with Ask Warden closed.
  const field = firstDay.getByRole("textbox", { name: "Your laptop user name" });
  const link = firstDay.getByRole("button", { name: "Link" });
  const hide = page.getByRole("button", { name: "Hide this" });
  const controls = [field, link, hide, ...(await nextSteps.all())];
  await expectTargets(controls);
  await expectRings(page, controls);
  await scrollToBottom(page);
  expect(await isOnTop(hide)).toBe(true);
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
  await sendSession(request, baseURL, sessionId, MAE_DEVELOPER, [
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

  // Story 7: Hide this leaves only Show your first day again, and nothing covers it at the foot.
  await hide.click();
  const show = page.getByRole("button", { name: "Show your first day again" });
  await expect(show).toBeVisible();
  await expect(firstDay).toHaveCount(0);
  await expectTargets([show]);
  await expectRings(page, [show]);
  await scrollToBottom(page);
  expect(await isOnTop(show)).toBe(true);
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

  // Story 6: once Me has loaded, the next visit lands by Role: a Member on Findings.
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
  await sendSession(request, baseURL, mine, MAE_DEVELOPER, HAZEL_SESSION_EVENTS);
  await sendSession(request, baseURL, notMine, HAZEL_DEVELOPER, [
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
  await expect(finding).toHaveAttribute("aria-current", "true");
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
