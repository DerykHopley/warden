// Where a heading first shows, against where it ends up: shared by each spec that checks a late read inside a page's
// wait (READ_WAIT_MS, 1 s) moves nothing when its answer lands (#1297, #1399).
import type { Locator, Page } from "@playwright/test";
import { expect } from "./session.ts";

/** The page's wait for an optional read (dashboard's `READ_WAIT_MS`), named in a failure's message. */
const READ_WAIT = "READ_WAIT_MS, 1 s";

/**
 * Before the page loads, has it record the top of its h2 named `heading` the moment it first shows: in the page, from
 * its first DOM change, so the check doesn't hang on how fast the test reads it. With `after`, only once an element
 * matching that selector is on the page too. Shown is visible: a heading inside a `hidden` block doesn't count yet.
 */
export function recordFirstTop(page: Page, heading: string, after?: string) {
  return page.addInitScript(
    ({ heading, after }) => {
      const shown = window as Window & { firstTop?: number };
      new MutationObserver((_, observer) => {
        const found = [...document.querySelectorAll("h2")].find((h) => h.textContent === heading);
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
    { heading, after: after ?? null },
  );
}

/**
 * Checks `heading` is where `recordFirstTop` saw it first show. `held` names the read the test held and for how long,
 * under the page's wait: past it on a slow runner, the late answer moves the heading, and the message says so.
 */
export async function expectAtFirstTop(heading: Locator, held: { read: string; ms: number }) {
  const firstTop = await heading
    .page()
    .evaluate(() => (window as Window & { firstTop?: number }).firstTop);
  expect(firstTop, "the heading's first top, recorded in the page").toBeDefined();
  expect(
    await heading.evaluate((h) => h.getBoundingClientRect().top),
    `the heading moved after it first showed: ${held.read} was held ${held.ms} ms, inside the page's wait ` +
      `(${READ_WAIT}); an answer past the wait, on a slow runner, moves it`,
  ).toBe(firstTop);
}
