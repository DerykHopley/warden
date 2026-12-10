// docs/design.md, Layout: the Findings page at 390, 1024 and 1600px, in light (and once in dark), with the Ask Warden
// panel closed, floating and pinned (where pinning is offered). Nothing scrolls sideways;
// under 640px one column and a table of Severity, Finding and Status; from 640 to 1100px the cards wrap two or three to
// a row; from 1100px five sit in a row; content stays within about 1480px, centred, and from 1100px it makes room for
// a floating panel.
//
// Every page, opened directly at one width per layout mode (#1412), scrolls nothing sideways: Products in Cedar (its
// Products stay out of Acme's Findings counts), Setup as Ada, the rest as Grace in Acme.
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { cedarCveFinding, openCveCard } from "./cedar-cve.ts";
import { rachelsReportedLaptop } from "./laptop-login.ts";
import {
  ACME,
  ADA,
  CEDAR,
  CHAT_ASSISTANT,
  CHIEN_SHIUNG,
  EMMY,
  ensureProduct,
  expect,
  giveLaptopProfile,
  GRACE,
  HEDY,
  IRENE,
  IVY,
  KATHERINE,
  KAURI,
  KAURI_SHARED_LAPTOPS,
  MAPLE,
  ROSALIND,
  signInEachTest,
  SIGNS_IN_ITSELF,
  test,
  type Person,
  type Team,
} from "./session.ts";
import { tokenColour, tokenColours, tokenFont } from "./token.ts";

const WIDTHS = [390, 1024, 1600] as const;
/**
 * One width per layout mode on a page with no 1100px rule (Products, People, Setup and its GitHub pages): under 640px,
 * and from 640px. A wider window lays such a page out as 1024px does (#1412).
 */
const PHONE_AND_WIDE = [390, 1024] as const;

signInEachTest(GRACE);

test.beforeAll(async () => {
  await ensureProduct(CEDAR, CHAT_ASSISTANT);
});

/**
 * Who opens each page, at which widths, and what it shows once it has loaded, so the check runs against its content,
 * not its waiting line. /findings and /overview are opened directly at each of their layout modes by their own tests
 * below.
 */
const PAGES: {
  path: string;
  person: Person;
  team: Team;
  widths: readonly number[];
  loaded: (page: Page) => Locator;
}[] = [
  // A Member's landing page is Findings: the /findings tests below cover its widths, so / is opened at one.
  {
    path: "/",
    person: GRACE,
    team: ACME,
    widths: [390],
    loaded: (page) => page.locator(".findings-table tbody tr").first(),
  },
  {
    path: "/products",
    person: KATHERINE,
    team: CEDAR,
    widths: PHONE_AND_WIDE,
    loaded: (page) => page.locator(".product").first(),
  },
  {
    path: "/people",
    person: GRACE,
    team: ACME,
    widths: PHONE_AND_WIDE,
    loaded: (page) => page.locator(".people tbody tr").first(),
  },
];

for (const { path, person, team, widths, loaded } of PAGES) {
  for (const width of widths) {
    test(
      `${path} opened directly at ${width}px in light: nothing scrolls sideways`,
      SIGNS_IN_ITSELF,
      async ({ page, signIn }) => {
        await signIn(person, team);
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: "light" });
        await page.goto(path);
        await expect(loaded(page)).toBeVisible();
        await expectNoSidewaysScroll(page);
      },
    );
  }
}

test(
  "Products under 640px: each Product's parts and dependency rows stack in one column",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(KATHERINE, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/products");
    const entry = page.locator(".product", { hasText: "Chat assistant" });
    await expect(entry).toBeVisible();
    const lefts = (selector: string) =>
      entry
        .locator(selector)
        // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors and hasText only: no accessible name
        .evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().left)));
    expect(new Set(await lefts(".product-part")).size).toBe(1);
    expect(new Set(await lefts(".dependency:first-child > *")).size).toBe(1);

    await page.setViewportSize({ width: 1024, height: 900 });
    expect(new Set(await lefts(".product-part")).size).toBe(2);
  },
);

/** Opens Edit's form on Chat assistant (two Repo URLs, two framework rows) as Cedar's Admin. */
async function openProductForm(page: Page) {
  await page.goto("/products");
  await page.getByRole("button", { name: "Edit Chat assistant" }).click();
  const form = page.getByRole("form", { name: "Edit Chat assistant" });
  await expect(form.locator(".dependency-fields")).toHaveCount(2);
  await expect(form.getByRole("textbox", { name: /^Repo URL/ })).toHaveCount(2);
  return form;
}

for (const width of PHONE_AND_WIDE) {
  test(
    `Products at ${width}px in light, with the Product form open: nothing scrolls sideways`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(HEDY, CEDAR);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await openProductForm(page);
      await expectNoSidewaysScroll(page);
    },
  );
}

for (const width of PHONE_AND_WIDE) {
  test(
    `Products at ${width}px in light, with the delete confirm open: nothing scrolls sideways`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(HEDY, CEDAR);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto("/products");
      await page.getByRole("button", { name: "Delete Chat assistant" }).click();
      await expect(
        page.getByRole("group", { name: "Delete Chat assistant? Its CVE Findings turn Fixed." }),
      ).toBeVisible();
      await expectNoSidewaysScroll(page);
    },
  );
}

test(
  "the Product form under 640px: a framework row's controls stack in one column; from 640px they sit side by side",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    const form = await openProductForm(page);
    const lefts = () =>
      form
        .locator(".dependency-fields")
        .first()
        .locator(":scope > *")
        // eslint-disable-next-line warden/no-evaluate-all -- the form is named by aria-label, not aria-labelledby
        .evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().left)));
    expect(new Set(await lefts()).size).toBe(1);

    await page.setViewportSize({ width: 1024, height: 900 });
    expect(new Set(await lefts()).size).toBe(5);
  },
);

async function openAt(page: Page, width: number, colorScheme: "light" | "dark") {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme });
  await page.goto("/findings");
  await expect(page.locator(".finding-card")).toHaveCount(5);
  await expect(page.locator(".findings-table tbody tr")).toHaveCount(7);
}

/** Each card's left and top, rounded to whole pixels. */
const cardBoxes = (page: Page) =>
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  page.locator(".finding-card").evaluateAll((cards) =>
    cards.map((card) => {
      const box = card.getBoundingClientRect();
      return { left: Math.round(box.left), top: Math.round(box.top) };
    }),
  );

const visibleColumns = (page: Page) =>
  page
    .locator(".findings-table thead th")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll((headers) =>
      headers.filter((th) => getComputedStyle(th).display !== "none").map((th) => th.textContent),
    );

/** Findings at each of its three layout modes in light, and once in dark, whose --bg the body wears (#1412). */
const FINDINGS_RUNS = [
  [390, "light"],
  [1024, "light"],
  [1600, "light"],
  [390, "dark"],
] as const;

for (const [width, scheme] of FINDINGS_RUNS) {
  test(`at ${width}px in ${scheme}, nothing scrolls sideways`, async ({ page }) => {
    await openAt(page, width, scheme);
    // The seed's longest title has a 41-character package name with no space in it.
    await expect(
      page.locator(".findings-table", { hasText: "@aws-sdk/client-cognito-identity-provider" }),
    ).toBeVisible();
    await expectNoSidewaysScroll(page);
    // The page follows the colour scheme: the body wears that scheme's --bg.
    const colours = await page.evaluate(() => ({
      body: getComputedStyle(document.body).backgroundColor,
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
    }));
    expect(colours.body).toBe(await tokenColour(page, "--bg"));
    expect(colours.dark).toBe(scheme === "dark");
  });
}

/**
 * The Ask Warden panel's states, one width per mode (#1412): full screen at 390px, floating at 1024px (it floats the same
 * way at 1600px), pinned at 1600px. Closed at 390px; closed at 1024 and 1600px is the page the tests above open there,
 * as the panel starts closed up to 1600px.
 */
const PANEL_STATES: Record<(typeof WIDTHS)[number], ("closed" | "floating" | "pinned")[]> = {
  390: ["closed", "floating"],
  1024: ["floating"],
  1600: ["pinned"],
};

for (const width of WIDTHS) {
  for (const state of PANEL_STATES[width]) {
    test(`at ${width}px in light, with the panel ${state} and a Finding focused, nothing scrolls sideways`, async ({
      page,
    }) => {
      // Pinned at its widest, the page has the least room. Selecting a row opens a closed panel floating; the seed's
      // longest title has a 41-character package name with no space in it.
      await page.addInitScript(
        (stored) => localStorage.setItem("warden.askWardenPanel", stored),
        JSON.stringify({ mode: state === "pinned" ? "pinned" : "closed", width: 680 }),
      );
      await openAt(page, width, "light");
      if (state !== "closed") {
        await page.locator(".finding-link", { hasText: "@aws-sdk" }).click();
        await expect(page.locator(".detail-card")).toBeVisible();
        await expect(page.locator(".ask-warden")).toHaveAttribute(
          "data-shown",
          state === "floating" && width < 640 ? "full-screen" : state,
        );
      }
      await expectNoSidewaysScroll(page);
    });
  }
}

// A Cedar CVE Finding's card, its Patch section loaded (the assessment's reason, reasons and links are the card's
// longest text): full screen at 390px, floating at 1024px, and pinned at 1600px.
for (const width of WIDTHS) {
  for (const state of PANEL_STATES[width].filter((s) => s !== "closed")) {
    test(
      `at ${width}px, with the panel ${state} and a CVE Finding's Patch section shown, nothing scrolls sideways`,
      SIGNS_IN_ITSELF,
      async ({ page, signIn }) => {
        const finding = await cedarCveFinding();
        await signIn(HEDY, CEDAR);
        await page.addInitScript(
          (stored) => localStorage.setItem("warden.askWardenPanel", stored),
          JSON.stringify({ mode: state === "pinned" ? "pinned" : "closed", width: 680 }),
        );
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/findings");
        await openCveCard(page, finding);
        await expect(page.locator(".ask-warden")).toHaveAttribute(
          "data-shown",
          state === "floating" && width < 640 ? "full-screen" : state,
        );
        await expectNoSidewaysScroll(page);
      },
    );
  }
}

/** Each journey item's left and top, rounded to whole pixels. */
const journeyBoxes = (page: Page) =>
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  page.locator(".journey-item").evaluateAll((items) =>
    items.map((item) => {
      const box = item.getBoundingClientRect();
      return { left: Math.round(box.left), top: Math.round(box.top) };
    }),
  );

// The Overview: closed, and pinned where pinning is offered (from 1100px). The journey strip's items stack under a
// 640px column and sit three in a row from it. Overview has no 1100px rule, so one width per mode (#1412): 390px, and
// 1600px, where the content's 1480px limit is reached and the panel can be pinned.
const OVERVIEW_PANEL: Record<(typeof WIDTHS)[number], ("closed" | "pinned")[]> = {
  390: ["closed"],
  1024: [],
  1600: ["closed", "pinned"],
};

for (const width of WIDTHS) {
  for (const state of OVERVIEW_PANEL[width]) {
    test(`Overview at ${width}px in light, with the panel ${state}: nothing scrolls sideways, and the journey's items fit`, async ({
      page,
    }) => {
      await page.addInitScript(
        (stored) => localStorage.setItem("warden.askWardenPanel", stored),
        JSON.stringify({ mode: state, width: 680 }),
      );
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto("/overview");
      await expect(page.locator(".journey-item")).toHaveCount(3);
      await expect(page.locator(".trend-line")).toBeVisible();
      if (state === "pinned") {
        await expect(page.locator(".ask-warden")).toHaveAttribute("data-shown", "pinned");
      }

      await expectNoSidewaysScroll(page);
      const main = await page.locator("main.page").boundingBox();
      expect(main!.width).toBeLessThanOrEqual(1480);

      const boxes = await journeyBoxes(page);
      if (width === 390) {
        expect(new Set(boxes.map((b) => b.left)).size).toBe(1);
        expect(new Set(boxes.map((b) => b.top)).size).toBe(3);
      }
      if (width === 1600) {
        expect(new Set(boxes.map((b) => b.top)).size).toBe(1);
        expect(new Set(boxes.map((b) => b.left)).size).toBe(3);
      }
    });
  }
}

test("at 1100px with the panel pinned 680px wide, nothing scrolls sideways and the cards wrap to the page's column", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: "pinned", width: 680 })),
  );
  await openAt(page, 1100, "light");
  await expect(page.locator(".ask-warden")).toHaveAttribute("data-shown", "pinned");
  await expectNoSidewaysScroll(page);
  // The panel shows capped at 462px, leaving a 390px column (1100px less the 248px sidebar and the panel, #1503), a
  // phone's: the cards stack, and the table drops its Asset column.
  const boxes = await cardBoxes(page);
  expect(new Set(boxes.map((b) => b.top)).size).toBe(5);
  expect(await visibleColumns(page)).toEqual(["Severity", "Finding", "Status"]);
});

// People and Me at 1100px with the panel stored 680px wide (#1492): the panel shows capped, so the column is 390px
// floating or pinned (#1503), a phone's. People's tables, and the invitations and Devices tables that share their
// `.people` look, fit it: nothing inside the page runs under the panel. From 640px of column (1024px, panel closed)
// People's table keeps its 16px padding and its Joined column.

/** Every element inside `main.page` whose right edge is past the Ask Warden panel's left edge, and the sideways scroll. */
async function expectNothingUnderThePanel(page: Page) {
  const panelLeft = await page
    .locator(".ask-warden")
    .evaluate((panel) => panel.getBoundingClientRect().left);
  const underThePanel = await page
    .locator("main.page *")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll(
      (all, left) =>
        all
          .filter((el) => el.getBoundingClientRect().right > left + 0.5)
          .map((el) => el.outerHTML.slice(0, 80)),
      panelLeft,
    );
  expect(underThePanel).toEqual([]);
  await expectNoSidewaysScroll(page);
}

/**
 * Every element and every piece of text inside `main.page` that ends past its right edge, and the sideways scroll
 * (#1503). Text is measured line by line (each text node's `Range.getClientRects()`), so an unbroken word that runs out
 * of a box that itself fits is found too.
 */
async function expectNothingPastThePage(page: Page) {
  const pastThePage = await page.locator("main.page").evaluate((main) => {
    const right = main.getBoundingClientRect().right + 0.5;
    const found: string[] = [];
    for (const el of Array.from(main.querySelectorAll("*"))) {
      if (el.getBoundingClientRect().right > right) found.push(el.outerHTML.slice(0, 80));
    }
    const texts = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
      range.selectNodeContents(text);
      const line = Array.from(range.getClientRects()).find((rect) => rect.right > right);
      if (line !== undefined) {
        found.push(`text "${(text.textContent ?? "").slice(0, 60)}" ends at ${line.right}`);
      }
    }
    return found;
  });
  expect(pastThePage).toEqual([]);
  await expectNoSidewaysScroll(page);
}

/** Opens `path` at 1100px with the panel stored 680px wide: pinned, or closed and then opened floating from its button. */
async function openBesideTheWidePanel(
  page: Page,
  path: string,
  state: "floating" | "pinned",
  loaded: (page: Page) => Locator,
) {
  await page.addInitScript(
    (stored) => localStorage.setItem("warden.askWardenPanel", stored),
    JSON.stringify({ mode: state === "pinned" ? "pinned" : "closed", width: 680 }),
  );
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(path);
  await expect(loaded(page)).toBeVisible();
  // An Admin's Devices and invitations are read after the people: wait for every read, so their tables are measured.
  await page.waitForLoadState("networkidle");
  if (state === "pinned") {
    await expect(page.locator(".ask-warden")).toHaveAttribute("data-shown", "pinned");
  } else {
    await openFloating(page);
  }
}

/**
 * `test`, with `rachelsLaptop`: Rachel's laptop logged in to Maple and reported, at most once per worker, so People's
 * Devices show it to Emmy: Maple's laptop starts are limited per hour, and Rachel's row stays. The worker owns the
 * request context the login runs on, so it outlives the test that first asks (a test's own `request` is disposed when
 * it ends). Nothing logs in until a test calls it; a login that fails is tried again by the next test that asks. A
 * start may wait out the server's per-address limit while other specs log laptops in, so a test asking gets the slow
 * test's time.
 */
const laptopTest = test.extend<object, { rachelsLaptop: () => Promise<string> }>({
  rachelsLaptop: [
    async ({ playwright }, use) => {
      const request = await playwright.request.newContext();
      let loggedIn: Promise<string> | undefined;
      await use(() => {
        test.slow();
        loggedIn ??= rachelsReportedLaptop(request, process.env.E2E_BASE_URL!).catch(
          (error: unknown) => {
            loggedIn = undefined;
            throw error;
          },
        );
        return loggedIn;
      });
      await request.dispose();
    },
    { scope: "worker" },
  ],
});

const BESIDE_THE_WIDE_PANEL: {
  who: string;
  path: string;
  person: Person;
  /** Acme, unless it says. */
  team?: Team;
  /** Whether the page needs Rachel's laptop logged in and reported first (`rachelsLaptop`). */
  withRachelsLaptop?: boolean;
  /** Whether the text helper measures the page's text too (#1503). */
  measuresText?: boolean;
  loaded: (page: Page) => Locator;
}[] = [
  // An Admin's People: a Role picker in each row but the only Admin's.
  {
    who: "an Admin",
    path: "/people",
    person: ADA,
    loaded: (page) => page.locator(".people .role-picker").first(),
  },
  // A Member's People: the Role word in each row.
  {
    who: "a Member",
    path: "/people",
    person: GRACE,
    loaded: (page) => page.locator(".people tbody tr").first(),
  },
  {
    who: "a Member",
    path: "/me",
    person: GRACE,
    loaded: (page) => page.getByRole("region", { name: "Your sessions" }),
  },
  // People's Devices table, an Admin's view, with Rachel's laptop logged in and reported (#1503).
  {
    who: "an Admin with a reported Device",
    path: "/people",
    person: EMMY,
    team: MAPLE,
    withRachelsLaptop: true,
    measuresText: true,
    loaded: (page) => page.getByRole("table", { name: "Devices" }).locator("tbody tr").first(),
  },
];

for (const {
  who,
  path,
  person,
  team,
  withRachelsLaptop,
  measuresText,
  loaded,
} of BESIDE_THE_WIDE_PANEL) {
  for (const state of ["floating", "pinned"] as const) {
    laptopTest(
      `${path} as ${who} at 1100px with the panel ${state} 680px wide: nothing runs under the panel`,
      SIGNS_IN_ITSELF,
      async ({ page, signIn, rachelsLaptop }) => {
        if (withRachelsLaptop === true) await rachelsLaptop();
        await signIn(person, team ?? ACME);
        await openBesideTheWidePanel(page, path, state, loaded);
        await expectNothingUnderThePanel(page);
        if (measuresText === true) await expectNothingPastThePage(page);
      },
    );
  }
}

test(
  "/people at 1024px keeps its table's 16px padding and Joined column; opening the 680px panel floating at 1100px narrows them",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(ADA, ACME);
    await page.addInitScript(() =>
      localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: "closed", width: 680 })),
    );
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/people");
    const table = page.getByRole("table", { name: "In the Team" });
    await expect(table.locator(".role-picker").first()).toBeVisible();
    const paddingLeft = () =>
      table
        .locator("td")
        .first()
        .evaluate((td) => getComputedStyle(td).paddingLeft);
    expect(await paddingLeft()).toBe("16px");
    await expect(table.getByRole("columnheader", { name: "Joined" })).toBeVisible();

    await page.setViewportSize({ width: 1100, height: 900 });
    await openFloating(page);
    expect(await paddingLeft()).toBe("10px");
    await expect(table.getByRole("columnheader", { name: "Joined" })).toBeHidden();
  },
);

test(
  "/people as an Admin with an invitation not accepted yet, at 1100px with the panel floating 680px wide: nothing in the invitations runs under the panel",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(IRENE, IVY);
    // A new address each run, so the row found is this test's: Ivy's Clerk fake keeps it, as invitation.spec.ts's does.
    const address = `pending-layout-${randomUUID().slice(0, 8)}@ivy.test`;
    await openBesideTheWidePanel(page, "/people", "floating", (page) =>
      page.getByRole("form", { name: "Invite someone" }),
    );
    // Sent with the panel open: the form fits the 390px column too.
    const form = page.getByRole("form", { name: "Invite someone" });
    await form.getByRole("textbox", { name: "Email address" }).fill(address);
    await form.getByRole("combobox", { name: "Role" }).selectOption({ label: "Lead" });
    await form.getByRole("button", { name: "Send" }).click();
    await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);
    const pending = page.getByRole("table", { name: "Invited, not joined yet" });
    await expect(pending.getByRole("row", { name: new RegExp(address) })).toBeVisible();
    await expect(
      pending.getByRole("button", { name: `Revoke the invitation to ${address}` }),
    ).toBeVisible();

    await expectNothingUnderThePanel(page);
  },
);

// From 1100px an open panel shows its stored width capped so the page column keeps 390px, a phone's width (#1503):
// 1100px less the 248px sidebar, a floating panel's two 16px insets and 390px is 430px floating, 462px pinned. The
// stored width stays, so a wider window shows it again.

for (const [state, shown] of [
  ["floating", 430],
  ["pinned", 462],
] as const) {
  test(
    `/people as an Admin at 1100px with the panel stored 680px wide, ${state}: it shows ${shown}px wide, the page keeps a 390px column, the stored width stays, and at 1600px it shows 680px`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(ADA, ACME);
      await openBesideTheWidePanel(page, "/people", state, (page) =>
        page.locator(".people .role-picker").first(),
      );
      const panelWidth = () =>
        floatingPanel(page).evaluate((panel) => panel.getBoundingClientRect().width);
      expect(await panelWidth()).toBe(shown);
      // `main.page`'s content box: 390px less its 16px padding each side.
      const content = await page.locator("main.page").evaluate((main) => {
        const style = getComputedStyle(main);
        return main.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      });
      expect(content).toBeGreaterThanOrEqual(358);
      const stored = () =>
        page.evaluate(() => JSON.parse(localStorage.getItem("warden.askWardenPanel") ?? "null"));
      expect(await stored()).toEqual({ mode: state, width: 680 });

      await page.setViewportSize({ width: 1600, height: 900 });
      await expect.poll(panelWidth).toBe(680);
      await expect(floatingPanel(page)).toHaveAttribute("data-shown", state);
      expect(await stored()).toEqual({ mode: state, width: 680 });
    },
  );
}

// A classic scroll bar takes its width from the document's, not the window's, so the cap follows the document's width
// as the bar comes or goes. Whether a browser draws one that takes room depends on its platform and launch flags (the
// CI runner's Chromium drew none, #1503), so the test takes a 17px bar's room with a border on the root instead: the
// frame lays out in what's left, and the root's box resizes without the window resizing, as when a bar comes. The
// root's `clientWidth` is the window's less a bar, never less a border (CSSOM View), so a stand-in on the root leaves
// its right border out as it would a bar; the shell's ResizeObserver and its read are the real ones. Every browser.
test(
  "/people as an Admin at 1100px with the panel pinned, stored 680px wide: when a scroll bar comes, the panel narrows so the column keeps 390px (#1503)",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(ADA, ACME);
    await openBesideTheWidePanel(page, "/people", "pinned", (page) =>
      page.locator(".people .role-picker").first(),
    );
    await page.evaluate(() => {
      const root = document.documentElement;
      const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth")!.get!;
      Object.defineProperty(root, "clientWidth", {
        configurable: true,
        get: () => clientWidth.call(root) - parseFloat(getComputedStyle(root).borderRightWidth),
      });
    });
    const widths = () =>
      page.evaluate(() => ({
        document: document.documentElement.clientWidth,
        panel: document.querySelector(".ask-warden")!.getBoundingClientRect().width,
        column: document.querySelector(".app-column")!.getBoundingClientRect().width,
      }));
    const before = await widths();
    // The column's box holds the 248px sidebar's room and the page column.
    expect(before.column).toBe(248 + 390);

    // A 17px scroll bar's room goes, and the window doesn't resize.
    await page.addStyleTag({ content: "html { border-right: 17px solid transparent; }" });

    await expect.poll(async () => (await widths()).document).toBe(before.document - 17);
    await expect.poll(async () => (await widths()).column).toBe(248 + 390);
    expect((await widths()).panel).toBe(before.document - 17 - 248 - 390);
  },
);

/** Sends an invitation to `address` as a Lead from People's form, and waits for its line and its pending row. */
async function sendInvitation(page: Page, address: string) {
  const form = page.getByRole("form", { name: "Invite someone" });
  await form.getByRole("textbox", { name: "Email address" }).fill(address);
  await form.getByRole("combobox", { name: "Role" }).selectOption({ label: "Lead" });
  await form.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("status")).toHaveText(`Invitation sent to ${address}.`);
  const pending = page.getByRole("table", { name: "Invited, not joined yet" });
  await expect(pending.getByRole("row", { name: new RegExp(address) })).toBeVisible();
}

for (const state of ["floating", "pinned"] as const) {
  test(
    `/people as an Admin with an invitation not accepted yet, at 1100px with the panel ${state} 680px wide: no element and no text runs past the page`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(IRENE, IVY);
      // A new address each run, so the row found is this test's.
      const address = `pending-layout-${randomUUID().slice(0, 8)}@ivy.test`;
      await openBesideTheWidePanel(page, "/people", state, (page) =>
        page.getByRole("form", { name: "Invite someone" }),
      );
      await sendInvitation(page, address);
      await expectNothingPastThePage(page);
    },
  );
}

test(
  "/people as an Admin at 1100px with the panel floating 680px wide: an invitation to an address of 64 characters before the @ wraps its sent line inside the page",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(IRENE, IVY);
    const local = `long-${randomUUID().replaceAll("-", "")}`.padEnd(64, "x");
    expect(local).toHaveLength(64);
    const address = `${local}@ivy.test`;
    await openBesideTheWidePanel(page, "/people", "floating", (page) =>
      page.getByRole("form", { name: "Invite someone" }),
    );
    await sendInvitation(page, address);
    await expectNothingPastThePage(page);
  },
);

// People's words break only between words, its members table has a visible heading, and a pick to or from Admin asks
// first (#1537). As Ada in Acme, with Grace made a Lead and two pending invitations, one to a long address, in the
// answers this page reads only: nothing is written, so Acme's other tests see Grace as the Member she is.

/** A long address, 64 characters before the @, with no break in it. */
const LONG_ADDRESS = `${"a-very-long-pending-invitation-address-".padEnd(64, "x")}@acme.test`;

/** A Lead's user id, 64 characters with no break in it, whom Clerk doesn't list: the table names them by it. */
const LONG_USER_ID = "user_".padEnd(64, "x");

/**
 * Serves Acme's people with Grace as a Lead, and two invitations not accepted yet, the first to `LONG_ADDRESS`. With
 * `withLongUserId`, one more Lead joined as Grace did: `LONG_USER_ID`.
 */
async function graceALeadWithInvitations(page: Page, withLongUserId = false) {
  await page.route("**/api/team/members", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { members: { userId: string; role: string }[] };
    for (const member of body.members) if (member.userId === GRACE.userId) member.role = "lead";
    const grace = body.members.find((member) => member.userId === GRACE.userId);
    if (withLongUserId && grace !== undefined) {
      body.members.push({ ...grace, userId: LONG_USER_ID });
    }
    return route.fulfill({ response, json: body });
  });
  await page.route("**/api/team/invitations", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const invitedAt = new Date().toISOString();
    return route.fulfill({
      json: {
        invitations: [
          { id: "inv_e2e_long", emailAddress: LONG_ADDRESS, role: "lead", invitedAt },
          { id: "inv_e2e_short", emailAddress: "lin@acme.test", role: "lead", invitedAt },
        ],
      },
    });
  });
}

/**
 * Opens People as Ada in Acme at `width`, once Grace's Role picker shows and every read has answered; with
 * `withLongUserId`, as `graceALeadWithInvitations` says.
 */
async function openAcmePeopleAt(page: Page, width: number, withLongUserId = false) {
  await graceALeadWithInvitations(page, withLongUserId);
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/people");
  await expect(
    page.getByRole("combobox", { name: `Role for ${GRACE.firstName} ${GRACE.lastName}` }),
  ).toHaveValue("lead");
  await page.waitForLoadState("networkidle");
}

/**
 * The text of each of `targets` that takes more than one line of its font: its text's box (a Range round its words,
 * not the element, whose padding and 44px floor aren't lines) against the font's line height.
 */
const brokenTexts = (targets: Locator) =>
  // eslint-disable-next-line warden/no-evaluate-all -- its one caller passes CSS selectors only: no accessible name
  targets.evaluateAll((all) =>
    all.flatMap((el) => {
      const style = getComputedStyle(el);
      const lineHeight =
        style.lineHeight === "normal"
          ? parseFloat(style.fontSize) * 1.2
          : parseFloat(style.lineHeight);
      const range = document.createRange();
      range.selectNodeContents(el);
      const height = range.getBoundingClientRect().height;
      return height > lineHeight * 1.5
        ? [`"${el.textContent}": ${height}px, a line ${lineHeight}px`]
        : [];
    }),
  );

test(
  "/people at 390px as an Admin, with pending invitations and a Lead: no header, Role word or button breaks inside a word, a long address wraps in its cell, and nothing scrolls sideways (#1537)",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(ADA, ACME);
    await openAcmePeopleAt(page, 390);
    const invitations = page.getByRole("table", { name: "Invited, not joined yet" });
    const team = page.getByRole("table", { name: "In the Team" });
    await expect(invitations.getByRole("button", { name: /^Revoke / })).toHaveCount(2);

    const words = page.locator(
      [
        ".people th",
        ".pending-invitations td:nth-child(2)",
        ".pending-invitations .revoke-cell button",
        ".people .role-word",
      ].join(", "),
    );
    // Both tables' "Role" headers, both invitations' "Lead" and "Revoke", and Ada's "Admin": the only Admin's word.
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    expect(await words.allTextContents()).toEqual(
      expect.arrayContaining(["Role", "Lead", "Revoke", "Admin"]),
    );
    expect(await brokenTexts(words)).toEqual([]);
    await expect(team.getByRole("columnheader", { name: "Role" })).toBeVisible();

    // The long address wraps inside its own cell.
    const longCell = invitations.getByRole("cell", { name: LONG_ADDRESS, exact: true });
    const fits = await longCell.evaluate((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return {
        lines: range.getClientRects().length,
        textRight: range.getBoundingClientRect().right,
        cellRight: cell.getBoundingClientRect().right,
      };
    });
    expect(fits.lines).toBeGreaterThan(1);
    expect(fits.textRight).toBeLessThanOrEqual(fits.cellRight + 0.5);
    await expectNoSidewaysScroll(page);
  },
);

test(
  "/people at 390px: the Role confirm for a Lead named by a long user id wraps the id in its question, and nothing scrolls sideways (#1537)",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(ADA, ACME);
    await openAcmePeopleAt(page, 390, true);
    await expectNoSidewaysScroll(page);

    await page.getByRole("combobox", { name: `Role for ${LONG_USER_ID}` }).selectOption({
      label: "Admin",
    });

    const confirm = page.getByRole("group", { name: `Make ${LONG_USER_ID} an Admin?` });
    await expect(confirm).toBeVisible();
    // The id wraps on more lines, inside the window.
    const fits = await confirm.locator(".delete-question").evaluate((question) => {
      const range = document.createRange();
      range.selectNodeContents(question);
      return {
        lines: range.getClientRects().length,
        textRight: range.getBoundingClientRect().right,
        windowRight: document.documentElement.clientWidth,
      };
    });
    expect(fits.lines).toBeGreaterThan(1);
    expect(fits.textRight).toBeLessThanOrEqual(fits.windowRight);
    await expectNoSidewaysScroll(page);
  },
);

for (const width of WIDTHS) {
  test(
    `/people at ${width}px: the members table shows the h2 "In the Team", which names it (#1537)`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(ADA, ACME);
      await openAcmePeopleAt(page, width);
      const heading = page.getByRole("heading", { level: 2, name: "In the Team" });
      await expect(heading).toBeVisible();
      await expect(page.getByRole("table", { name: "In the Team" })).toBeVisible();
      await expectNoSidewaysScroll(page);
    },
  );

  test(
    `/people at ${width}px: Ada picks Admin for Grace, a Lead, and the confirm's Change Role and Cancel are 44px targets with the focus ring; then she cancels (#1537)`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(ADA, ACME);
      await openAcmePeopleAt(page, width);
      const name = `${GRACE.firstName} ${GRACE.lastName}`;

      await page.getByRole("combobox", { name: `Role for ${name}` }).selectOption({
        label: "Admin",
      });

      const confirm = page.getByRole("group", { name: `Make ${name} an Admin?` });
      await expect(confirm).toBeVisible();
      const changeRole = confirm.getByRole("button", { name: "Change Role" });
      const cancel = confirm.getByRole("button", { name: "Cancel" });
      await expectTargets([changeRole, cancel]);
      await expectRings(page, [changeRole, cancel]);
      await expectNoSidewaysScroll(page);

      // What Cancel and Esc do (Lead back, nothing sent, focus on the picker) is People.test.tsx's to prove.
      await cancel.click();
    },
  );
}

/**
 * Each select dressed as a Role picker inside `main.page` (Role pickers, Laptop profile selects, Device kind selects)
 * whose width can't show its whole current value: under its selected option's text, in the select's own font, plus its
 * left and right padding and 16px for the arrow. Returns those cut off, and the name of each one measured.
 */
const pickersCutOff = (page: Page) =>
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  page.locator("main.page select.role-picker").evaluateAll((selects) => {
    const measured: string[] = [];
    const cutOff: string[] = [];
    for (const select of selects as HTMLSelectElement[]) {
      const style = getComputedStyle(select);
      const probe = document.createElement("span");
      probe.textContent = select.selectedOptions[0]?.text ?? "";
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        whiteSpace: "pre",
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        fontStyle: style.fontStyle,
        fontStretch: style.fontStretch,
        letterSpacing: style.letterSpacing,
      });
      document.body.append(probe);
      const text = probe.getBoundingClientRect().width;
      probe.remove();
      const needs = text + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 16;
      const width = select.getBoundingClientRect().width;
      const name = select.getAttribute("aria-label") ?? "";
      measured.push(name);
      if (width + 0.5 < needs) cutOff.push(`${name}: ${width}px, needs ${Math.ceil(needs)}px`);
    }
    return { measured, cutOff };
  });

/** Who opens People for each kind of picker, and the one it must measure. */
const PICKERS: {
  what: string;
  person: Person;
  team: Team;
  /** Whether People needs Rachel's laptop logged in and reported first (`rachelsLaptop`). */
  withRachelsLaptop?: boolean;
  named: RegExp;
  /** A long value the one it measures holds, given through the API before People opens, so each run measures it. */
  holding?: { value: string; give: () => Promise<void> };
}[] = [
  { what: "an Admin's Role pickers", person: ADA, team: ACME, named: /^Role for / },
  {
    what: "a Laptop profile select",
    person: ROSALIND,
    team: KAURI,
    named: /^Laptop profile for Chien-Shiung Wu$/,
    // Given here, not left to laptop-profile-people.spec.ts having run first (#1594). The full lane's browsers give it
    // at once and nothing takes it away, so giving it again changes nothing.
    holding: {
      value: KAURI_SHARED_LAPTOPS,
      give: () => giveLaptopProfile(KAURI, CHIEN_SHIUNG, KAURI_SHARED_LAPTOPS),
    },
  },
  {
    what: "a Device kind select",
    person: EMMY,
    team: MAPLE,
    withRachelsLaptop: true,
    named: /^Kind for Rachel Carson's Device/,
  },
];

/** Checks the first picker named `named` shows `holding`'s value, when there is one, so that value is what's measured. */
async function expectHolding(page: Page, named: RegExp, holding?: { value: string }) {
  if (holding === undefined) return;
  await expect(
    page.getByRole("combobox", { name: named }).first().locator("option:checked"),
  ).toHaveText(holding.value);
}

for (const { what, person, team, withRachelsLaptop, named, holding } of PICKERS) {
  laptopTest(
    `/people: ${what} shows its whole value at 1024px with the panel closed, and at 1100px with the panel floating 680px wide`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn, rachelsLaptop }) => {
      if (withRachelsLaptop === true) await rachelsLaptop();
      await holding?.give();
      await signIn(person, team);
      await page.addInitScript(() =>
        localStorage.setItem(
          "warden.askWardenPanel",
          JSON.stringify({ mode: "closed", width: 680 }),
        ),
      );
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto("/people");
      await expect(page.getByRole("combobox", { name: named }).first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectHolding(page, named, holding);
      const closed = await pickersCutOff(page);
      expect(closed.measured.some((name) => named.test(name))).toBe(true);
      expect(closed.cutOff).toEqual([]);

      await page.setViewportSize({ width: 1100, height: 900 });
      await openFloating(page);
      expect((await pickersCutOff(page)).cutOff).toEqual([]);
    },
  );

  laptopTest(
    `/people: ${what} shows its whole value at 1100px with the panel pinned 680px wide`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn, rachelsLaptop }) => {
      if (withRachelsLaptop === true) await rachelsLaptop();
      await holding?.give();
      await signIn(person, team);
      await openBesideTheWidePanel(page, "/people", "pinned", (page) =>
        page.getByRole("combobox", { name: named }).first(),
      );
      await expectHolding(page, named, holding);
      const pinned = await pickersCutOff(page);
      expect(pinned.measured.some((name) => named.test(name))).toBe(true);
      expect(pinned.cutOff).toEqual([]);
    },
  );
}

test("at 390px, a title holding a 60-character word with no break in it still doesn't scroll sideways", async ({
  page,
}) => {
  await openAt(page, 390, "light");
  // No hyphen, slash or space: nothing the browser would break at on its own.
  await page
    .locator(".findings-table .finding-title")
    .first()
    .evaluate((title) => (title.textContent = `${"Unbroken".repeat(7)}Name`));
  await expectNoSidewaysScroll(page);
});

// The header's width depends on the fonts the machine has: four page links fitted with this machine's Noto Sans and
// scrolled 9px sideways with the CI runner's DejaVu Sans (#141). Wider letters stand in for a wider font, so this test
// fails on any machine while the header can't wrap.
test("at 390px with the header's text a tenth of an em wider per letter, the header wraps instead of scrolling sideways, and each page link stays 44 by 44px", async ({
  page,
}) => {
  await openAt(page, 390, "light");
  await page.addStyleTag({ content: ".app-header { letter-spacing: 0.1em; }" });
  const clientWidth = await expectNoSidewaysScroll(page);
  const links = page.getByRole("navigation", { name: "Pages" }).getByRole("link");
  await expect(links).toHaveCount(6);
  // eslint-disable-next-line warden/no-evaluate-all -- the Pages nav is named by aria-label, not aria-labelledby
  for (const box of await links.evaluateAll((all) => all.map((a) => a.getBoundingClientRect()))) {
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.right).toBeLessThanOrEqual(clientWidth);
  }
});

test("under 640px: the cards stack in one column, and the table shows Severity, Finding and Status", async ({
  page,
}) => {
  await openAt(page, 390, "light");
  const boxes = await cardBoxes(page);
  expect(new Set(boxes.map((b) => b.left)).size).toBe(1);
  expect(boxes.map((b) => b.top)).toEqual([...boxes.map((b) => b.top)].sort((a, b) => a - b));
  expect(new Set(boxes.map((b) => b.top)).size).toBe(5);
  expect(await visibleColumns(page)).toEqual(["Severity", "Finding", "Status"]);
});

test("at 1024px: the cards wrap two or three to a row, and the table shows all four columns", async ({
  page,
}) => {
  await openAt(page, 1024, "light");
  const boxes = await cardBoxes(page);
  const firstRow = boxes.filter((b) => b.top === boxes[0]!.top);
  expect([2, 3]).toContain(firstRow.length);
  expect(await visibleColumns(page)).toEqual(["Severity", "Finding", "Asset", "Status"]);
});

test("at 1600px: five cards sit in one row, and the content stays within 1480px, centred between the sidebar and the window's right edge", async ({
  page,
}) => {
  await openAt(page, 1600, "light");
  const boxes = await cardBoxes(page);
  expect(new Set(boxes.map((b) => b.top)).size).toBe(1);
  const main = await page.locator("main.page").boundingBox();
  expect(main!.width).toBeLessThanOrEqual(1480);
  const sidebar = await page.getByRole("banner").boundingBox();
  const left = main!.x - (sidebar!.x + sidebar!.width);
  const right = 1600 - (main!.x + main!.width);
  expect(left).toBeGreaterThanOrEqual(0);
  expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
});

// Story 5 of spec #1448 (#1456): surfaces are flat, told apart by their hairline border, with 6px corners and no
// shadow; labels and table headers are small uppercase Source Serif 4, never monospace.
test("at 1024px, a Start here card, the Ask Warden button and the floating panel are flat with 6px corners, and a table header is small uppercase serif", async ({
  page,
}) => {
  const surface = (locator: Locator) =>
    locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return { shadow: style.boxShadow, radius: style.borderTopLeftRadius };
    });
  const flat = { shadow: "none", radius: "6px" };

  await openAt(page, 1024, "light");
  expect(await surface(page.locator(".start-here .finding-card").first())).toEqual(flat);
  const button = page.locator(".ask-warden-button");
  expect(await surface(button)).toEqual(flat);

  await button.click();
  const panel = page.locator(".ask-warden");
  await expect(panel).toHaveAttribute("data-shown", "floating");
  expect(await surface(panel)).toEqual(flat);

  const header = await page
    .locator(".findings-table thead th")
    .first()
    .evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        family: style.fontFamily,
        transform: style.textTransform,
        size: parseFloat(style.fontSize),
      };
    });
  expect(header.family).toMatch(/^"?Source Serif 4"?,/);
  expect(header.transform).toBe("uppercase");
  // 0.72rem of the root's 16px; Firefox rounds 11.52px to 11.5167px.
  expect(header.size).toBeCloseTo(11.52, 1);
});

/** A card's own surface: its background, its top border's width and colour, its shadow and its corner. */
const cardSurface = (card: Locator) =>
  card.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      background: style.backgroundColor,
      borderWidth: style.borderTopWidth,
      border: style.borderTopColor,
      shadow: style.boxShadow,
      radius: style.borderTopLeftRadius,
    };
  });

/**
 * Each element in `card` (itself included) that holds text of its own: its class, its colour and background, and
 * whether it sits in a Severity pill.
 */
const textColours = (card: Locator) =>
  card.evaluate((root) =>
    [root, ...root.querySelectorAll("*")]
      .filter((element) =>
        [...element.childNodes].some(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== "",
        ),
      )
      .map((element) => ({
        className: element.className,
        colour: getComputedStyle(element).color,
        inPill: element.closest(".sev-pill") !== null,
      })),
  );

/** A Start here card's title decoration: its line, colour and thickness, as computed. */
const titleDecoration = (card: Locator) =>
  card.locator(".card-title").evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      line: style.textDecorationLine,
      colour: style.textDecorationColor,
      thickness: style.textDecorationThickness,
    };
  });

const titleUnderline = async (card: Locator) => (await titleDecoration(card)).line;

const pillColours = (pill: Locator) =>
  pill.evaluate((element) => {
    const style = getComputedStyle(element);
    return { colour: style.color, background: style.backgroundColor };
  });

// Story 6 of spec #1448 (#1459): Start here's cards are dark panel cards, the chosen card outlined with a thin
// --focus-line and no ring; a bronze "Fix these first" eyebrow sits above Start here's heading, whose accessible name
// stays "Start here". Overview's journey was story 7's dark cards too, until #1540 made it a --surface strip: its look
// is overview.spec.ts's.
for (const scheme of ["light", "dark"] as const) {
  test(`at 1024px in ${scheme}, Start here's cards are dark panel cards with a thin outline when chosen`, async ({
    page,
  }) => {
    await openAt(page, 1024, scheme);
    const token = await tokenColours(page, [
      "--panel",
      "--panel-fg",
      "--panel-muted",
      "--panel-line",
      "--focus-line",
      "--gold",
    ]);
    const headFont = await tokenFont(page, "--font-head");
    const panelCard = {
      background: token["--panel"],
      borderWidth: "1px",
      border: token["--panel-line"],
      shadow: "none",
      radius: "6px",
    };
    const panelText = [token["--panel-fg"], token["--panel-muted"]];

    const cards = page.locator(".start-here .finding-card");
    const first = cards.first();
    expect(await cardSurface(first)).toEqual(panelCard);
    for (const part of [".card-title", ".card-rank"]) {
      expect(await first.locator(part).evaluate((e) => getComputedStyle(e).color)).toBe(
        token["--panel-fg"],
      );
    }

    // Every piece of text on the card is panel text, but the Severity pill, which keeps its own colours.
    const texts = await textColours(first);
    expect(texts.filter((t) => t.inPill)).not.toHaveLength(0);
    for (const text of texts.filter((t) => !t.inPill)) {
      expect(panelText, `${text.className} on a Start here card`).toContain(text.colour);
    }

    // The card's pill is the table's pill for the same Finding.
    const title = await first.locator(".card-title").textContent();
    const row = page
      .locator(".findings-table tbody tr")
      .filter({ has: page.locator(".finding-title").getByText(title!, { exact: true }) });
    expect(await pillColours(first.locator(".sev-pill"))).toEqual(
      await pillColours(row.locator(".sev-pill")),
    );

    // The rank is a big figure in the heading font.
    const rank = await first.locator(".card-rank").evaluate((element) => {
      const style = getComputedStyle(element);
      return { size: parseFloat(style.fontSize), family: style.fontFamily };
    });
    expect(rank.size).toBeGreaterThanOrEqual(32);
    expect(rank.family).toBe(headFont);

    // Hovered, a card stays on the panel and its border lightens; its title isn't underlined.
    const second = cards.nth(1);
    await second.hover();
    expect(await cardSurface(second)).toMatchObject({
      background: token["--panel"],
      border: token["--panel-muted"],
    });
    expect(await titleUnderline(second)).toBe("none");

    // Chosen (and still under the pointer), a thin --focus-line outline and no ring.
    await first.click();
    await expect(first).toHaveAttribute("aria-current", "true");
    expect(await cardSurface(first)).toMatchObject({
      background: token["--panel"],
      borderWidth: "1px",
      border: token["--focus-line"],
      shadow: "none",
    });

    // #1464: the chosen card is told by more than its border's colour: its title is underlined in --panel-fg, and
    // no other card's is, whether it was chosen by a click or by Enter.
    const chosenTitle = {
      line: "underline",
      colour: token["--panel-fg"],
      thickness: "2px",
    };
    expect(await titleDecoration(first)).toEqual(chosenTitle);
    expect(await titleUnderline(second)).toBe("none");
    await second.focus();
    await page.keyboard.press("Enter");
    await expect(second).toHaveAttribute("aria-current", "true");
    expect(await titleDecoration(second)).toEqual(chosenTitle);
    expect(await titleUnderline(first)).toBe("none");

    // The bronze eyebrow above the heading; the heading and the list are still named "Start here" alone.
    const eyebrow = page.locator(".start-here .eyebrow");
    await expect(eyebrow).toHaveText("Fix these first");
    expect(
      await eyebrow.evaluate((element) => {
        const style = getComputedStyle(element);
        return { colour: style.color, transform: style.textTransform };
      }),
    ).toEqual({ colour: token["--gold"], transform: "uppercase" });
    const heading = page.getByRole("heading", { name: "Start here", exact: true });
    await expect(heading).toBeVisible();
    await expect(page.getByRole("list", { name: "Start here", exact: true })).toBeVisible();
    const eyebrowBox = (await eyebrow.boundingBox())!;
    expect(eyebrowBox.y + eyebrowBox.height).toBeLessThanOrEqual((await heading.boundingBox())!.y);
  });
}

// Story 3 of spec #1448: from 900px the header is a left sidebar, the brand above the Pages list, its links one per
// line, each with an icon; under 900px it stays the top bar above the page, with no icons.
test("at 1024px the Pages list is a sidebar left of the page, the current page marked; at 390px the header is the top bar above it", async ({
  page,
}) => {
  await openAt(page, 1024, "light");
  const pages = page.getByRole("banner").getByRole("navigation", { name: "Pages" });
  const main = (await page.locator("main.page").boundingBox())!;
  const nav = (await pages.boundingBox())!;
  const brand = (await page.locator(".brand").boundingBox())!;
  expect(nav.x + nav.width).toBeLessThanOrEqual(main.x);
  expect(brand.y + brand.height).toBeLessThanOrEqual(nav.y);
  const links = await pages
    .getByRole("link")
    // eslint-disable-next-line warden/no-evaluate-all -- the Pages nav is named by aria-label, not aria-labelledby
    .evaluateAll((all) => all.map((a) => a.getBoundingClientRect()));
  expect(links).toHaveLength(6);
  expect(new Set(links.map((box) => Math.round(box.left))).size).toBe(1);
  expect(new Set(links.map((box) => Math.round(box.top))).size).toBe(6);
  await expect(pages.getByRole("link", { name: "Findings", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(pages.locator(".page-icon")).toHaveCount(6);
  for (const icon of await pages.locator(".page-icon").all()) await expect(icon).toBeVisible();

  await page.setViewportSize({ width: 390, height: 900 });
  const header = (await page.getByRole("banner").boundingBox())!;
  const phoneMain = (await page.locator("main.page").boundingBox())!;
  expect(header.y + header.height).toBeLessThanOrEqual(phoneMain.y);
  expect(header.width).toBe(await page.evaluate(() => document.documentElement.clientWidth));
  for (const icon of await pages.locator(".page-icon").all()) await expect(icon).toBeHidden();
});

// Story 10 of spec #1448 (#1485): from 1100px, while Ask Warden floats open, the page makes room for it: the page ends
// left of the panel and centres between the sidebar and the panel. Under 1100px it floats over the page as before
// (ask-warden.spec.ts, at 1024px).
const floatingPanel = (page: Page) => page.getByRole("complementary", { name: "Ask Warden" });

/** Opens the closed panel from its button, floating, and waits for its slide-in to end, so its box is where it rests. */
async function openFloating(page: Page) {
  await page.locator(".ask-warden-button").click();
  await expect(floatingPanel(page)).toHaveAttribute("data-shown", "floating");
  await floatingPanel(page).evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished)),
  );
  return (await floatingPanel(page).boundingBox())!;
}

test("at 1280px, the floating panel makes room for itself: the page ends left of it, and comes back when it closes", async ({
  page,
}) => {
  await openAt(page, 1280, "light");
  const before = (await page.locator("main.page").boundingBox())!;

  const panelBox = await openFloating(page);
  const main = (await page.locator("main.page").boundingBox())!;
  expect(main.x + main.width).toBeLessThanOrEqual(panelBox.x);
  // Still floating: fixed, 16px in from the window's top and right.
  expect(await floatingPanel(page).evaluate((el) => getComputedStyle(el).position)).toBe("fixed");
  expect(panelBox.y).toBe(16);
  const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
  expect(clientWidth - (panelBox.x + panelBox.width)).toBe(16);
  expect(panelBox.width).toBe(400);

  await floatingPanel(page).getByRole("button", { name: "Close Ask Warden" }).click();
  await expect(floatingPanel(page)).toHaveCount(0);
  expect(await page.locator("main.page").boundingBox()).toEqual(before);
});

test("at 1280px with the panel stored 680px wide, the floating panel still makes room for itself, and nothing scrolls sideways", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: "closed", width: 680 })),
  );
  await openAt(page, 1280, "light");
  const panelBox = await openFloating(page);
  // Capped so the page column keeps 390px: 1280px less the 248px sidebar, the two 16px insets and 390px (#1503).
  expect(panelBox.width).toBe(610);
  const main = (await page.locator("main.page").boundingBox())!;
  expect(main.x + main.width).toBeLessThanOrEqual(panelBox.x);
  await expectNoSidewaysScroll(page);
});

test("at 2200px with the panel floating, the page stays within 1480px, centred between the sidebar and the panel", async ({
  page,
}) => {
  // A stored "closed" wins over the pinned start a window this wide gets, so the button opens it floating.
  await page.addInitScript(() =>
    localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: "closed", width: 400 })),
  );
  await openAt(page, 2200, "light");
  const panelBox = await openFloating(page);
  const main = (await page.locator("main.page").boundingBox())!;
  const sidebar = (await page.getByRole("banner").boundingBox())!;
  expect(main.width).toBe(1480);
  const left = main.x - (sidebar.x + sidebar.width);
  const right = panelBox.x - 16 - (main.x + main.width);
  expect(left).toBeGreaterThanOrEqual(0);
  expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
  await expectNoSidewaysScroll(page);
});

// The pages' layouts follow the column's width (`@container app-column`) the moment a floating panel comes or goes at
// 1280px, in every browser, not only on the next resize (#1491: Firefox didn't re-run them when the room was the
// column's own padding). Findings' Start here proves it for every container query: under 640px its cards sit one per
// row, from 640px in a grid. Each way ends as a fresh load in that state lays the page out.
type Stored = { mode: "closed" | "floating" | "pinned"; width: number };
const STORED_CLOSED: Stored = { mode: "closed", width: 400 };
const STORED_FLOATING: Stored = { mode: "floating", width: 400 };

/** Start here's cards' distinct lefts, rounded to whole pixels, left to right. */
const startHereLefts = (page: Page) =>
  page
    .locator(".top-five > li")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll((cards) =>
      [...new Set(cards.map((card) => Math.round(card.getBoundingClientRect().left)))].sort(
        (a, b) => a - b,
      ),
    );

/** Start here's card lefts and `main.page`'s height, as they are now. */
const findingsLayout = async (page: Page) => ({
  lefts: await startHereLefts(page),
  height: (await page.locator("main.page").boundingBox())!.height,
});

/** Waits for the open panel's slide to end, so nothing on the page is still moving. */
const panelSettled = (page: Page) =>
  floatingPanel(page).evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished)),
  );

/**
 * Opens /findings at 1280px freshly, with `stored` as the panel's stored choice, and waits for the page's content
 * (What Warden checked's four totals too) and any open panel to settle. Call it once the page is on Warden's origin.
 */
async function freshFindings(page: Page, stored: Stored) {
  await page.evaluate(
    (value) => localStorage.setItem("warden.askWardenPanel", value),
    JSON.stringify(stored),
  );
  await openAt(page, 1280, "light");
  await expect(page.locator(".checked-totals > div")).toHaveCount(4);
  if (stored.mode === "closed") {
    await expect(floatingPanel(page)).toHaveCount(0);
  } else {
    await expect(floatingPanel(page)).toHaveAttribute("data-shown", stored.mode);
    await panelSettled(page);
  }
}

test("at 1280px, opening the floating panel from its button puts the page in the column's under-640px layout, and closing it with ✕ puts it back", async ({
  page,
}) => {
  await openAt(page, 1280, "light");
  await freshFindings(page, STORED_FLOATING);
  const freshFloating = await findingsLayout(page);
  expect(freshFloating.lefts).toHaveLength(1);

  await freshFindings(page, STORED_CLOSED);
  const before = await findingsLayout(page);
  expect(before.lefts.length).toBeGreaterThan(1);

  await openFloating(page);
  expect(await findingsLayout(page)).toEqual(freshFloating);

  await floatingPanel(page).getByRole("button", { name: "Close Ask Warden" }).click();
  await expect(floatingPanel(page)).toHaveCount(0);
  expect(await findingsLayout(page)).toEqual(before);
});

/**
 * The other ways the floating panel comes and goes at 1280px: each starts from a fresh load stored as `from`, and ends
 * as a fresh load stored as `ends` lays Start here out. Unpin's width is one where pinned leaves the column 640px or
 * wider and floating leaves it under 640px, so the way crosses the breakpoint as the others do.
 */
const PANEL_WAYS: {
  way: string;
  from: Stored;
  ends: Stored;
  act: (page: Page) => Promise<void>;
}[] = [
  {
    way: "closing it with Esc",
    from: STORED_FLOATING,
    ends: STORED_CLOSED,
    act: async (page) => {
      await page.keyboard.press("Escape");
      await expect(floatingPanel(page)).toHaveCount(0);
    },
  },
  {
    way: "opening it by selecting a Finding's row",
    from: STORED_CLOSED,
    ends: STORED_FLOATING,
    act: async (page) => {
      await page.locator(".findings-table .finding-link").first().click();
      await expect(floatingPanel(page)).toHaveAttribute("data-shown", "floating");
      await panelSettled(page);
    },
  },
  {
    way: "Unpin",
    from: { mode: "pinned", width: 368 },
    ends: { mode: "floating", width: 368 },
    act: async (page) => {
      await floatingPanel(page).getByRole("button", { name: "Unpin", exact: true }).click();
      await expect(floatingPanel(page)).toHaveAttribute("data-shown", "floating");
      await panelSettled(page);
    },
  },
];

for (const { way, from, ends, act } of PANEL_WAYS) {
  test(`at 1280px, ${way} keeps Start here in step with the column`, async ({ page }) => {
    await openAt(page, 1280, "light");
    await freshFindings(page, ends);
    const expected = await startHereLefts(page);

    await freshFindings(page, from);
    // The way crosses the column's 640px breakpoint: Start here lays out otherwise before it.
    expect(await startHereLefts(page)).not.toEqual(expected);
    await act(page);
    expect(await startHereLefts(page)).toEqual(expected);
  });
}

test("at 1280px with the panel stored 680px wide, opened floating, What Warden checked's totals and every label stay inside the page", async ({
  page,
}) => {
  await openAt(page, 1280, "light");
  await freshFindings(page, { mode: "closed", width: 680 });
  await openFloating(page);
  const pageRight = await page
    .locator("main.page")
    .evaluate((main) => main.getBoundingClientRect().right);
  const pastTheEdge = await page
    .locator("main.page *")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll(
      (all, right) =>
        all
          .filter((el) => el.getBoundingClientRect().right > right + 0.5)
          .map((el) => el.outerHTML.slice(0, 80)),
      pageRight,
    );
  expect(pastTheEdge).toEqual([]);
  await expect(page.locator(".checked-totals > div")).toHaveCount(4);
  await expectNoSidewaysScroll(page);
});

// Setup and its GitHub pages, the read app's and the write app's (#224, story 5), as an Admin sees them: both apps'
// settings, the Team's write grant, the Team's repos with their last Scans (one ref long enough to wrap) and a refused
// Scan now are faked in the browser, and each callback page, opened with no sign-in kept, shows its refusal.
const SETUP_PAGES: { path: string; ready: (page: Page) => Locator }[] = [
  { path: "/setup", ready: (page) => page.getByRole("link", { name: "Install the write app" }) },
  {
    path: "/setup/github?installation_id=42&setup_action=install",
    ready: (page) => page.getByRole("button", { name: "Sign in with GitHub" }),
  },
  {
    path: "/setup/github/callback?code=the-code&state=the-state",
    ready: (page) => page.getByRole("link", { name: "Back to Setup" }),
  },
  {
    path: "/setup/github/write?installation_id=42&setup_action=install",
    ready: (page) => page.getByRole("button", { name: "Sign in with GitHub" }),
  },
  {
    path: "/setup/github/write/callback?code=the-code&state=the-state",
    ready: (page) => page.getByRole("link", { name: "Back to Setup" }),
  },
];

for (const { path, ready } of SETUP_PAGES) {
  // Every width: each run checks focus rings, and every focus test stays (#1412).
  for (const width of WIDTHS) {
    test(
      `${path} at ${width}px: nothing scrolls sideways, and its links and buttons are 44px targets with a focus ring`,
      SIGNS_IN_ITSELF,
      async ({ page, signIn }) => {
        await signIn(ADA);
        await page.route("**/api/github/app", (route) =>
          route.fulfill({ json: { slug: "warden-reader", client_id: "Iv23li-e2e-client" } }),
        );
        await page.route("**/api/github/write-app", (route) =>
          route.fulfill({ json: { slug: "warden-writer", client_id: "Iv23li-e2e-writer" } }),
        );
        await page.route("**/api/github/write-grant", (route) =>
          route.fulfill({
            json: {
              installations: [
                {
                  installation_id: 77,
                  granted_by: "user_ada",
                  granted_at: "2026-11-26T09:14:00.000Z",
                },
              ],
            },
          }),
        );
        // Until Scan now is clicked, the long ref's last Scan failed and the other was never scanned; after it, the
        // long ref's is running.
        let started = false;
        await page.route("**/api/repos", (route) =>
          route.fulfill({
            json: {
              repos: [
                listedRepo(LONG_REPO, started ? "running" : "failed"),
                listedRepo("acme/web", null),
              ],
            },
          }),
        );
        await page.route("**/api/scans", (route) => {
          started = true;
          return route.fulfill({ status: 502, json: { error: "The Scan couldn't be started" } });
        });
        // Setup with a linked read-only installation (#969), so its next step's Findings link and the renamed install
        // link are measured too. Only Setup's: the callback pages' sign-in posts to the same path, and shows its refusal.
        if (path === "/setup") {
          await page.route("**/api/github/installations", (route) =>
            route.fulfill({
              json: {
                installations: [{ installation_id: 42, linked_at: "2026-11-27T09:14:00.000Z" }],
              },
            }),
          );
        }
        await page.setViewportSize({ width, height: 900 });
        await page.goto(path);
        await expect(ready(page)).toBeVisible();
        if (path === "/setup") {
          await expect(page.locator(".repo-list li")).toHaveCount(2);
          await expect(page.getByText(/^Failed, /)).toBeVisible();
          await expect(page.getByText("Never scanned")).toBeVisible();
          await expect(
            page.getByRole("link", { name: "Install the GitHub app on another account" }),
          ).toBeVisible();
          await expect(page.getByText(/^Write access granted: installation 77, /)).toBeVisible();
          // Both apps answer here, so their how-tos start closed: open them, so their URLs are measured too.
          await page.getByText("How to set up the read-only app").click();
          await page.getByText("How to set up the write app").click();
          await expect(
            page.getByRole("heading", { name: "Register the app on GitHub" }),
          ).toHaveCount(2);
        }

        await expectNoSidewaysScroll(page);
        const targets = await page.locator("main.page").locator("a, button, summary").all();
        expect(targets.length).toBeGreaterThan(0);
        await expectTargets(targets);
        await expectRings(page, targets);

        if (path === "/setup") {
          // The refusal line, and the Scan progress panel under the button (spec #1275, story 8) with the long ref
          // being read, at this width too. Their words and the button's state are Setup.test.tsx's.
          const scanNow = page.getByRole("button", { name: "Scan now" });
          await scanNow.click();
          await expect(page.getByRole("alert")).toBeVisible();
          await expect(page.getByRole("status")).toHaveText(`Checking ${LONG_REF} · 1 of 1 Repo`);
          await expect(page.getByRole("progressbar", { name: "Scan progress" })).toBeVisible();
          await expect(page.getByText("A Scan is under way.")).toHaveCount(0);
          await expectNoSidewaysScroll(page);
          await expectTargets([scanNow]);
          await expectRings(page, [scanNow]);
        }
      },
    );
  }
}

/** Setup's repo with a ref long enough to wrap, and its ref. */
const LONG_REPO = `acme/${"long-repo-name".repeat(6)}`;
const LONG_REF = `https://github.com/${LONG_REPO}`;

/**
 * One of `GET /api/repos`'s repos, with its last Scan in `state` (null: never scanned). A running Scan is reading it, so
 * the Scan progress panel names it (spec #1275, story 8).
 */
function listedRepo(name: string, state: "running" | "failed" | null) {
  const ref = `https://github.com/${name}`;
  return {
    asset: { kind: "repo", ref },
    installation_id: 42,
    listed_at: "2026-11-25T09:00:00.000Z",
    last_scan:
      state === null
        ? null
        : {
            id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
            module: "guard",
            state,
            assets: [{ kind: "repo", ref }],
            rules: ["guard/secret-in-repo"],
            queued_at: "2026-11-25T09:00:00.000Z",
            started_at: "2026-11-25T09:00:20.000Z",
            ended_at: state === "failed" ? "2026-11-25T09:14:00.000Z" : null,
            progress: {
              current: state === "running" ? { kind: "repo", ref } : null,
              done: [],
            },
          },
  };
}
