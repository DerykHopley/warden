// The open Ask Warden panel's chat, as the browser tests use it: asking a question and waiting for the answer, and
// whether the panel's body overflows: shared by the specs that ask in the panel (ask-warden, keyboard).
import type { Page } from "@playwright/test";
import { expect } from "./session.ts";

const panel = (page: Page) => page.getByRole("complementary", { name: "Ask Warden" });

/** Sends `question` in the panel, and waits for Warden's answer to it to end; returns the answer. */
export async function ask(page: Page, question: string) {
  await panel(page).getByRole("textbox", { name: "Message" }).fill(question);
  await panel(page).getByRole("button", { name: "Send" }).click();
  const answer = panel(page).locator('.chat-message[data-from="warden"]').last();
  await expect(answer).toHaveAttribute("aria-busy", "false");
  return answer;
}

/** Whether the panel's body (its detail card and chat) is taller than the panel shows, so it scrolls. */
export const panelBodyOverflows = (page: Page) =>
  panel(page)
    .locator(".panel-body")
    .evaluate((body) => body.scrollHeight > body.clientHeight);
