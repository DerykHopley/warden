// The Me page (People spec #561, stories 5 to 7): Mae, Hazel's Member whom the global setup never opens Warden as,
// makes her first visit here. It opens Me, she links her laptop user name, and the pseudonym Me shows is the one the
// hook stores for an event sent with that name; she hides the first-day section and brings it back, each kept across a
// reload; her next visit lands by her Role. Hazel's hook is at the Content tier (`seedHazelHook`).
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { createPool } from "../server/src/database.ts";
import { createLogger } from "../server/src/log.ts";
import { createAgentSessions } from "../server/src/modules/guard/agent-sessions.ts";
import { HOOK_EVENTS_PATH } from "../server/src/modules/guard/managed-settings.ts";
import { createWithTeam } from "../server/src/with-team.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { isOnTop } from "./on-top.ts";
import { e2eDatabase, expect, HAZEL, hazelHookToken, MAE, test } from "./session.ts";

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

  // Story 6: the first visit opens Me, with what Warden collects at Hazel's tier, in the Setup picker's words.
  await page.goto("/");
  await expect(page).toHaveURL(/\/me$/);
  const firstDay = page.getByRole("region", { name: "Your first day" });
  await expect(firstDay).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Me");
  await expect(firstDay.getByRole("heading", { level: 3 })).toHaveText([
    "What Warden collects about you",
    "Link your laptop",
    "Where to go next",
  ]);
  await expect(
    firstDay.getByRole("list", { name: "What Warden collects about you" }).getByRole("listitem"),
  ).toHaveText([
    "When the agent hook is on, it sends what your coding agent does, at your Team's Privacy tier: Content: adds tool output and prompts",
    "Warden redacts what arrives, whatever the tier.",
    "Your laptop user name is never stored. Warden keeps a pseudonym made from it, and other people in your Team see only the pseudonym.",
    "A flag on a session means your agent's setup didn't cover something, not that you did wrong.",
  ]);
  const nextSteps = firstDay.getByRole("list", { name: "Where to go next" }).getByRole("link");
  // A Member: no Setup step.
  await expect(nextSteps).toHaveText([
    "Findings: what's open in your Team's code",
    "Overview: where your Team is on the journey",
  ]);
  await expect(page.getByRole("navigation", { name: "Pages" }).getByRole("link")).toHaveText([
    "Findings",
    "Overview",
    "Products",
    "People",
    "Setup",
    "Me",
  ]);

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
  const res = await request.post(new URL(HOOK_EVENTS_PATH, baseURL).toString(), {
    headers: { Authorization: `Bearer ${hazelHookToken()}`, "X-Warden-Developer": MAE_DEVELOPER },
    data: { session_id: sessionId, hook_event_name: "SessionStart" },
  });
  expect(res.status()).toBe(204);
  const stored = await storedDeveloper(sessionId);
  expect(stored).toMatch(/^[0-9a-f]{64}$/);
  expect(shown).toBe(stored!.slice(0, 8));

  // A reload is still linked, with no field; the user name was never shown back.
  await page.reload();
  await expect(linked).toHaveText(new RegExp(`the pseudonym ${shown}\\.$`));
  await expect(field).toHaveCount(0);
  expect(await page.content()).not.toContain(MAE_DEVELOPER);

  // Story 7: Hide this leaves only Show your first day again, focused, and nothing covers it at the foot.
  await hide.click();
  const show = page.getByRole("button", { name: "Show your first day again" });
  await expect(show).toBeFocused();
  await expect(firstDay).toHaveCount(0);
  await expectTargets([show]);
  await expectRings(page, [show]);
  await scrollToBottom(page);
  expect(await isOnTop(show)).toBe(true);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `hidden, at ${width}px`).toBeLessThanOrEqual(width);
  }

  // Hidden stays hidden after a reload; Show brings the section back, focus on its heading, and it stays.
  await page.reload();
  await expect(show).toBeVisible();
  await expect(firstDay).toHaveCount(0);
  await show.click();
  await expect(firstDay.getByRole("heading", { level: 2, name: "Your first day" })).toBeFocused();
  await page.reload();
  await expect(firstDay).toBeVisible();
  await expect(show).toHaveCount(0);

  // Story 6: once Me has loaded, the next visit lands by Role: a Member on Findings.
  await page.goto("/");
  await expect(page).toHaveURL(/\/findings$/);
});
