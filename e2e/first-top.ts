// Where an element (a heading, or a paragraph a late line would push down) first shows, against where it ends up:
// shared by each spec that checks a late read inside a page's wait (READ_WAIT_MS, 1 s) moves nothing when its answer
// lands (#1297, #1399, #1556).
import type { Locator, Page } from "@playwright/test";
import { expect } from "./session.ts";

/** The page's wait for an optional read (dashboard's `READ_WAIT_MS`), named in a failure's message. */
const READ_WAIT = "READ_WAIT_MS, 1 s";

/**
 * Before the page loads, has it record the top of its h2 (or other `tag`) whose text is `text` the moment it first
 * shows: in the page, from its first DOM change, so the check doesn't hang on how fast the test reads it. With `after`,
 * only once an element matching that selector is on the page too. Shown is visible: an element inside a `hidden` block
 * doesn't count yet. Read it back with `expectAtFirstTop`, or `firstTop` for a wait of the test's own.
 */
export function recordFirstTop(
  page: Page,
  text: string,
  { after, tag = "h2" }: { after?: string; tag?: string } = {},
) {
  return page.addInitScript(
    ({ text, after, tag }) => {
      const shown = window as Window & { firstTop?: number };
      new MutationObserver((_, observer) => {
        const found = [...document.querySelectorAll(tag)].find((e) => e.textContent === text);
        if (found === undefined || !found.checkVisibility()) return;
        if (after !== null && document.querySelector(after) === null) return;
        shown.firstTop = found.getBoundingClientRect().top;
        observer.disconnect();
      }).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden"],
      });
    },
    { text, after: after ?? null, tag },
  );
}

/** The top `recordFirstTop` saw its element first show at, checked to be recorded. */
export async function firstTop(page: Page) {
  const top = await page.evaluate(() => (window as Window & { firstTop?: number }).firstTop);
  expect(top, "the element's first top, recorded in the page").toBeDefined();
  return top;
}

/**
 * Checks `element` is where `recordFirstTop` saw it first show. `held` names the read the test held and for how long,
 * under the page's wait: past it on a slow runner, the late answer moves the element, and the message says so, naming
 * it by its tag and text.
 */
export async function expectAtFirstTop(element: Locator, held: { read: string; ms: number }) {
  const top = await firstTop(element.page());
  const { tag, text } = await element.evaluate((e) => ({
    tag: e.tagName.toLowerCase(),
    text: e.textContent ?? "",
  }));
  const named = text.length > 40 ? `${text.slice(0, 40)}…` : text;
  expect(
    await element.evaluate((e) => e.getBoundingClientRect().top),
    `the ${tag} "${named}" moved after it first showed: ${held.read} was held ${held.ms} ms, inside the page's ` +
      `wait (${READ_WAIT}); an answer past the wait, on a slow runner, moves it`,
  ).toBe(top);
}
