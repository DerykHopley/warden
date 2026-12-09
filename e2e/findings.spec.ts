// Story 9, end to end: a Member opening Warden lands on the Findings page with their Team's seeded Findings, the
// top 5 in order, filters that change the table and step back with Back, and a selection a reload keeps.
import type { Page } from "@playwright/test";
import type { FindingsBody, MeBody } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { isOnTop } from "./on-top.ts";
import { ADA, expect, GRACE, test } from "./session.ts";

const TOP_FIVE = [
  "A live Stripe secret key is committed",
  "lodash 4.17.20 has a known vulnerability",
  "minimist 1.2.5 has a known vulnerability",
  "The agent can read .env files",
  "The agent printed a secret to the terminal",
];

const bodyRows = (page: Page) =>
  page.getByRole("table", { name: "All Findings" }).locator("tbody tr");
const tab = (page: Page, group: string, name: string) =>
  page.getByRole("group", { name: group }).getByRole("button", { name, exact: true });

test("a Member lands on Findings, filters the table, steps Back, and keeps a selection over a reload", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  await page.goto("/");

  await expect(page).toHaveURL(/\/findings$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("7 open Findings, 2 Critical");
  await expect(page.locator(".finding-card .card-title")).toHaveText(TOP_FIVE);
  await expect(bodyRows(page)).toHaveCount(7);

  // Two filter changes, then Back: the first change's view, table and URL.
  await tab(page, "Status", "Fixed").click();
  await expect(bodyRows(page)).toHaveCount(2);
  await tab(page, "Module", "Patch").click();
  await expect(page).toHaveURL(/\/findings\?status=fixed&module=patch$/);
  await expect(bodyRows(page)).toHaveCount(1);
  await page.goBack();
  await expect(page).toHaveURL(/\/findings\?status=fixed$/);
  await expect(bodyRows(page)).toHaveCount(2);

  // A selection goes into the URL and survives a reload.
  const card = page.locator(".finding-card", { hasText: "lodash 4.17.20" });
  await card.click();
  await expect(page).toHaveURL(/\/findings\?status=fixed&finding=[0-9a-f-]{36}$/);
  const selected = page.url();
  await page.reload();
  expect(page.url()).toBe(selected);
  await expect(card).toHaveAttribute("aria-current", "true");
});

// Spec #1275, story 10, end to end: the seeded Team's last Guard Scan, through the real GET /api/guard/coverage. The
// wording over other Scans (passed, not fully checked, plurals) is dashboard/test/what-warden-checked.test.ts's.
test("a Member sees What Warden checked above Start here, and opens the Rules by topic", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  await page.goto("/findings");

  const block = page.getByRole("region", { name: "What Warden checked" });
  await expect(block).toContainText(
    "Last Scan: 1 Repo, 3 Rules in secrets and agent permissions. 0 passed, 3 found something.",
  );
  const startHere = page.getByRole("heading", { level: 2, name: "Start here" });
  const above = await block.evaluate(
    (region, heading) =>
      Boolean(region.compareDocumentPosition(heading!) & Node.DOCUMENT_POSITION_FOLLOWING),
    await startHere.elementHandle(),
  );
  expect(above).toBe(true);

  const toggle = block.getByRole("button", { name: "Show the Rules by topic" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(block.getByRole("button", { name: "Hide the Rules" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(block.getByRole("list", { name: "Secrets" }).getByRole("listitem")).toContainText([
    "A secret is committed to the repo: found on https://github.com/acme/shop-web",
  ]);
});

for (const width of [390, 1024, 1600]) {
  test(`at ${width}px, What Warden checked with its Rules open fits, its button a 44px target with the focus ring`, async ({
    page,
    signIn,
  }) => {
    await signIn(GRACE);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/findings");
    const block = page.getByRole("region", { name: "What Warden checked" });
    await block.getByRole("button", { name: "Show the Rules by topic" }).click();
    const toggle = block.getByRole("button", { name: "Hide the Rules" });
    await expect(block.getByRole("list", { name: "Agent permissions" })).toBeVisible();

    await expectNoSidewaysScroll(page);
    // Nothing in the block reaches past its own right edge.
    const overflow = await block.evaluate((region) => region.scrollWidth - region.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expectTargets([toggle]);
    await expectRings(page, [toggle]);
  });
}

// #1297: the repos line under the summary answers inside the page's wait, so nothing below it moves when it arrives.
// GET /api/repos is held REPOS_DELAY_MS, well under the wait (COVERAGE_WAIT_MS, 1s), and answers one linked repo. Ada
// reads Acme only: her Role is read as a Lead's, or her Team's list as empty, in the browser, so no seeded data changes.
// With no Findings there's no Start here: the heading under the line is What Warden checked's. The heading's top is
// recorded in the page the moment it's first put there, so the check doesn't hang on how fast the test reads it.
const REPOS_DELAY_MS = 300;
const LINKED_REPO = {
  asset: { kind: "repo", ref: "https://github.com/acme/shop-web" },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
  last_scan: null,
};

for (const { who, heading, fake } of [
  {
    who: "an Admin with no Findings",
    heading: "What Warden checked",
    fake: (page: Page) =>
      page.route("**/api/findings", async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as FindingsBody;
        await route.fulfill({ response, json: { ...body, findings: [] } satisfies FindingsBody });
      }),
  },
  {
    who: "a Lead with Findings",
    heading: "Start here",
    fake: (page: Page) =>
      page.route("**/api/me", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch();
        const body = (await response.json()) as MeBody;
        await route.fulfill({ response, json: { ...body, role: "lead" } satisfies MeBody });
      }),
  },
]) {
  test(`for ${who}, a late GET /api/repos inside the wait doesn't move ${heading} when its line arrives (#1297)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await fake(page);
    await page.route("**/api/repos", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, REPOS_DELAY_MS));
      await route.fulfill({ json: { repos: [LINKED_REPO] } });
    });
    await page.addInitScript((name) => {
      const shown = window as Window & { firstTop?: number };
      new MutationObserver((_, observer) => {
        const below = [...document.querySelectorAll("h2")].find((h) => h.textContent === name);
        if (below === undefined) return;
        shown.firstTop = below.getBoundingClientRect().top;
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    }, heading);
    await page.goto("/findings");

    await expect(page.getByText("Scan now on Setup.")).toBeVisible();

    const below = page.getByRole("heading", { level: 2, name: heading });
    const firstTop = await page.evaluate(() => (window as Window & { firstTop?: number }).firstTop);
    expect(firstTop).toBeDefined();
    expect(await below.evaluate((h) => h.getBoundingClientRect().top)).toBe(firstTop);
  });
}

// #452: a Proposal answered 404 (the Finding has left the Team) puts the gone notice on the page, and the full-screen
// panel on a phone closes so the notice can be read. #491: submitted from the keyboard, focus stays on the busy submit
// while the call waits (a disabled one would drop it to <body>, which jsdom doesn't show), so the notice takes it. The
// 404, held until the test lets it go, and the list without the Finding are faked here, so the seeded data isn't
// changed. Which shown states close (floating too, not pinned) is panel.test.ts's, and the page calling the panel is
// dashboard/test/Findings.test.tsx's.
test("at 390px, Enter on Propose keeps focus on the busy submit; the gone notice then closes the full-screen panel, takes focus, and nothing covers it", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  await page.setViewportSize({ width: 390, height: 900 });
  let gone: string | null = null;
  let answer404!: () => void;
  const held = new Promise<void>((resolve) => (answer404 = resolve));
  await page.route("**/api/findings/*/proposals", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    gone = new URL(route.request().url()).pathname.split("/")[3]!;
    await held;
    await route.fulfill({ status: 404, json: { error: "Finding not found" } });
  });
  await page.route("**/api/findings", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { findings: { id: string }[] };
    await route.fulfill({
      response,
      json: { ...body, findings: body.findings.filter((f) => f.id !== gone) },
    });
  });
  await page.goto("/findings");
  await expect(bodyRows(page)).toHaveCount(7);

  const panel = page.getByRole("complementary", { name: "Ask Warden" });
  await page.locator(".finding-card", { hasText: "lodash 4.17.20" }).click();
  await expect(panel).toHaveAttribute("data-shown", "full-screen");
  await panel.getByRole("button", { name: "Propose False positive" }).click();
  const propose = panel.getByRole("form", { name: "Propose False positive" });
  await propose.getByRole("textbox", { name: "Reason" }).fill("Only a build tool");
  const submit = propose.getByRole("button", { name: "Propose" });
  await submit.focus();
  await page.keyboard.press("Enter");

  await expect.poll(() => gone).not.toBeNull();
  // Chromium moves focus off a control that turned disabled only when it next renders: two frames, then look.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(submit).toBeFocused();
  await expect(submit).toHaveAttribute("aria-disabled", "true");
  answer404();

  const notice = page.locator("main").getByRole("alert");
  await expect(notice).toHaveText("This Finding is no longer in your Team.");
  await expect(notice).toBeFocused();
  await expect(bodyRows(page)).toHaveCount(6);
  await expect(panel).toHaveCount(0);
  expect(await isOnTop(notice)).toBe(true);
});
