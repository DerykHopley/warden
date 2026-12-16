// docs/design.md, Accessibility floor: a control the keyboard reaches shows its whole focus ring. When Tab or Shift+Tab
// moves focus to a control at the window's edge, the page scrolls so the ring (3px wide, 2px out) is in the window too,
// not only the control, and stays above the dock of Feedback and the closed Ask Warden button: under 640px a strip
// across the window's bottom (#1257), from 640px a row over the page's bottom right (#1712). A browser scrolls a
// focused control's box into view, so its ring was left 1 to 5px past the edge, or under the strip.
// As Ada on Me, whose laptop link form no test submits: its Link button, between the user name field and "How do I
// find it?". Chromium and WebKit only: Firefox scrolls a focused control only once about half of it has left the
// window, and then to the window's middle, so a control in view keeps its ring past the edge whatever the page's
// scroll padding.
import { blurAndScrollBy, focusInPlace, ringBox, ringGrow, windowBottomEdge } from "./a11y.ts";
import { ACME, ADA, expect, test } from "./session.ts";

/**
 * Under 640px, where the strip is the bottom edge, and above it, where the dock floats over the page's bottom right
 * (#1712); at the window heights the issue's examples used.
 */
const WINDOWS = [
  { width: 390, height: 700 },
  { width: 1024, height: 600 },
  { width: 1600, height: 600 },
] as const;

/** How far past the window's edge the test puts the button's ring, its box still inside, before focus reaches it. */
const PAST = 3;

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
    // Room above and below the page, so it scrolls the button to either edge at every width: at 1024px Me is about a
    // window high. The page's scroll padding, on its root, is untouched.
    await page.evaluate(() => (document.body.style.padding = "100vh 0"));

    // The ring's size, read with the button reached from the keyboard.
    await focusInPlace(field);
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    const grow = await ringGrow(link);
    const edge = await windowBottomEdge(page);

    // Tab forward from the field, with the page scrolled so the button is in the window but its ring reaches 3px past
    // the bottom edge, where the browser saw the button in view and didn't scroll. Ends within the window to the pixel:
    // the button's box sits on a fraction of a pixel, and the page scrolls by whole ones.
    await blurAndScrollBy(page, (await ringBox(link, grow)).bottom - (edge + PAST));
    const atBottom = await ringBox(link, grow);
    expect(atBottom.bottom, "the ring, past the bottom edge").toBeGreaterThan(edge + PAST - 1);
    expect(atBottom.bottom - grow, "the button, inside it").toBeLessThan(edge);
    await focusInPlace(field);
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    expect((await ringBox(link, grow)).bottom, "the ring's bottom").toBeLessThan(edge + 1);

    // Shift+Tab back from "How do I find it?", with the page scrolled so the ring reaches 3px past the window's top.
    await blurAndScrollBy(page, (await ringBox(link, grow)).top + PAST);
    const atTop = await ringBox(link, grow);
    expect(atTop.top, "the ring, past the top edge").toBeLessThan(1 - PAST);
    expect(atTop.top + grow, "the button, inside it").toBeGreaterThan(0);
    await focusInPlace(findIt);
    await page.keyboard.press("Shift+Tab");
    await expect(link).toBeFocused();
    expect((await ringBox(link, grow)).top, "the ring's top").toBeGreaterThan(-1);
  });
}
