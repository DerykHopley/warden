// Feedback (#1712), end to end: a signed-in person, in a Team or not, sends a piece from the page footer's Feedback
// link; Edith, the e2e server's one Operator (`WARDEN_OPERATORS`), reads it on the Feedback page with the sender's
// email from the Clerk fake (`fake-clerk.ts`), and deletes it after a confirm. Anyone else, an Admin included, finds no
// page there. Each piece's text carries the test's own mark, so a test only ever looks for its own.
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectTargets } from "./a11y.ts";
import { EDITH, KLARA } from "./fake-clerk.ts";
import { ACME, ADA, expect, GRACE, signInWithNoTeamOn, test } from "./session.ts";

/** Sends `text` from the footer of the open page, the contact box ticked when `contactOk`, and waits for "Sent". */
async function sendFeedback(page: Page, text: string, contactOk = false) {
  const footer = page.getByRole("contentinfo");
  await footer.getByRole("button", { name: "Feedback" }).click();
  const form = footer.getByRole("form", { name: "Send Feedback" });
  await form.getByRole("textbox", { name: "Your Feedback" }).fill(text);
  if (contactOk)
    await form.getByRole("checkbox", { name: "You can contact me about this" }).check();
  await expectTargets([
    footer.getByRole("button", { name: "Feedback" }),
    form.getByRole("button", { name: "Send" }),
    form.getByRole("button", { name: "Cancel" }),
  ]);
  await expectNoSidewaysScroll(page);
  await form.getByRole("button", { name: "Send" }).click();
  await expect(footer.getByRole("status")).toHaveText("Sent. Thank you for your Feedback.");
  await expect(form).toBeHidden();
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
  await sendFeedback(page, `From Findings ${mark}`);

  const noTeam = await browser.newContext({ baseURL });
  try {
    const klara = await noTeam.newPage();
    await signInWithNoTeamOn(klara, baseURL!, KLARA);
    await klara.goto("/teams/new");
    await expect(klara.getByRole("form", { name: "Name your Team" })).toBeVisible();
    await sendFeedback(klara, `From Name your Team ${mark}`);

    // Only an Operator reads them: the sender finds no page there.
    await klara.goto("/feedback");
    await expect(klara.getByRole("main").getByText("There's no page here.")).toBeVisible();
    await expect(klara.getByText(mark)).toHaveCount(0);
  } finally {
    await noTeam.close();
  }
});

test("an Admin finds no Feedback page; the Operator reads a piece with its sender's email and deletes it after a confirm", async ({
  page,
  signIn,
  browser,
  baseURL,
}) => {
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

  await signIn(ADA, ACME);
  await page.goto("/feedback");
  await expect(page.getByRole("main").getByText("There's no page here.")).toBeVisible();
  await expect(page.getByText(mark)).toHaveCount(0);

  const operatorContext = await browser.newContext({ baseURL });
  try {
    const edith = await operatorContext.newPage();
    await signInWithNoTeamOn(edith, baseURL!, EDITH);
    await edith.setViewportSize({ width: 390, height: 844 });
    await edith.goto("/feedback");
    await expect(edith.getByRole("heading", { level: 1, name: "Feedback" })).toBeVisible();
    const piece = edith.getByRole("article").filter({ hasText: mark });
    await expect(piece.getByText(`Please call me about Setup ${mark}`)).toBeVisible();
    await expect(piece.getByRole("link", { name: KLARA.email })).toHaveAttribute(
      "href",
      `mailto:${KLARA.email}`,
    );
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
