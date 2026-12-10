// The landing page (#1284): a signed-out visitor at `/` sees what Warden is and its totals so far, and chooses Sign in
// or Sign up; the nav's Guard, Patch and Vouch, and See how it works, jump to the modules' sections below (#1304).
// Every other signed-out address keeps going straight to sign-in (the signed-out overview), and comes back to itself
// after. No one is signed in at the start: each test is tagged as signing in itself. The Clerk stand-in
// records each `sso` call on `window.__WARDEN_E2E_SSO_CALLS__`; signing in is the stand-in's session set before the
// next load, at the address the sign-in would come back to.
import type { Page } from "@playwright/test";
import { LEAN_DEGREES } from "../dashboard/src/card-lean.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expectSmallLabel, labelColours } from "./label-look.ts";
import { expect, GRACE, SIGNS_IN_ITSELF, test } from "./session.ts";

const HEADLINE = "Secure agents. Secure business.";
const headline = (page: Page) => page.getByRole("heading", { level: 1, name: HEADLINE });
const TOTALS = [
  ["Teams", "8"],
  ["Repos scanned", "48"],
  ["Scans run", "26"],
  ["Findings raised", "74"],
];

/** The module sections under the totals (#1304): each one's id and heading. */
const MODULES = [
  { id: "guard", heading: "Guard: how your software is made" },
  { id: "patch", heading: "Patch: what you ship" },
  { id: "vouch", heading: "Vouch: proof for the audit" },
];

/**
 * Where the section and its heading sit after a jump to its anchor: the section's top against the window's, whether
 * the page is scrolled as far as it goes (the last section can't always reach the top), and the heading's top against
 * the bar's bottom (the bar's bottom is above the window once it has scrolled away).
 */
const landing = (page: Page, id: string) =>
  page.evaluate((id) => {
    const section = document.getElementById(id)!.getBoundingClientRect();
    const heading = document.getElementById(id)!.querySelector("h2")!.getBoundingClientRect();
    const bar = document.querySelector(".landing-bar")!.getBoundingClientRect();
    const root = document.documentElement;
    return {
      sectionTop: Math.round(section.top),
      headingTop: heading.top,
      barBottom: bar.bottom,
      atBottom: Math.ceil(window.scrollY + window.innerHeight) >= root.scrollHeight - 1,
      headingClearsBar: Math.round(heading.top) >= Math.max(0, Math.round(bar.bottom)),
      headingInWindow: Math.round(heading.top) >= 0 && heading.bottom <= window.innerHeight,
    };
  }, id);

/**
 * A mark on the page's document, and whether it's still there: still there after a navigation means the page never
 * loaded again (an anchor jump); gone means it did.
 */
const markDocument = (page: Page) =>
  page.evaluate(() => ((window as unknown as { __sameLoad?: true }).__sameLoad = true));
const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sameLoad?: true }).__sameLoad === true);

/** The params of each `sso` call the page made, in order. */
const ssoCalls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __WARDEN_E2E_SSO_CALLS__?: { redirectUrl: string }[] })
        .__WARDEN_E2E_SSO_CALLS__ ?? [],
  );

for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, / shows the headline, both buttons and the four totals, and nothing scrolls sideways at each width`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/");
        await expect(headline(page)).toBeVisible();

        const signIn = page.getByRole("link", { name: "Sign in", exact: true });
        const signUp = page.getByRole("link", { name: "Sign up", exact: true });
        const scan = page.getByRole("link", { name: "Scan your repos" });
        const how = page.getByRole("link", { name: "See how it works" });
        for (const link of [signIn, signUp, scan, how]) await expect(link).toBeVisible();

        const totals = page.getByRole("region", { name: "Warden so far" });
        await expect(totals.getByRole("term")).toHaveText(TOTALS.map(([name]) => name!));
        await expect(totals.getByRole("definition")).toHaveText(TOTALS.map(([, value]) => value!));
        await expect(totals.getByText("Live totals, December 2026 · in beta")).toBeVisible();

        const modules = page
          .getByRole("navigation", { name: "Warden", exact: true })
          .getByRole("link");
        await expect(modules).toHaveText(["Guard", "Patch", "Vouch"]);
        for (const link of await modules.all()) await expect(link).toBeVisible();
        for (const { heading } of MODULES) {
          await expect(page.getByRole("region", { name: heading })).toBeAttached();
        }

        await expectNoSidewaysScroll(page);
        const targets = [signIn, signUp, scan, how, ...(await modules.all())];
        await expectTargets(targets);
        await expectRings(page, targets);
      }
    },
  );
}

// Spec #1448, story 11 (#1489): the landing page as the app's own front page. Its labels wear the app's Small label,
// monospace stays on code alone (the example card's Rule ids), and the totals sit in the ruled cells What Warden checked
// shares (`ruled-cells`). Token values are resolved in the page, so the test follows the scheme.
for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, / wears the app's Small label and serif, monospace only on its Rule ids, and its totals in ruled cells`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();

      const { muted } = await labelColours(page);
      const modules = page
        .getByRole("navigation", { name: "Warden", exact: true })
        .getByRole("link");
      await expect(modules).toHaveText(["Guard", "Patch", "Vouch"]);
      for (const link of await modules.all()) await expectSmallLabel(link, muted, "500");
      const totals = page.getByRole("region", { name: "Warden so far" });
      await expect(totals.getByRole("term")).toHaveText(TOTALS.map(([name]) => name!));
      for (const term of await totals.getByRole("term").all()) {
        await expectSmallLabel(term, muted, "500");
      }

      // Every element under the landing page whose computed family is the mono stack: the three Rule ids alone.
      const fonts = await page.locator(".landing").evaluate((landing) => {
        const probe = document.createElement("span");
        probe.style.fontFamily = "var(--font-mono)";
        document.body.append(probe);
        const mono = getComputedStyle(probe).fontFamily;
        probe.remove();
        const family = (selector: string) =>
          getComputedStyle(landing.querySelector(selector)!).fontFamily;
        return {
          mono: [...landing.querySelectorAll("*")]
            .filter((element) => getComputedStyle(element).fontFamily.startsWith(mono))
            .map((element) => `${element.localName}: ${element.textContent}`),
          pill: family(".landing-pill"),
          pillNew: family(".landing-pill b"),
          line: family(".landing-totals-line"),
        };
      });
      expect(fonts.mono).toEqual([
        "code: guard/secret-in-agent-settings",
        "code: guard/permission-skip",
        "code: patch/known-vulnerability",
      ]);
      for (const family of [fonts.pill, fonts.pillNew, fonts.line]) {
        expect(family).toMatch(/^"?Source Serif 4"?,/);
      }

      // Two a row at 390px, four in one row from 640px: a 1px --line rule between neighbouring cells, none at the
      // strip's outer left or right edge, the strip's own rules above and below it.
      for (const { width, rows } of [
        { width: 390, rows: [2, 2] },
        { width: 1024, rows: [4] },
        { width: 1600, rows: [4] },
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const strip = await ruledCells(page);
        const at = `at ${width}px in ${colorScheme}`;
        expect(strip.outer, at).toEqual({
          top: `1px ${strip.line}`,
          bottom: `1px ${strip.line}`,
          left: "0px",
          right: "0px",
        });
        const tops = [...new Set(strip.cells.map((cell) => cell.top))];
        expect(
          tops.map((top) => strip.cells.filter((cell) => cell.top === top).length),
          at,
        ).toEqual(rows);
        strip.cells.forEach((cell, index) => {
          const firstInRow = rows[0] === 2 ? index % 2 === 0 : index === 0;
          const firstRow = index < rows[0]!;
          expect(cell.left, `cell ${index + 1}'s left rule ${at}`).toBe(
            firstInRow ? "none" : `1px ${strip.line}`,
          );
          expect(cell.topRule, `cell ${index + 1}'s top rule ${at}`).toBe(
            firstRow ? "none" : `1px ${strip.line}`,
          );
          expect(cell.right, `cell ${index + 1}'s right rule ${at}`).toBe("none");
        });
      }
    },
  );
}

/**
 * The landing totals' ruled cells as the page shows them: the `--line` colour; the strip's own outer borders; and each
 * cell's top (rounded) and the rules it shows on its left, top and right, each `none` when its width is 0 or when it sits
 * outside the strip's padding box while the strip clips what overflows.
 */
const ruledCells = (page: Page) =>
  page
    .getByRole("region", { name: "Warden so far" })
    .locator("dl")
    .evaluate((dl) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--line)";
      document.body.append(probe);
      const line = getComputedStyle(probe).color;
      probe.remove();

      const strip = getComputedStyle(dl);
      const box = dl.getBoundingClientRect();
      const clips = strip.overflowX !== "visible";
      const inner = {
        left: box.left + parseFloat(strip.borderLeftWidth),
        right: box.right - parseFloat(strip.borderRightWidth),
        top: box.top + parseFloat(strip.borderTopWidth),
      };
      const rule = (width: string, colour: string, inside: boolean) =>
        parseFloat(width) > 0 && (!clips || inside) ? `${width} ${colour}` : "none";
      const outer = (width: string, colour: string) =>
        parseFloat(width) > 0 ? `${width} ${colour}` : "0px";
      return {
        line,
        outer: {
          top: outer(strip.borderTopWidth, strip.borderTopColor),
          bottom: outer(strip.borderBottomWidth, strip.borderBottomColor),
          left: outer(strip.borderLeftWidth, strip.borderLeftColor),
          right: outer(strip.borderRightWidth, strip.borderRightColor),
        },
        cells: [...dl.children].map((cell) => {
          const style = getComputedStyle(cell);
          const rect = cell.getBoundingClientRect();
          return {
            top: Math.round(rect.top),
            left: rule(style.borderLeftWidth, style.borderLeftColor, rect.left >= inner.left - 0.5),
            topRule: rule(style.borderTopWidth, style.borderTopColor, rect.top >= inner.top - 0.5),
            right: rule(
              style.borderRightWidth,
              style.borderRightColor,
              rect.right <= inner.right + 0.5,
            ),
          };
        }),
      };
    });

test(
  "Guard, Patch and Vouch in the nav, and See how it works, scroll to their section on the page, its heading clear of the bar",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // Reduced motion, so each jump is instant and where it lands can be read at once; the smooth scroll is the next test's.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const clicks = [
      { name: "Guard", id: "guard" },
      { name: "Patch", id: "patch" },
      { name: "Vouch", id: "vouch" },
      { name: "See how it works", id: "guard" },
    ];
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      for (const { name, id } of clicks) {
        await page.goto("/");
        await expect(headline(page)).toBeVisible();
        await markDocument(page);
        await page.getByRole("link", { name, exact: true }).click();

        await expect(page).toHaveURL(new RegExp(`/#${id}$`));
        const { heading } = MODULES.find((module) => module.id === id)!;
        await expect(page.getByRole("heading", { level: 2, name: heading })).toBeInViewport();
        const where = await landing(page, id);
        const what = `${name} at ${width}px: ${JSON.stringify(where)}`;
        expect(where.sectionTop === 0 || where.atBottom, what).toBe(true);
        expect(where.headingClearsBar, what).toBe(true);
        expect(where.headingInWindow, what).toBe(true);

        expect(await sameDocument(page), `${name} at ${width}px loaded the page`).toBe(true);
        await expect(headline(page)).toHaveCount(1);
      }
    }
  },
);

test(
  "Tab from the top reaches the bar's links in their order on screen: under 640px Sign in and Sign up before the module links under them",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // #1291: under 640px the module links sit on their own line under Sign in and Sign up, so Tab reaches those first.
    const onScreen = [
      { width: 390, order: ["Sign in", "Sign up", "Guard", "Patch", "Vouch"] },
      { width: 1024, order: ["Guard", "Patch", "Vouch", "Sign in", "Sign up"] },
      { width: 1600, order: ["Guard", "Patch", "Vouch", "Sign in", "Sign up"] },
    ];
    for (const { width, order } of onScreen) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const reached: string[] = [];
      while (reached.length < order.length) {
        await page.keyboard.press("Tab");
        reached.push(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""));
      }
      expect(reached, `at ${width}px`).toEqual(order);
    }
  },
);

test(
  "under 640px the module links stay 44px targets when the bar sits at a fractional y, where Firefox rounds a 44px box under 44",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // #1309, as #1305 on the buttons: Firefox measures a 44px box at a third of a pixel down as 43.999996px. The bar sits
    // at a whole pixel today, so the test moves the page down by each fraction first.
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    const modules = page.getByRole("navigation", { name: "Warden", exact: true }).getByRole("link");
    for (const offset of ["0.01px", "0.3333px", "0.5px", "0.6667px"]) {
      await page.evaluate((offset) => {
        document.body.style.paddingTop = offset;
      }, offset);
      await expectTargets(await modules.all());
    }
  },
);

test(
  "opened at a section's address (a shared link, a reload after a jump), the landing page lands on that section",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 900 });
    const landsOn = async (id: string, how: string) => {
      const { heading } = MODULES.find((module) => module.id === id)!;
      await expect(page.getByRole("heading", { level: 2, name: heading })).toBeInViewport();
      const where = await landing(page, id);
      expect(where.sectionTop === 0 || where.atBottom, `${how}: ${JSON.stringify(where)}`).toBe(
        true,
      );
      // A real load each time: a `goto` to an address that differs from the last only by its anchor is a jump instead.
      expect(await sameDocument(page), `${how} loaded the page`).toBe(false);
    };

    // A shared link: each section's address opened in a fresh load, from a blank page.
    for (const { id } of MODULES) {
      await page.goto("about:blank");
      await markDocument(page);
      await page.goto(`/#${id}`);
      await landsOn(id, `a shared link to #${id}`);
    }

    // A reload after a jump: Patch in the nav, then the page reloaded at /#patch.
    await page.goto("/");
    await page.getByRole("link", { name: "Patch", exact: true }).click();
    await expect(page).toHaveURL(/\/#patch$/);
    await markDocument(page);
    await page.reload();
    await landsOn("patch", "a reload at #patch");
  },
);

test(
  "the page scrolls smoothly, and at once under prefers-reduced-motion",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    const scrollBehavior = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    expect(await scrollBehavior()).toBe("smooth");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await scrollBehavior()).toBe("auto");
  },
);

// #1510: from 1100px, with a mouse, the example Findings card leans a few degrees toward the pointer over the hero and
// eases back to its resting tilt on leave. With reduced motion, under 1100px and with no hover, it stays still.
const exampleCard = (page: Page) => page.getByRole("region", { name: "Example Findings" });
const hero = (page: Page) => page.locator(".landing-hero");

/**
 * The card's computed transform; the resting tilt from 1100px (the card's `--tilt-perspective`, `--tilt-y` and
 * `--tilt-x`, styles.css) as this browser computes it, read off a probe; and the lean the page has set on the card
 * (`--lean-x`, `--lean-y`, in degrees; empty at rest).
 */
const cardTilt = (page: Page) =>
  exampleCard(page).evaluate((card: HTMLElement) => {
    const style = getComputedStyle(card);
    const tilt = (name: string) => style.getPropertyValue(name).trim();
    const probe = document.createElement("div");
    probe.style.transform = `perspective(${tilt("--tilt-perspective")}) rotateY(${tilt("--tilt-y")}) rotateX(${tilt("--tilt-x")})`;
    document.body.append(probe);
    const tilted = getComputedStyle(probe).transform;
    probe.remove();
    return {
      transform: style.transform,
      tilted,
      leanX: card.style.getPropertyValue("--lean-x"),
      leanY: card.style.getPropertyValue("--lean-y"),
    };
  });

/** Two animation frames: long enough for a pointer move's lean to be set and its transition to start. */
const twoFrames = (page: Page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

/** Moves the mouse from the window's top left corner, outside the hero, to the card's top right, in steps. */
async function mouseOverCard(page: Page) {
  await page.mouse.move(2, 2);
  const box = (await exampleCard(page).boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.1, { steps: 8 });
}

test(
  "from 1100px with a mouse, the example Findings card leans toward the pointer over the hero, a few degrees at most, and eases back on leave",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    // At 1100px itself, where the card sits nearest the window's right edge.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    const resting = await cardTilt(page);
    // A tilt at all: the probe read the card's tilt properties, so the comparisons below aren't "none" against "none".
    expect(resting.tilted).not.toBe("none");
    expect(resting.transform).toBe(resting.tilted);

    // Over the card's top right: its face turns right and up, toward the pointer.
    await mouseOverCard(page);
    await expect.poll(async () => (await cardTilt(page)).transform).not.toBe(resting.tilted);
    const toward = await cardTilt(page);
    expect(parseFloat(toward.leanY), JSON.stringify(toward)).toBeGreaterThan(0);
    expect(parseFloat(toward.leanX), JSON.stringify(toward)).toBeGreaterThan(0);
    await expectNoSidewaysScroll(page);

    // At the hero's far bottom left it turns left and down, and stops at a few degrees.
    const area = (await hero(page).boundingBox())!;
    await page.mouse.move(area.x + 2, area.y + area.height - 2, { steps: 8 });
    await expect.poll(async () => parseFloat((await cardTilt(page)).leanY)).toBeLessThan(0);
    const far = await cardTilt(page);
    expect(parseFloat(far.leanX), JSON.stringify(far)).toBeLessThan(0);
    for (const lean of [far.leanX, far.leanY]) {
      expect(Math.abs(parseFloat(lean)), JSON.stringify(far)).toBeLessThanOrEqual(LEAN_DEGREES);
    }
    await expectNoSidewaysScroll(page);

    // Out of the hero, into the bar: back to the resting tilt.
    await page.mouse.move(2, 2, { steps: 8 });
    await expect.poll(async () => (await cardTilt(page)).transform).toBe(resting.tilted);
    expect(await cardTilt(page)).toMatchObject({ leanX: "", leanY: "" });
  },
);

test(
  "with reduced motion, the example Findings card keeps its resting tilt under the mouse",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    await mouseOverCard(page);
    await twoFrames(page);
    const still = await cardTilt(page);
    expect(still.transform, JSON.stringify(still)).toBe(still.tilted);

    // The same move leans it once motion is allowed again: the move reached the hero.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mouseOverCard(page);
    await expect.poll(async () => (await cardTilt(page)).transform).not.toBe(still.tilted);
  },
);

test(
  "at 1024px and under, the example Findings card stays flat under the mouse",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const width of [390, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      await mouseOverCard(page);
      await twoFrames(page);
      const still = await cardTilt(page);
      expect(still.transform, `at ${width}px: ${JSON.stringify(still)}`).toBe("none");
      expect(still, `at ${width}px`).toMatchObject({ leanX: "", leanY: "" });
    }

    // Widened past 1100px, the same move leans it: the move reached the hero.
    await page.setViewportSize({ width: 1600, height: 900 });
    await mouseOverCard(page);
    await expect.poll(async () => (await cardTilt(page)).leanY).not.toBe("");
  },
);

test.describe("on a screen with no hover (a touch screen)", () => {
  // Chromium and Firefox both match neither `(hover: hover)` nor `(pointer: fine)` in a touch context.
  test.use({ hasTouch: true });

  test(
    "the example Findings card keeps its resting tilt under a pointer",
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(false);
      await mouseOverCard(page);
      await twoFrames(page);
      const still = await cardTilt(page);
      expect(still.transform, JSON.stringify(still)).toBe(still.tilted);
      expect(still).toMatchObject({ leanX: "", leanY: "" });
    },
  );
});

test(
  "Sign up and Scan your repos open Clerk's sign-in-or-up",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const name of ["Sign up", "Scan your repos"]) {
      await page.goto("/");
      await page.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(/\/\?sign-in=email$/);
      await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
      await expect(headline(page)).toHaveCount(0);
    }
  },
);

test(
  "signed out, /me goes straight to sign-in, not the landing page, and signing in comes back to /me",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await page.goto("/me");
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);

    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect.poll(() => ssoCalls(page)).toMatchObject([{ redirectUrl: "/me" }]);
    await page.getByRole("link", { name: "Sign in with email" }).click();
    await expect(page.getByText("Back to /me after sign-in", { exact: true })).toBeVisible();

    await signIn(GRACE);
    await page.goto("/me");
    await expect(page).toHaveURL(/\/me$/);
    await expect(page.getByRole("heading", { level: 1, name: "Me" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);

test(
  "Sign in opens the sign-in page, and signing in lands on the person's usual first page, not the landing page",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/\?sign-in=choose$/);
    await expect(headline(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect.poll(() => ssoCalls(page)).toMatchObject([{ redirectUrl: "/" }]);

    // Signed in, the sign-in comes back to `/`: a Member's first page is Findings.
    await signIn(GRACE);
    await page.goto("/");
    await expect(page).toHaveURL(/\/findings$/);
    await expect(page.getByRole("banner").getByRole("link", { name: "Findings" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);

test(
  "an invitation's link at /?__clerk_status=sign_up shows the sign-in-or-up page, not the landing page",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.goto("/?__clerk_status=sign_up");
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);
