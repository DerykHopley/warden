// Story 9, end to end: a Member opening Warden lands on the Findings page with their Team's seeded Findings, the
// top 5 in order, filters that change the table and step back with Back, and a selection a reload keeps.
import type { Locator, Page } from "@playwright/test";
import type { CoverageSummaryBody, FindingsBody, MeBody, RuleTopic } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expectAtFirstTop, recordFirstTop } from "./first-top.ts";
import { expectSmallLabel, labelColours } from "./label-look.ts";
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
  // Its four cells (spec #1448, story 8), each a name over its figure, then the Scan's line under them.
  await expect(block.locator("dl > div")).toHaveCount(4);
  // Read with `evaluate` on the block's list, as every read inside the block is: `evaluateAll` under the named region
  // crashes Firefox's page process (#285, #1480; `checkedTotals`, at the end of this file).
  const cells = await checkedTotals(page).evaluate((dl) =>
    [...dl.children].map((cell) => [
      cell.querySelector("dt")?.textContent,
      cell.querySelector("dd")?.textContent,
    ]),
  );
  expect(cells).toEqual([
    ["Repos", "1"],
    ["Rules", "3"],
    ["Passed", "0"],
    ["Found something", "3"],
  ]);
  await expect(block.locator(".checked-line p")).toHaveText(
    "Last Scan: 1 Repo, 3 Rules in secrets and agent permissions.",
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

// Spec #1448, story 8: What Warden checked as the landing page's totals, in the app's serif. Open, not a card; four
// ruled cells, each a Small label over a big figure; the Scan's line with the button on its right. Token values are
// resolved in the page, so the test follows the scheme.
for (const colorScheme of ["light", "dark"] as const) {
  test(`in ${colorScheme}, What Warden checked is open ruled cells over the Scan's line, two a row at 390px and four at 1024px`, async ({
    page,
    signIn,
  }) => {
    await signIn(GRACE);
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/findings");
    const block = page.getByRole("region", { name: "What Warden checked" });
    const cells = block.locator("dl > div");
    await expect(cells).toHaveCount(4);

    const open = await block.evaluate((region) => {
      const style = getComputedStyle(region);
      return {
        background: style.backgroundColor,
        border: [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ],
        shadow: style.boxShadow,
      };
    });
    expect(open).toEqual({
      background: "rgba(0, 0, 0, 0)",
      border: ["0px", "0px", "0px", "0px"],
      shadow: "none",
    });

    const { muted } = await labelColours(page);
    for (const dt of await block.locator("dt").all()) await expectSmallLabel(dt, muted, "500");

    const headFamily = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.fontFamily = "var(--font-head)";
      document.body.append(probe);
      const family = getComputedStyle(probe).fontFamily;
      probe.remove();
      return family;
    });
    // In the block, `evaluate` on its list, never `evaluateAll`: that crashes Firefox (#285, #1480).
    const figures = await checkedTotals(page).evaluate((dl) =>
      [...dl.querySelectorAll("dd")].map((dd) => {
        const style = getComputedStyle(dd);
        return { family: style.fontFamily, size: parseFloat(style.fontSize) };
      }),
    );
    expect(figures).toHaveLength(4);
    for (const figure of figures) {
      expect(figure.family).toBe(headFamily);
      expect(figure.size).toBeGreaterThanOrEqual(32);
    }

    // The button sits right of the line, on the same row.
    const line = await block.locator(".checked-line p").boundingBox();
    const button = await block
      .getByRole("button", { name: "Show the Rules by topic" })
      .boundingBox();
    expect(button!.x).toBeGreaterThanOrEqual(line!.x + line!.width);
    expect(button!.y).toBeLessThan(line!.y + line!.height);
    expect(button!.y + button!.height).toBeGreaterThan(line!.y);

    const tops = () => checkedTops(page);
    const wide = await tops();
    expect(new Set(wide).size).toBe(1);

    await page.setViewportSize({ width: 390, height: 900 });
    await expect.poll(tops).not.toEqual(wide);
    const [a, b, c, d] = await tops();
    expect(a).toBe(b);
    expect(c).toBe(d);
    expect(c).toBeGreaterThan(a!);
  });
}

// Just past the four-a-row breakpoint the cells are narrow and "Found something" can wrap to two lines: the four
// figures still sit on one baseline, whatever their names do. Windows under 900px have no sidebar, so the page's
// column is the window.
test("from 640 to 700px of column, What Warden checked's four figures line up when a name wraps", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  await page.goto("/findings");
  const block = page.getByRole("region", { name: "What Warden checked" });
  const cells = block.locator("dl > div");
  await expect(cells).toHaveCount(4);
  for (const width of [640, 660, 680, 700]) {
    await page.setViewportSize({ width, height: 900 });
    const measured = await checkedTotals(page).evaluate((dl) =>
      [...dl.children].map((cell) => ({
        top: Math.round(cell.getBoundingClientRect().top),
        label: Math.round(cell.querySelector("dt")!.getBoundingClientRect().height),
        figure: Math.round(cell.querySelector("dd")!.getBoundingClientRect().bottom),
      })),
    );
    expect(new Set(measured.map((cell) => cell.top)).size, `four a row at ${width}px`).toBe(1);
    expect(new Set(measured.map((cell) => cell.figure)).size, `figures at ${width}px`).toBe(1);
    // The case the test is for: at least one width wraps a name, or it proves nothing.
    if (width === 640) {
      const heights = measured.map((cell) => cell.label);
      expect(Math.max(...heights), "a name wraps at 640px").toBeGreaterThan(Math.min(...heights));
    }
  }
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

// #1476: the 44px targets below What Warden checked's big figures and the Start here cards (the filter tabs, and the
// table's Finding and Asset links) measure 44px as `boundingBox()` reads them. At 1100 and 1280px Firefox read the tabs
// as 43.99993896px: the figures' and the Severity pill's fractional lines put them at a fractional y.
for (const width of [1100, 1280]) {
  test(`at ${width}px, Findings' filter tabs and the table's links are 44px targets (#1476)`, async ({
    page,
    signIn,
  }) => {
    await signIn(GRACE);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/findings");
    await expect(bodyRows(page)).toHaveCount(7);
    await page.evaluate(() => document.fonts.ready);

    const tabs = await page.locator(".filter-tab").all();
    expect(tabs.length).toBeGreaterThan(0);
    await expectTargets(tabs);
    const table = page.getByRole("table", { name: "All Findings" });
    await expectTargets(await table.locator(".finding-link, .asset-link").all());
  });
}

// #1469: from 640px of the page's column the Scan's line and its button share one row, the line wrapping its own words
// to make room; under 640px (390px) the button sits under the line. Windows under 900px have no sidebar, so the
// column is the window; from 900px the sidebar takes its share, so a 910px window's column is just past 640px.

/** Fails unless nothing scrolls sideways and nothing in the block reaches past its own right edge. */
async function expectBlockFits(page: Page, block: Locator, where: string) {
  await expectNoSidewaysScroll(page);
  const overflow = await block.evaluate((region) => region.scrollWidth - region.clientWidth);
  expect(overflow, `the block's overflow ${where}`).toBeLessThanOrEqual(0);
}

/** Fails unless `button` sits right of the Scan's line on the same row, its right edge on the block's right edge. */
async function expectBesideLine(block: Locator, button: Locator, where: string) {
  const line = (await block.locator(".checked-line p").boundingBox())!;
  const box = (await button.boundingBox())!;
  const region = (await block.boundingBox())!;
  expect(box.x, `the button right of the line ${where}`).toBeGreaterThanOrEqual(
    line.x + line.width,
  );
  expect(box.y, `the button on the line's row ${where}`).toBeLessThan(line.y + line.height);
  expect(box.y + box.height, `the button on the line's row ${where}`).toBeGreaterThan(line.y);
  expect(
    Math.abs(box.x + box.width - (region.x + region.width)),
    `the button at the block's right edge ${where}`,
  ).toBeLessThanOrEqual(1);
}

/** How many lines the Scan's line takes: its text's line boxes, by their tops. */
const lineCount = (block: Locator) =>
  block.locator(".checked-line p").evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });

const REF = (name: string) => `https://github.com/acme/${name}`;
const REPO = (name: string) => ({ kind: "repo" as const, ref: REF(name) });
const REPOS = ["robot-arm", "planner", "docs-site"];
const coverageRule = (
  id: string,
  topic: RuleTopic,
  title: string,
  parts: { found?: string[]; passed?: string[]; not_checked?: string[] },
) => ({
  rule_id: `guard/${id}`,
  topic,
  title,
  found: (parts.found ?? []).map(REPO),
  passed: (parts.passed ?? []).map(REPO),
  not_checked: (parts.not_checked ?? []).map(REPO),
});
/** Two topics, one Rule found, one passed, and one passed on two Repos but not checked on the third. */
const NOT_FULLY_CHECKED = [
  coverageRule("secret-in-repo", "secrets", "A secret is committed to the repo", {
    found: ["robot-arm"],
    passed: ["planner", "docs-site"],
  }),
  coverageRule("agent-can-read-env", "agent_permissions", "The agent can read .env files", {
    passed: REPOS,
  }),
  coverageRule("agent-can-run-shell", "agent_permissions", "The agent can run any shell command", {
    passed: ["robot-arm", "docs-site"],
    not_checked: ["planner"],
  }),
];
/** The longest line: the three topics and the not-fully-checked count. Four-figure counts ("1234 Repos, 1234 Rules")
 * add fewer characters than "agent tools" and the not-fully-checked sentence, so this line covers that row too. */
const THREE_TOPICS = [
  ...NOT_FULLY_CHECKED,
  coverageRule("mcp-server-unpinned", "agent_tools", "An MCP server isn't pinned", {
    passed: REPOS,
  }),
];

test("from 640px of column the Scan's line wraps beside Show the Rules by topic, and under 640px the button sits under it (#1469)", async ({
  page,
  signIn,
}) => {
  let rules = NOT_FULLY_CHECKED;
  // Answered in the browser, as Me's Scan progress test does, keeping the real answer's Team.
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
          repos: REPOS.map(REPO),
          rules,
        },
      } satisfies CoverageSummaryBody,
    });
  });
  await signIn(GRACE);
  const block = page.getByRole("region", { name: "What Warden checked" });
  const show = block.getByRole("button", { name: "Show the Rules by topic" });
  const hide = block.getByRole("button", { name: "Hide the Rules" });
  const line = block.locator(".checked-line p");

  for (const width of [768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/findings");
    await expect(line).toHaveText(
      "Last Scan: 3 Repos, 3 Rules in secrets and agent permissions. 1 not fully checked.",
    );
    await expectBesideLine(block, show, `at ${width}px`);
    await expectBlockFits(page, block, `at ${width}px`);
    await show.click();
    await expect(hide).toHaveAttribute("aria-expanded", "true");
    await expectBesideLine(block, hide, `at ${width}px, open`);
    await expectBlockFits(page, block, `at ${width}px, open`);
  }

  // Under 640px of column the button sits under the line, at the block's left edge.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/findings");
  await expect(line).toHaveText(/1 not fully checked\.$/);
  const lineBox = (await line.boundingBox())!;
  const showBox = (await show.boundingBox())!;
  const region = (await block.boundingBox())!;
  expect(showBox.y).toBeGreaterThanOrEqual(lineBox.y + lineBox.height);
  expect(Math.abs(showBox.x - region.x)).toBeLessThanOrEqual(1);
  await expectBlockFits(page, block, "at 390px");

  // The longest line: it wraps where it must, the button still beside it.
  rules = THREE_TOPICS;
  for (const width of [660, 768, 1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/findings");
    await expect(line).toHaveText(
      "Last Scan: 3 Repos, 4 Rules in secrets, agent permissions and agent tools. 1 not fully checked.",
    );
    await expectBesideLine(block, show, `at ${width}px, three topics`);
    await expectBlockFits(page, block, `at ${width}px, three topics`);
    if (width === 660) expect(await lineCount(block), "the line wraps at 660px").toBeGreaterThan(1);
  }
});

test("the seeded Scan's line keeps Show the Rules by topic beside it in the narrow four-a-row windows (#1469)", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  const block = page.getByRole("region", { name: "What Warden checked" });
  const show = block.getByRole("button", { name: "Show the Rules by topic" });
  for (const width of [660, 910]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/findings");
    await expect(block.locator(".checked-line p")).toHaveText(
      "Last Scan: 1 Repo, 3 Rules in secrets and agent permissions.",
    );
    await expectBesideLine(block, show, `at ${width}px`);
    await expectBlockFits(page, block, `at ${width}px`);
  }
});

/** Fails unless `button` sits under the Scan's line at the block's left edge (within 1px); returns its x. */
async function expectUnderLine(block: Locator, button: Locator, where: string) {
  const line = (await block.locator(".checked-line p").boundingBox())!;
  const box = (await button.boundingBox())!;
  const region = (await block.boundingBox())!;
  expect(box.y, `the button under the line ${where}`).toBeGreaterThanOrEqual(line.y + line.height);
  expect(
    Math.abs(box.x - region.x),
    `the button at the block's left edge ${where}`,
  ).toBeLessThanOrEqual(1);
  return box.x;
}

test("under 640px of column the Scan's line and its button stack, whichever label it wears and however short the line (#1472)", async ({
  page,
  signIn,
}) => {
  // null: the seeded Scan, as the server answers it; otherwise one Repo and one Rule, so the line is at its shortest.
  let rules: ReturnType<typeof coverageRule>[] | null = null;
  await page.route("**/api/guard/coverage", async (route) => {
    if (!rules) return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as CoverageSummaryBody;
    await route.fulfill({
      response,
      json: {
        ...body,
        last_scan: {
          id: "5d0c8a8e-6c39-4f7e-9f0b-8d1f4c3a2b10",
          started_at: "2026-12-08T09:00:20.000Z",
          repos: [REPO("robot-arm")],
          rules,
        },
      } satisfies CoverageSummaryBody,
    });
  });
  await signIn(GRACE);
  const block = page.getByRole("region", { name: "What Warden checked" });
  const show = block.getByRole("button", { name: "Show the Rules by topic" });
  const hide = block.getByRole("button", { name: "Hide the Rules" });
  const line = block.locator(".checked-line p");

  const cases = [
    {
      text: "Last Scan: 1 Repo, 3 Rules in secrets and agent permissions.",
      widths: [390, 600, 630],
    },
    { text: "Last Scan: 1 Repo, 1 Rule in secrets.", widths: [390, 600] },
  ];
  for (const { text, widths } of cases) {
    if (text.includes("1 Rule in")) {
      rules = [
        coverageRule("secret-in-repo", "secrets", "A secret is committed to the repo", {
          passed: ["robot-arm"],
        }),
      ];
    }
    for (const width of widths) {
      const where = `at ${width}px, "${text}"`;
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/findings");
      await expect(line).toHaveText(text);
      const closedX = await expectUnderLine(block, show, where);
      await expectBlockFits(page, block, where);
      await show.click();
      await expect(hide).toHaveAttribute("aria-expanded", "true");
      const openX = await expectUnderLine(block, hide, `${where}, open`);
      expect(Math.abs(openX - closedX), `Hide the Rules at Show's x ${where}`).toBeLessThanOrEqual(
        1,
      );
      await expectBlockFits(page, block, `${where}, open`);
    }
  }
});

// #1297: the repos line under the summary answers inside the page's wait, so nothing below it moves when it arrives.
// GET /api/repos is held REPOS_DELAY_MS, well under the wait (READ_WAIT_MS, 1 s), and answers one linked repo. Ada
// reads Acme only: her Role is read as a Lead's, or her Team's list as empty, in the browser, so no seeded data changes.
// With no Findings there's no Start here: the heading under the line is What Warden checked's. The heading's top is
// recorded in the page the moment it first shows (`recordFirstTop`).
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
    await recordFirstTop(page, heading);
    await page.goto("/findings");

    await expect(page.getByText("Scan now on Setup.")).toBeVisible();

    const below = page.getByRole("heading", { level: 2, name: heading });
    await expectAtFirstTop(below, { read: "GET /api/repos", ms: REPOS_DELAY_MS });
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

/**
 * What Warden checked's list of cells. Each read inside the block uses `evaluate` on this list and walks its children,
 * never `evaluateAll` or `allTextContents`: Playwright runs those in the page's own world, where naming the region
 * (`ariaLabelledByElements`) crashes Firefox's page process; `evaluate` finds the list in Playwright's isolated world
 * first (#285, #1480). Declared down here, hoisted, so the tests above keep the lines their tickets name.
 */
function checkedTotals(page: Page): Locator {
  return page.getByRole("region", { name: "What Warden checked" }).locator("dl");
}

/** Each of What Warden checked's cells' top, rounded: one value per row the cells sit on. */
function checkedTops(page: Page): Promise<number[]> {
  return checkedTotals(page).evaluate((dl) =>
    [...dl.children].map((cell) => Math.round(cell.getBoundingClientRect().top)),
  );
}
