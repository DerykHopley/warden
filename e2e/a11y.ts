// docs/design.md's Accessibility floor as the browser tests check it, shared by each spec that needs it: a visible
// focus ring when the keyboard reaches a control, all of it in the window when the control is at the window's edge,
// touch targets at least 44 by 44px, and a page that never scrolls sideways (its Layout section).
import type { Locator, Page } from "@playwright/test";
import { expect } from "./session.ts";

/**
 * Focuses `control` from the keyboard (from the control before it), and reads `target`'s outline: `control` itself, or
 * the element round it that draws its ring (a Your modules step's item, #1225).
 */
async function ring(page: Page, target: Locator, control: Locator = target) {
  // Blur first, so focus() always moves focus. In WebKit, a button a click just focused keeps that focus, focus() on it
  // is then a no-op, and Shift+Tab from it doesn't move, so the Tab after it lands on the next control (#670).
  // Clear the selection too, as a keyboard-only visitor has none: in Firefox, Tab with nothing focused starts from the
  // caret a click left, so after the test clicks a control, Shift+Tab off the page's first control and Tab back lands
  // after the clicked one instead (#1646).
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.getSelection()?.removeAllRanges();
  });
  await control.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(control).toBeFocused();
  return target.evaluate((el) => {
    const style = getComputedStyle(el);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
}

/**
 * Fails unless each of `targets`, reached from the keyboard, shows a solid ring at least 2px wide. A target that isn't
 * a control itself but draws the ring round one (a Your modules step's item round its link, #1225) names that control
 * with `control`, which the keyboard focuses instead.
 */
export async function expectRings(
  page: Page,
  targets: Locator[],
  control?: (target: Locator) => Locator,
) {
  for (const target of targets) {
    const { style, width } = await ring(page, target, control?.(target));
    expect(style, await target.evaluate((el) => el.outerHTML.slice(0, 80))).toBe("solid");
    expect(width).toBeGreaterThanOrEqual(2);
  }
}

/**
 * How far `target`'s focus ring reaches past its box (outline offset and width). Read it while the keyboard focus is on
 * `target`, or on the control it draws the ring round: without focus it has no ring. Fails unless the ring is outside.
 */
export async function ringGrow(target: Locator) {
  const grow = await target.evaluate((el) => {
    const style = getComputedStyle(el);
    return parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
  });
  expect(grow, "the ring, outside the box").toBeGreaterThan(0);
  return grow;
}

/** Where `target`'s ring is drawn in the window, focused or not: its box grown by `grow`, from `ringGrow`. */
export const ringBox = (target: Locator, grow: number) =>
  target.evaluate((el, grow) => {
    const r = el.getBoundingClientRect();
    return {
      top: r.top - grow,
      right: r.right + grow,
      bottom: r.bottom + grow,
      left: r.left - grow,
    };
  }, grow);

/**
 * The window's bottom edge, which a focused control's ring stays above: the closed Ask Warden strip's top under 640px,
 * where the strip runs across the window's bottom, else the window's own. The strip is the button's dock, which holds
 * Feedback too: the button's own slot in it takes no box (#1712).
 */
export const windowBottomEdge = (page: Page) =>
  page
    .getByRole("button", { name: /^Ask Warden/ })
    .evaluate((button) =>
      window.innerWidth < 640
        ? button.closest(".ask-warden-dock")!.getBoundingClientRect().top
        : document.documentElement.clientHeight,
    );

/** Blurs whatever has focus, so the next focus comes from the keyboard, and scrolls the page down by `by` px. */
export const blurAndScrollBy = (page: Page, by: number) =>
  page.evaluate((y) => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollBy(0, y);
  }, by);

/** Focuses `control` without scrolling, so the page stays where the test put it before a Tab or Shift+Tab. */
export const focusInPlace = (control: Locator) =>
  control.evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));

/** Fails unless the page is no wider than the window, so nothing scrolls sideways; returns the window's width. */
export async function expectNoSidewaysScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  return clientWidth;
}

/** Fails unless nothing scrolls sideways and each of `lines` sits inside the window's width, so a long line wraps. */
export async function expectLinesInside(page: Page, lines: Locator[]) {
  const clientWidth = await expectNoSidewaysScroll(page);
  for (const line of lines) {
    const box = await line.boundingBox();
    const what = await line.evaluate((el) => el.outerHTML.slice(0, 80));
    expect(box, what).not.toBeNull();
    expect(box!.x, what).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, what).toBeLessThanOrEqual(clientWidth);
  }
}

/** Fails unless each of `targets` is at least 44 by 44px. */
export async function expectTargets(targets: Locator[]) {
  for (const target of targets) {
    const box = await target.boundingBox();
    const what = await target.evaluate((el) => el.outerHTML.slice(0, 80));
    expect(box, what).not.toBeNull();
    expect(box!.width, what).toBeGreaterThanOrEqual(44);
    expect(box!.height, what).toBeGreaterThanOrEqual(44);
  }
}
