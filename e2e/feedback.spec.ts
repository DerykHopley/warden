// Feedback (#1712), end to end: a signed-in person, in a Team or not, sends a piece from the Feedback button in the
// window's bottom-right dock, beside the Ask Warden button where that shows and alone where it doesn't; Edith, the e2e server's one Operator (`WARDEN_OPERATORS`), reads it on the Feedback page with the sender's
// email from the Clerk fake (`fake-clerk.ts`), and deletes it after a confirm. That anyone else finds no page there is
// the server's and the shell's tests' to prove. Each piece's text carries the test's own mark, so a test only ever
// looks for its own.
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectTargets } from "./a11y.ts";
import { EDITH, KLARA } from "./fake-clerk.ts";
import { expect, GRACE, signInWithNoTeamOn, test } from "./session.ts";

/** Sends `text` from the open page's Feedback button, the contact box ticked when `contactOk`, and waits for "Sent". */
async function sendFeedback(page: Page, text: string, contactOk = false) {
  const feedback = page.getByRole("button", { name: "Feedback", exact: true });
  await feedback.click();
  const form = page.getByRole("form", { name: "Send Feedback" });
  await form.getByRole("textbox", { name: "Your Feedback" }).fill(text);
  if (contactOk)
    await form.getByRole("checkbox", { name: "You can contact me about this" }).check();
  await expectTargets([
    feedback,
    form.getByRole("button", { name: "Send" }),
    form.getByRole("button", { name: "Cancel" }),
  ]);
  await expectInWindow(page, form);
  await expectNoSidewaysScroll(page);
  await form.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Sent. Thank you for your Feedback.", { exact: true })).toBeVisible();
  await expect(form).toBeHidden();
}

/**
 * The window's inside: its width and height left and above any scroll bar, where the fixed dock lines up, as
 * `viewportRight` in ask-warden.spec.ts reads it. The viewport's own size counts a scroll bar in.
 */
const windowInside = (page: Page) =>
  page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }));

/** The whole of `locator` shows inside the window, none of it cut off at an edge. */
async function expectInWindow(page: Page, locator: Locator) {
  const box = (await locator.boundingBox())!;
  const { width, height } = await windowInside(page);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
}

/**
 * The Feedback button sits in the window's bottom-right corner: alone, 16px in from the right, or with the closed Ask
 * Warden button 8px to its right on the same row, both whole inside the window, neither over the other.
 */
async function expectFeedbackInCorner(page: Page, beside: "alone" | "Ask Warden") {
  const feedback = (await page
    .getByRole("button", { name: "Feedback", exact: true })
    .boundingBox())!;
  const { width } = await windowInside(page);
  if (beside === "alone") {
    expect(feedback.x + feedback.width).toBeCloseTo(width - 16, 0);
    return;
  }
  const askWarden = (await page.getByRole("button", { name: /^Ask Warden/ }).boundingBox())!;
  expect(feedback.y).toBeCloseTo(askWarden.y, 0);
  expect(askWarden.x - (feedback.x + feedback.width)).toBeCloseTo(8, 0);
  expect(askWarden.x + askWarden.width).toBeCloseTo(width - 16, 0);
}

test("a person in a Team sends Feedback from Findings, and one in no Team from Name your Team", async ({
  page,
  signIn,
  browser,
  baseURL,
}) => {
  const mark = randomUUID();
  await signIn(GRACE);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/findings");
  await expect(page.getByRole("heading", { level: 1, name: "Findings" })).toBeVisible();
  await expectFeedbackInCorner(page, "Ask Warden");
  await sendFeedback(page, `From Findings ${mark}`);

  const noTeam = await browser.newContext({ baseURL });
  try {
    const klara = await noTeam.newPage();
    await signInWithNoTeamOn(klara, baseURL!, KLARA);
    await klara.setViewportSize({ width: 390, height: 844 });
    await klara.goto("/teams/new");
    await expect(klara.getByRole("form", { name: "Name your Team" })).toBeVisible();
    // No Ask Warden button on Name your Team (AppShell.test.tsx proves it): Feedback takes its place.
    await expectFeedbackInCorner(klara, "alone");
    await sendFeedback(klara, `From Name your Team ${mark}`);
  } finally {
    await noTeam.close();
  }
});

test("the Operator reads a piece and deletes it after a confirm", async ({ browser, baseURL }) => {
  const mark = randomUUID();
  const sent = await browser.newContext({ baseURL });
  try {
    const klara = await sent.newPage();
    await signInWithNoTeamOn(klara, baseURL!, KLARA);
    await klara.goto("/teams/new");
    await sendFeedback(klara, `Please call me about Setup ${mark}`, true);
  } finally {
    await sent.close();
  }

  const operatorContext = await browser.newContext({ baseURL });
  try {
    const edith = await operatorContext.newPage();
    await signInWithNoTeamOn(edith, baseURL!, EDITH);
    await edith.setViewportSize({ width: 390, height: 844 });
    await edith.goto("/feedback");
    await expect(edith.getByRole("heading", { level: 1, name: "Feedback" })).toBeVisible();
    const piece = edith.getByRole("article").filter({ hasText: mark });
    await expect(piece.getByText(`Please call me about Setup ${mark}`)).toBeVisible();
    await expect(piece.getByText("/teams/new")).toBeVisible();
    await expectNoSidewaysScroll(edith);

    await piece.getByRole("button", { name: "Delete" }).click();
    const confirm = piece.getByRole("group", { name: "Delete this Feedback for good?" });
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectTargets([
      piece.getByRole("link", { name: KLARA.email }),
      confirm.getByRole("button", { name: "Delete" }),
      confirm.getByRole("button", { name: "Cancel" }),
    ]);
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(piece).toHaveCount(0);

    // Gone for good: read again, it isn't listed.
    await edith.reload();
    await expect(edith.getByRole("heading", { level: 1, name: "Feedback" })).toBeVisible();
    await expect(edith.getByText(mark)).toHaveCount(0);
  } finally {
    await operatorContext.close();
  }
});
