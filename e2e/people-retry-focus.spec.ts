// People's Retry from the keyboard (#714): once a refused read's Retry is answered and its line goes, focus is on the
// People table, never on the page body. In Juniper, as Lynn, its Admin. Only the refused reads, and the invitation
// that makes the page read its people again, are faked here: every other call reaches the server, and nothing writes.
import type { Page } from "@playwright/test";
import { expect, JUNIPER, LOIS, LYNN, signInEachTest, test } from "./session.ts";

signInEachTest(LYNN, JUNIPER);

/** Answers the next GET of `path` with a 500 once `armed()` says so; every other call goes on to the server. */
async function failNextRead(page: Page, path: string, armed: () => boolean) {
  let failed = false;
  await page.route(`**${path}`, (route) => {
    if (route.request().method() !== "GET" || failed || !armed()) return route.fallback();
    failed = true;
    return route.fulfill({ status: 500, json: { error: "boom" } });
  });
}

test("Retry on the people's refresh-failed line, pressed from the keyboard, leaves focus on the People table (#714)", async ({
  page,
}) => {
  // Clerk counts the address in the Team already, so the page reads its people again: that read is refused.
  let invited = false;
  await page.route("**/api/team/invitations", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    invited = true;
    return route.fulfill({
      status: 409,
      json: { error: "That address is already in the Team", code: "already_member" },
    });
  });
  await failNextRead(page, "/api/team/members", () => invited);

  await page.goto("/people");
  const table = page.getByRole("table", { name: "The Team's people" });
  await expect(table).toBeVisible();
  const form = page.getByRole("form", { name: "Invite someone" });
  await form.getByRole("textbox", { name: "Email address" }).fill(LOIS.email);
  await form.getByRole("button", { name: "Send" }).click();

  const retry = page.getByRole("button", { name: "Retry loading the Team's people" });
  await expect(page.getByText("Couldn't refresh the Team's people.")).toBeVisible();
  // Reached from the keyboard, from the control before it, as a keyboard user does. A script's focus() after the
  // mouse's Send isn't keyboard focus: Firefox then draws no ring on Retry, nor on the table its Enter moves focus to
  // (Chromium does, after the key press), so focus() alone failed this in Firefox (#757).
  await retry.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(retry).toHaveCount(0);
  await expect(table).toBeFocused();
  // Focus moved there from the keyboard shows the focus ring.
  expect(await table.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
});

test("Retry on the laptop links' line, pressed from the keyboard, leaves focus on the People table (#714)", async ({
  page,
}) => {
  await failNextRead(page, "/api/team/pseudonym-links", () => true);

  await page.goto("/people");
  const retry = page.getByRole("button", { name: "Retry loading the laptop links" });
  await expect(page.getByText("Couldn't load the laptop links.")).toBeVisible();
  await retry.focus();
  await page.keyboard.press("Enter");

  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("table", { name: "The Team's people" })).toBeFocused();
});
