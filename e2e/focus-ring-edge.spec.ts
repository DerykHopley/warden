// docs/design.md, Accessibility floor: a control the keyboard reaches shows its whole focus ring. When Tab or Shift+Tab
// moves focus to a control at the window's edge, the page scrolls so the ring (3px wide, 2px out) is in the window too,
// not only the control, and under 640px stays above the closed Ask Warden strip across the window's bottom (#1257). A
// browser scrolls a focused control's box into view, so its ring was left 1 to 5px past the edge, or under the strip.
// As Ada on Me, whose laptop link form no test submits: its Link button, between the user name field and "How do I
// find it?". Chromium and WebKit only: Firefox scrolls a focused control only once about half of it has left the
// window, and then to the window's middle, so a control in view keeps its ring past the edge whatever the page's
// scroll padding.
import type { Locator, Page } from "@playwright/test";
import { ACME, ADA, expect, test } from "./session.ts";

/** Each width, at the window heights the issue's examples used. */
const WINDOWS = [
  { width: 390, height: 700 },
  { width: 1024, height: 600 },
  { width: 1600, height: 900 },
] as const;

/** How far past the window's edge the test puts the button's ring, its box still inside, before focus reaches it. */
const PAST = 3;

/** How far `control`'s ring reaches past its box (outline offset and width), while it has keyboard focus. */
const ringGrow = (control: Locator) =>
  control.evaluate((el) => {
    const style = getComputedStyle(el);
    return parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
  });

/** Where `control`'s ring is drawn in the window, focused or not: its box grown by `grow`. */
const ringOf = (control: Locator, grow: number) =>
  control.evaluate((el, grow) => {
    const r = el.getBoundingClientRect();
    return { top: r.top - grow, bottom: r.bottom + grow };
  }, grow);

/** The window's bottom edge the page scrolls to: the closed Ask Warden strip's top under 640px, else the window's. */
const bottomEdge = (page: Page) =>
  page
    .getByRole("button", { name: /^Ask Warden/ })
    .evaluate((button) =>
      window.innerWidth < 640
        ? button.parentElement!.getBoundingClientRect().top
        : document.documentElement.clientHeight,
    );

/** Scrolls the page by `by` px, and blurs whatever has focus, so the next focus comes from the keyboard. */
const scrollBy = (page: Page, by: number) =>
  page.evaluate((y) => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollBy(0, y);
  }, by);

/** Focuses `control` without scrolling, so the page stays where the test put it. */
const focusInPlace = (control: Locator) =>
  control.evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));

for (const { width, height } of WINDOWS) {
  test(`at ${width}x${height}, Tab and Shift+Tab to Me's Link button at the window's edge bring its whole ring into view (#1257)`, async ({
    page,
    signIn,
    browserName,
  }) => {
    test.skip(browserName === "firefox", "Firefox doesn't scroll a focused control still in view");
    await signIn(ADA, ACME);
    await page.setViewportSize({ width, height });
    await page.goto("/me");
    const field = page.getByRole("textbox", { name: "Your laptop user name" });
    const link = page.getByRole("button", { name: "Link", exact: true });
    const findIt = page.getByText("How do I find it?", { exact: true });
    await expect(findIt).toBeVisible();
    // Room above and below the page, so it scrolls the button to either edge at every width: at 1024px and wider, Me
    // is about a window high. The page's scroll padding, on its root, is untouched.
    await page.evaluate(() => (document.body.style.padding = "100vh 0"));

    // The ring's size, read with the button reached from the keyboard.
    await focusInPlace(field);
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    const grow = await ringGrow(link);
    expect(grow, "the ring, outside the button").toBeGreaterThan(0);
    const edge = await bottomEdge(page);

    // Tab forward from the field, with the page scrolled so the button is in the window but its ring reaches 3px past
    // the bottom edge, where the browser saw the button in view and didn't scroll. Ends within the window to the pixel:
    // the button's box sits on a fraction of a pixel, and the page scrolls by whole ones.
    await scrollBy(page, (await ringOf(link, grow)).bottom - (edge + PAST));
    const atBottom = await ringOf(link, grow);
    expect(atBottom.bottom, "the ring, past the bottom edge").toBeGreaterThan(edge + PAST - 1);
    expect(atBottom.bottom - grow, "the button, inside it").toBeLessThan(edge);
    await focusInPlace(field);
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    expect((await ringOf(link, grow)).bottom, "the ring's bottom").toBeLessThan(edge + 1);

    // Shift+Tab back from "How do I find it?", with the page scrolled so the ring reaches 3px past the window's top.
    await scrollBy(page, (await ringOf(link, grow)).top + PAST);
    const atTop = await ringOf(link, grow);
    expect(atTop.top, "the ring, past the top edge").toBeLessThan(1 - PAST);
    expect(atTop.top + grow, "the button, inside it").toBeGreaterThan(0);
    await focusInPlace(findIt);
    await page.keyboard.press("Shift+Tab");
    await expect(link).toBeFocused();
    expect((await ringOf(link, grow)).top, "the ring's top").toBeGreaterThan(-1);
  });
}
