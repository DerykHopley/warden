// docs/design.md's Accessibility floor as the browser tests check it, shared by each spec that needs it: a visible
// focus ring when the keyboard reaches a control, touch targets at least 44 by 44px, and a page that never scrolls
// sideways (its Layout section).
import type { Locator, Page } from "@playwright/test";
import { expect } from "./session.ts";

/** Focuses `target` from the keyboard (from the control before it), and reads its outline. */
async function ring(page: Page, target: Locator) {
  // Blur first, so focus() always moves focus. In WebKit, a button a click just focused keeps that focus, focus() on it
  // is then a no-op, and Shift+Tab from it doesn't move, so the Tab after it lands on the next control (#670).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await target.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
  return target.evaluate((el) => {
    const style = getComputedStyle(el);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
}

/** Fails unless each of `targets`, reached from the keyboard, shows a solid ring at least 2px wide. */
export async function expectRings(page: Page, targets: Locator[]) {
  for (const target of targets) {
    const { style, width } = await ring(page, target);
    expect(style, await target.evaluate((el) => el.outerHTML.slice(0, 80))).toBe("solid");
    expect(width).toBeGreaterThanOrEqual(2);
  }
}

/** Fails unless the page is no wider than the window, so nothing scrolls sideways; returns the window's width. */
export async function expectNoSidewaysScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  return clientWidth;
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
