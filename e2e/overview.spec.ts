// Story 10, end to end: an Admin opening Warden lands on the Overview, with Quick current after the seeded Scans and the
// trend over the demo seed; from there she reaches Findings, whose Level line links back to the journey. Then spec
// #341's stories 8 and 9 on Elm, a Team of their own: "Are we ready for the audit?" answered from VDA ISA 2027.1's
// Controls as an Admin reviews them through the API, and the journey's Audit-ready item with them; and the section's
// layout at three widths. #1540: the audit answer leads, the journey is a quiet --surface strip after it, and the Level
// line lands on it. The licence link's target and ring are setup.spec.ts's, and the credit's colour a unit
// test's: neither is read again here.
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll } from "./a11y.ts";
import { isOnTop } from "./on-top.ts";
import { ADA, ELM, expect, ISA_PATH, MARY, sendAsAdmin, switchCatalogue, test } from "./session.ts";
import { tokenColours } from "./token.ts";

test("Ada lands on Overview, sees Quick current and the trend, and goes to Findings and back by the Level line", async ({
  page,
  signIn,
}) => {
  await signIn(ADA);
  await page.goto("/");

  await expect(page).toHaveURL(/\/overview$/);
  const cards = page.getByRole("list", { name: "The journey" }).getByRole("listitem");
  await expect(cards.filter({ hasText: "Quick" })).toHaveAttribute("aria-current", "step");
  // The demo seed writes every Finding now: none was Open 30 days ago, 7 are now, and 1 of 11 was fixed.
  await expect(page.locator(".trend-line")).toHaveText(
    "Open Findings went from 0 to 7 in 30 days; fix rate 9%.",
  );
  // Acme has no Catalogue on: the audit section keeps its line.
  await expect(
    page.getByText("Warden can answer this at Audit-ready, once Vouch checks your Controls."),
  ).toBeVisible();

  await page
    .getByRole("navigation", { name: "Pages" })
    .getByRole("link", { name: "Findings" })
    .click();
  await expect(page).toHaveURL(/\/findings$/);
  await expect(page.locator(".level-line")).toHaveText("Level: Quick · see the journey");

  // #1540: the journey sits after the audit answer, so the link lands on its heading. A phone's short window, so the
  // heading starts below it: Overview opened at its top doesn't show it.
  await page.setViewportSize({ width: 390, height: 500 });
  await page.getByRole("link", { name: "see the journey" }).click();
  await expect(page).toHaveURL(/\/overview#journey$/);
  await expect(page.locator(".trend-line")).toHaveText(
    "Open Findings went from 0 to 7 in 30 days; fix rate 9%.",
  );
  const heading = page.getByRole("heading", { level: 2, name: "The journey" });
  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  // At the top, as far as the page scrolls, and clear of the header, which scrolled away above it.
  const landed = await heading.evaluate((h) => {
    const scrolling = document.scrollingElement!;
    return {
      top: h.getBoundingClientRect().top,
      atBottom: scrolling.scrollTop + window.innerHeight >= scrolling.scrollHeight - 1,
      headerBottom: document.querySelector(".app-header")!.getBoundingClientRect().bottom,
    };
  });
  expect(landed.top < 16 || landed.atBottom, `the heading's top, ${landed.top}px`).toBe(true);
  expect(landed.headerBottom).toBeLessThanOrEqual(landed.top);
  expect(await isOnTop(heading)).toBe(true);
});

// #1540: the audit answer leads, so at a phone's width its heading is in the first screen, and the journey after it.
test("at 390px, Ada's Overview puts the audit heading above the journey's, within the first 844px", async ({
  page,
  signIn,
}) => {
  await signIn(ADA);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/overview");

  const auditHeading = page.getByRole("heading", { level: 2, name: "Are we ready for the audit?" });
  const journeyHeading = page.getByRole("heading", { level: 2, name: "The journey" });
  await expect(journeyHeading).toBeVisible();
  const auditBox = (await auditHeading.boundingBox())!;
  const journeyBox = (await journeyHeading.boundingBox())!;
  expect(auditBox.y + auditBox.height).toBeLessThanOrEqual(journeyBox.y);
  expect(auditBox.y).toBeLessThan(844);
});

/** Each journey item's top, rounded to whole pixels. */
const itemTops = (page: Page) =>
  page
    .locator(".journey-item")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));

/**
 * The journey strip's items as the page draws them: background, outline, each bar's colours, and the text colours of
 * the Level's word, its state and its notes (each colour the notes use once, so a note in any other colour shows).
 */
const stripLook = (page: Page) =>
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  page.locator(".journey-item").evaluateAll((items) =>
    items.map((item) => {
      const style = getComputedStyle(item);
      const bar = item.querySelector(".journey-bar")!;
      const colour = (element: Element) => getComputedStyle(element).color;
      const notes = [...item.querySelectorAll(".journey-note")];
      return {
        state: item.getAttribute("data-state"),
        background: style.backgroundColor,
        outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
        shadow: style.boxShadow,
        barHeight: bar.getBoundingClientRect().height,
        track: getComputedStyle(bar).backgroundColor,
        fill: getComputedStyle(bar.firstElementChild!).backgroundColor,
        level: colour(item.querySelector(".journey-level")!),
        stateWord: colour(item.querySelector(".journey-state")!),
        notes: [...new Set(notes.map(colour))],
      };
    }),
  );

// #1540: the journey is a quiet strip, not dark cards: every item on --surface in both schemes, the current Level
// outlined in 1px --focus-line, the bars a --line track with a bronze fill, the Level's word in --fg and its state and
// notes in --muted; and short, at most 160px, where its items sit side by side.
test("Ada's journey strip is on --surface in light and dark, the current Level outlined, and at most 160px tall at 1024 and 1600px", async ({
  page,
  signIn,
}) => {
  await signIn(ADA);
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/overview");
  await expect(page.locator(".journey-item")).toHaveCount(3);

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const token = await tokenColours(page, [
      "--surface",
      "--panel",
      "--line",
      "--focus-line",
      "--gold",
      "--fg",
      "--muted",
    ]);
    expect(token["--surface"], "the two surfaces differ, so the check tells them apart").not.toBe(
      token["--panel"],
    );
    expect(token["--fg"], "the two text colours differ too").not.toBe(token["--muted"]);
    const items = await stripLook(page);
    expect(items.map((item) => item.state)).toEqual(["current", "not-started", "not-started"]);
    for (const item of items) {
      expect(item, `${item.state} item in ${scheme}`).toEqual({
        state: item.state,
        background: token["--surface"],
        outline:
          item.state === "current"
            ? `solid 1px ${token["--focus-line"]}`
            : expect.stringMatching(/^none /),
        shadow: "none",
        barHeight: 6,
        track: token["--line"],
        fill: token["--gold"],
        level: token["--fg"],
        stateWord: token["--muted"],
        notes: [token["--muted"]],
      });
    }
  }

  // Side by side at 1024px; layout.spec.ts's Overview case reads them at 1600px.
  expect(new Set(await itemTops(page)).size, "the items side by side at 1024px").toBe(1);
  for (const width of [1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    const strip = (await page.getByRole("list", { name: "The journey" }).boundingBox())!;
    expect(strip.height, `the strip's height at ${width}px`).toBeLessThanOrEqual(160);
  }
});

// #1540: the Level's word and its state share a line. The narrowest items are in a 640px column, where they first sit
// side by side: Ask Warden pinned at its narrowest leaves one at 1208px or so, and "Audit-ready" with "Not started" is
// the longest pair.
test("in a 640px column, each journey item's state stays on the line of its Level's word (#1540)", async ({
  page,
  signIn,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: "pinned", width: 320 })),
  );
  await signIn(ADA);
  await page.setViewportSize({ width: 1240, height: 900 });
  await page.goto("/overview");
  await expect(page.locator(".ask-warden")).toHaveAttribute("data-shown", "pinned");
  await expect(page.locator(".journey-item")).toHaveCount(3);
  const column = () => page.locator("main.page").evaluate((main) => main.clientWidth);
  await page.setViewportSize({ width: 1240 - ((await column()) - 640), height: 900 });
  expect(await column()).toBe(640);
  expect(new Set(await itemTops(page)).size, "the items side by side").toBe(1);

  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  const heads = await page.locator(".journey-head").evaluateAll((all) =>
    all.map((head) => {
      const level = head.querySelector(".journey-level")!.getBoundingClientRect();
      const state = head.querySelector(".journey-state")!.getBoundingClientRect();
      return { pair: head.textContent, sameLine: state.top < level.bottom };
    }),
  );
  expect(heads).toEqual([
    { pair: "Quick Current", sameLine: true },
    { pair: "Standard Not started", sameLine: true },
    { pair: "Audit-ready Not started", sameLine: true },
  ]);
});

const ISA_REFS = ["1.3.3", "1.3.4", "4.1.3", "5.2.4"];

/** Each of ISA2027's four Controls reviewed by Elm's Admin with `body`. */
async function reviewEach(body: object) {
  for (const ref of ISA_REFS) {
    await sendAsAdmin(ELM, "POST", `${ISA_PATH}/controls/${ref}/reviews`, body);
  }
}

const audit = (page: Page) => page.getByRole("region", { name: "Are we ready for the audit?" });
const rows = (page: Page) =>
  audit(page).getByRole("list", { name: "VDA ISA 2027.1 Controls" }).getByRole("listitem");
const card = (page: Page, word: string) =>
  page
    .getByRole("list", { name: "The journey" })
    .getByRole("listitem")
    .filter({ has: page.locator(".journey-level", { hasText: word }) });

test("Elm's Overview answers from ISA2027's Controls as Mary reviews them, and its journey reaches Audit-ready (#341 stories 8 and 9)", async ({
  page,
  signIn,
}) => {
  await switchCatalogue(ELM, true);
  await signIn(MARY, ELM);
  await page.goto("/overview");

  // Nothing reviewed: every Control waits, and Audit-ready isn't started.
  await expect(audit(page).locator(".audit-answer")).toHaveText(
    "Not yet: 4 Controls waiting for review.",
  );
  await expect(rows(page).locator(".audit-ref")).toHaveText(ISA_REFS);
  await expect(rows(page).locator(".audit-review")).toHaveText(Array(4).fill("Not reviewed"));
  await expect(card(page, "Audit-ready").locator(".journey-state")).toHaveText("Not started");
  await expect(card(page, "Audit-ready")).toContainText("0 of 4 Controls have a review");
  await expect(card(page, "Quick")).toHaveAttribute("aria-current", "step");

  // Each confirmed at not evidenced (Elm has no Scan): four Gaps, and the Team is Audit-ready.
  await reviewEach({ outcome: "confirm" });
  await page.reload();
  await expect(audit(page).locator(".audit-answer")).toHaveText("Not yet: 4 Gaps.");
  await expect(rows(page).locator(".audit-verdict")).toHaveText(Array(4).fill("Not evidenced"));
  await expect(rows(page).locator(".audit-gap")).toHaveText(Array(4).fill("Gap"));
  await expect(card(page, "Audit-ready")).toHaveAttribute("aria-current", "step");
  await expect(card(page, "Audit-ready").locator(".journey-state")).toHaveText("Current");
  await expect(card(page, "Audit-ready")).toContainText("4 of 4 Controls have a review");
  // The Level passed Quick on reviews alone; with no Scan, Quick's card isn't Done.
  await expect(card(page, "Quick").locator(".journey-state")).toHaveText("Not started");
  await expect(card(page, "Quick")).toContainText("Next: the first Scan");
  await expect(card(page, "Quick")).not.toHaveAttribute("aria-current");
  // Elm's hook has sent nothing: the Level passed Standard without it, so its card isn't Done either.
  await expect(card(page, "Standard").locator(".journey-state")).toHaveText("Not started");
  await expect(card(page, "Standard")).toContainText(
    "Next: an Admin turns on the agent hook on Setup",
  );

  // Each overridden to not applicable: no Gap, every Control reviewed.
  await reviewEach({
    outcome: "override",
    verdict: "not_applicable",
    reason: "Elm builds no product this Control covers.",
  });
  await page.reload();
  await expect(audit(page).locator(".audit-answer")).toHaveText(
    "Yes: all 4 Controls are reviewed, with no Gaps.",
  );
  await expect(rows(page).locator(".audit-verdict")).toHaveText(Array(4).fill("Not applicable"));
  await expect(rows(page).locator(".audit-review")).toHaveText(Array(4).fill("Reviewed"));
  await expect(rows(page).locator(".audit-gap")).toHaveCount(0);
  await expect(card(page, "Standard").locator(".journey-state")).not.toHaveText("Done");
});

// #1550: an address that names a Control and an anchor (a link shared before selecting a Control dropped the anchor)
// opens as the Control's link alone does, at the page's top with its row in view, and the anchor leaves the address. At
// a phone's 844px, the journey's heading starts below the first screen, so landing on it would hide the row.
test("Elm's Overview opened at Control 1.3.3 and #journey lands on the Control's row, not the journey", async ({
  page,
  signIn,
}) => {
  await switchCatalogue(ELM, true);
  await signIn(MARY, ELM);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/overview?catalogue=vda-isa-2027.1&control=1.3.3#journey");

  const row = rows(page).filter({ has: page.locator(".audit-ref", { hasText: "1.3.3" }) });
  await expect(row.getByRole("button")).toHaveAttribute("aria-current", "true");
  await expect(row).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("heading", { level: 2, name: "The journey" })).not.toBeInViewport();
  await expect(page).toHaveURL(/\/overview\?catalogue=vda-isa-2027\.1&control=1\.3\.3$/);
});

// #1571: a Control the answer doesn't hold leaves the address, and the anchor, all the link has left, stays: the page
// lands on the journey as /overview#journey does. At 844px its heading starts below the first screen.
test("Elm's Overview opened at a Control it doesn't hold and #journey lands on the journey", async ({
  page,
  signIn,
}) => {
  await switchCatalogue(ELM, true);
  await signIn(MARY, ELM);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/overview?catalogue=vda-isa-2027.1&control=9.9.9#journey");

  await expect(page).toHaveURL(/\/overview#journey$/);
  await expect(page.getByRole("heading", { level: 2, name: "The journey" })).toBeInViewport({
    ratio: 1,
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await expect(rows(page).locator('[aria-current="true"]')).toHaveCount(0);
});

// Spec #225's story 12 (#500). The browser tests run no Judge (it would call a model), so Acme's real answer comes back
// at Standard with the hook sending and three sessions judged, one needing human review: what the server answers for
// those rows is overview-api.test.ts's, and every other case of the item is overview.test.ts's. The strip's items
// stack under 640px and sit three in a row from 640px; Overview changes nothing at 1100px (#1345). 1600px too, where
// the strip's items are widest (#1540).
for (const width of [390, 1024, 1600]) {
  test(`at ${width}px, Ada's Overview at Standard shows the Standard item current, full, with its sessions judged, and Quick done (#225 story 12)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/overview", async (route) => {
      const real = (await (await route.fetch()).json()) as Record<string, unknown>;
      return route.fulfill({
        json: {
          ...real,
          level: "standard",
          agent_sessions: { hook_active: true, judged: 3, needs_human_review: 1 },
        },
      });
    });
    await page.goto("/overview");

    const standard = card(page, "Standard");
    await expect(standard).toHaveAttribute("aria-current", "step");
    await expect(standard.locator(".journey-state")).toHaveText("Current");
    await expect(standard.getByRole("progressbar", { name: "Standard" })).toHaveAttribute(
      "aria-valuenow",
      "100",
    );
    await expect(standard.locator(".journey-note")).toHaveText([
      "3 sessions judged in 30 days, 1 needs human review",
    ]);
    await expect(card(page, "Quick").locator(".journey-state")).toHaveText("Done");
    await expect(card(page, "Quick")).not.toHaveAttribute("aria-current");
    await expectNoSidewaysScroll(page);
  });
}

for (const width of [390, 1024]) {
  test(`at ${width}px, Elm's audit section scrolls nothing sideways, its rows ${width < 640 ? "stacked" : "on one line"} (#341 story 8)`, async ({
    page,
    signIn,
  }) => {
    // On, whatever its reviews: the layout reads only the rows.
    await switchCatalogue(ELM, true);
    await page.setViewportSize({ width, height: 900 });
    await signIn(MARY, ELM);
    await page.goto("/overview");

    await expect(rows(page)).toHaveCount(4);
    await expect(audit(page).locator(".audit-answer")).toBeVisible();
    await expectNoSidewaysScroll(page);

    // Under 640px the Verdict sits below the question; from 640px beside it, on the same line.
    for (const row of await rows(page).all()) {
      const question = (await row.locator(".audit-question").boundingBox())!;
      const verdict = (await row.locator(".audit-verdict").boundingBox())!;
      if (width < 640) {
        expect(verdict.y).toBeGreaterThanOrEqual(question.y + question.height - 1);
      } else {
        expect(verdict.x).toBeGreaterThanOrEqual(question.x + question.width);
        expect(verdict.y).toBeLessThan(question.y + question.height);
      }
    }
  });
}
