// docs/design.md, Accessibility floor, on the Findings page and its Ask Warden panel: the keyboard reaches each card,
// filter tab and row (the button in its title cell), then the panel's controls, in order, and leaves them; focus shows a
// visible ring; and touch targets are at least 44 by 44px at phone width. On the Products page (in Cedar), the same for
// its Repo URL links, and for an Admin's Add, Edit and Product form.
import type { Locator, Page } from "@playwright/test";
import { expectRings, expectTargets } from "./a11y.ts";
import { ask, panelBodyOverflows } from "./ask-warden-chat.ts";
import { cedarCveFinding, openCveCard } from "./cedar-cve.ts";
import {
  ADA,
  CEDAR,
  CHAT_ASSISTANT,
  ensureProduct,
  expect,
  GRACE,
  HEDY,
  KATHERINE,
  LANGCHAIN_SERVICE,
  signInEachTest,
  SIGNS_IN_ITSELF,
  test,
} from "./session.ts";

signInEachTest(GRACE);

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/findings");
  await expect(page.locator(".findings-table tbody tr")).toHaveCount(7);
  await expect(page.locator(".level-line")).toBeVisible();
}

/** What has focus, as a short name: a card's title, a tab's group and word, a row's title, or the tag. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    // A link inside a chat message is the message's content, not one of the panel's controls.
    if (el.closest(".chat-messages")) return "message";
    if (el.classList.contains("finding-card"))
      return `card:${el.querySelector(".card-title")?.textContent}`;
    if (el.classList.contains("filter-tab")) {
      return `tab:${el.closest("[role=group]")?.getAttribute("aria-label")}:${el.textContent}`;
    }
    if (el.classList.contains("finding-link")) {
      return `row:${el.querySelector(".finding-title")?.textContent}`;
    }
    const label = el.getAttribute("aria-label");
    return `${el.tagName.toLowerCase()}:${label ?? el.textContent}`;
  });

/**
 * Presses Tab from where focus is until it has reached `times` controls, and names each. Links inside chat messages
 * are passed over: Grace's stored conversation (#1188) holds whatever other chat tests asked as her, and an answer's
 * links (#1213) take Tab stops of their own.
 */
async function tabThrough(page: Page, times: number) {
  const reached: string[] = [];
  for (let presses = 0; reached.length < times && presses < times + 50; presses++) {
    await page.keyboard.press("Tab");
    const name = await focused(page);
    if (name !== "message") reached.push(name);
  }
  return reached;
}

test("Tab reaches the Level line's link, What Warden checked's button, each card, then each filter tab, then each row, in order, then the closed panel's button, and leaves", async ({
  page,
}) => {
  await open(page, 1024);
  await page.getByRole("button", { name: "Sign out" }).focus();

  expect(await tabThrough(page, 2)).toEqual([
    "a:see the journey",
    "button:Show the Rules by topic",
  ]);
  const reached = await tabThrough(page, 5 + 14 + 7 + 3);

  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  const cards = await page.locator(".finding-card .card-title").allTextContents();
  const tabs = await page
    .locator(".filter-tab")
    // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
    .evaluateAll((all) =>
      all.map(
        (t) => `tab:${t.closest("[role=group]")?.getAttribute("aria-label")}:${t.textContent}`,
      ),
    );
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  const rows = await page.locator(".findings-table .finding-title").allTextContents();
  expect(reached.slice(0, 5)).toEqual(cards.map((title) => `card:${title}`));
  expect(reached.slice(5, 19)).toEqual(tabs);
  expect(reached.slice(19, 26)).toEqual(rows.map((title) => `row:${title}`));
  // After the last row, the dock's Feedback (#1712), then the closed Ask Warden panel's button beside it; then focus
  // leaves the page's controls. Grace's stored conversation (#1188) may hold turns from other chat tests, so the
  // button's "· N messages" isn't fixed here.
  expect(reached[26]).toBe("button:Feedback");
  expect(reached[27]).toMatch(/^button:Ask Warden( · \d+ messages?)?$/);
  expect(reached.slice(28)).toEqual(["body"]);
});

test("Tab reaches the open panel's controls after the page's, in order, and then leaves them", async ({
  page,
}) => {
  await open(page, 1400);
  const lastRow = page.locator(".findings-table .finding-link").last();
  await page.locator(".finding-card").first().click();
  const panel = page.getByRole("complementary", { name: "Ask Warden" });
  await expect(panel).toHaveAttribute("data-shown", "floating");
  // Grace is a Member: an Open Finding's card offers her its Propose buttons (#59), once its Proposals have loaded
  // and none waits on it (#87).
  await expect(panel.getByRole("button", { name: "Propose accepting" })).toBeVisible();

  // The dock's Feedback (#1712) comes after the page's controls, before the panel's; from 1100px the floating panel
  // makes room for the page, and the dock sits at the page's bottom right, left of it.
  await lastRow.focus();
  expect(await tabThrough(page, 11)).toEqual([
    "button:Feedback",
    "button:New chat",
    "button:Clear chat",
    "button:Pin",
    "button:Close Ask Warden",
    "button:Clear the focus",
    "button:Propose accepting",
    "button:Propose False positive",
    "input:Message",
    "button:Send",
    "body",
  ]);

  await panel.getByRole("button", { name: "Pin" }).click();
  await expect(panel).toHaveAttribute("data-shown", "pinned");
  await lastRow.focus();
  expect(await tabThrough(page, 12)).toEqual([
    "button:Feedback",
    "div:Resize Ask Warden",
    "button:New chat",
    "button:Clear chat",
    "button:Unpin",
    "button:Close Ask Warden",
    "button:Clear the focus",
    "button:Propose accepting",
    "button:Propose False positive",
    "input:Message",
    "button:Send",
    "body",
  ]);
});

test(
  "with no control in the panel's body, Tab reaches its chat, and the arrow keys scroll it (#1233)",
  SIGNS_IN_ITSELF,
  async ({ page, signIn, browserName }) => {
    // WebKit never makes a scroll container a Tab stop, on main as here: the app adds none, so there's nothing to check.
    test.skip(browserName === "webkit", "WebKit makes no scroll container a Tab stop");
    // Ada's own conversation, emptied first, so no other test's answer (or its links) is in it; on Overview, with no
    // Control chosen, the panel shows no detail card, and each question gets the one-Finding reply.
    await signIn(ADA);
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.goto("/overview");
    await page.getByRole("button", { name: /^Ask Warden/ }).click();
    const panel = page.getByRole("complementary", { name: "Ask Warden" });
    await expect(panel.getByRole("list", { name: "Messages" })).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await panel.getByRole("button", { name: "Clear chat", exact: true }).click();
    await expect(panel.locator(".chat-message")).toHaveCount(0);
    for (let asked = 0; asked < 10 && !(await panelBodyOverflows(page)); asked++) {
      await ask(page, `Where do I start? (${asked})`);
    }
    expect(await panelBodyOverflows(page)).toBe(true);

    // The browser makes the scrolling body a Tab stop of its own, between the header's controls and the input.
    await panel.getByRole("button", { name: "Close Ask Warden" }).focus();
    await page.keyboard.press("Tab");
    const body = panel.locator(".panel-body");
    await expect(body).toBeFocused();

    // Opening the panel left the chat at its newest message: ArrowUp scrolls it back.
    const scrolled = () => body.evaluate((el) => el.scrollTop);
    const atBottom = await scrolled();
    await page.keyboard.press("ArrowUp");
    await expect.poll(scrolled).toBeLessThan(atBottom);
    expect(await tabThrough(page, 3)).toEqual(["input:Message", "button:Send", "body"]);
  },
);

/**
 * Opens the first Finding's panel in a short window, so the detail card and the chat overflow the panel's body: the
 * case where it holds controls and scrolls, so isn't a Tab stop of its own. Returns the panel, with one question asked.
 */
async function openOverflowingChat(page: Page) {
  await open(page, 1400);
  await page.setViewportSize({ width: 1400, height: 500 });
  await page.locator(".finding-card").first().click();
  const panel = page.getByRole("complementary", { name: "Ask Warden" });
  await expect(panel.getByRole("button", { name: "Propose accepting" })).toBeVisible();
  await ask(page, "What is this?");
  expect(await panelBodyOverflows(page)).toBe(true);
  return panel;
}

test("in the open panel, a click on a message and then Tab reaches the Message input (#1233)", async ({
  page,
}) => {
  const panel = await openOverflowingChat(page);

  await panel.locator('.chat-message[data-from="person"]').last().click();
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
});

test("in the open panel, a drag of a message's text leaves the body out of the Tab order (#1515)", async ({
  page,
}) => {
  const panel = await openOverflowingChat(page);

  // A drag of selected text ends with dragend, not mouseup: the press must still end with it.
  const message = panel.locator('.chat-message[data-from="person"]').last();
  await message.click({ clickCount: 3 });
  await message.dragTo(panel.getByRole("textbox", { name: "Message" }));
  await expect(panel.locator(".panel-body")).toHaveAttribute("tabindex", "-1");
  // Tab starts from Close Ask Warden, the control just before the body, so a stop on the body would be the next one.
  await panel.getByRole("button", { name: "Close Ask Warden" }).focus();
  await page.keyboard.press("Tab");
  await expect(panel.locator(".panel-body")).not.toBeFocused();
  await expect(panel.getByRole("button", { name: "Clear the focus" })).toBeFocused();
});

test.describe("with touch", () => {
  test.use({ hasTouch: true });

  test("in the open panel, a tap on a message leaves the body out of the Tab order (#1239)", async ({
    page,
  }) => {
    const panel = await openOverflowingChat(page);

    // Firefox sends a tap's mouseup straight after its mousedown: the press must still end with it.
    await panel.locator('.chat-message[data-from="person"]').last().tap();
    // Tab starts from Close Ask Warden, the control just before the body, so a stop on the body would be the next one.
    await panel.getByRole("button", { name: "Close Ask Warden" }).focus();
    await page.keyboard.press("Tab");
    await expect(panel.locator(".panel-body")).not.toBeFocused();
    await expect(panel.getByRole("button", { name: "Clear the focus" })).toBeFocused();
  });

  test("in the open panel, a tap on a message and then Tab reaches the Message input, as a click does", async ({
    page,
  }) => {
    const panel = await openOverflowingChat(page);

    await panel.locator('.chat-message[data-from="person"]').last().tap();
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("textbox", { name: "Message" })).toBeFocused();
  });
});

test("a focused card, filter tab, row, Level line link and Overview link each show a visible ring", async ({
  page,
}) => {
  await open(page, 1024);
  await expectRings(page, [
    page.getByRole("link", { name: "see the journey" }),
    page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Overview" }),
    page.locator(".finding-card").first(),
    page.locator(".filter-tab").nth(2),
    page.locator(".findings-table .finding-link").nth(1),
  ]);
});

test("the panel's button, Pin, ✕, divider, card's ✕, a Member's Propose buttons, input and Send each show a visible ring", async ({
  page,
}) => {
  await open(page, 1400);
  await expectRings(page, [page.getByRole("button", { name: "Ask Warden" })]);

  await page.locator(".finding-card").first().click();
  const panel = page.getByRole("complementary", { name: "Ask Warden" });
  await expectRings(page, [
    panel.getByRole("button", { name: "Pin" }),
    panel.getByRole("button", { name: "Close Ask Warden" }),
    panel.getByRole("button", { name: "Clear the focus" }),
    panel.getByRole("button", { name: "Propose accepting" }),
    panel.getByRole("button", { name: "Propose False positive" }),
    panel.getByRole("textbox", { name: "Message" }),
    panel.getByRole("button", { name: "Send" }),
  ]);

  await panel.getByRole("button", { name: "Pin" }).click();
  await expectRings(page, [panel.getByRole("separator", { name: "Resize Ask Warden" })]);
});

test("at 390px, every card, filter tab, row, page link and the Level line's link is at least 44 by 44px", async ({
  page,
}) => {
  await open(page, 390);
  const targets = page.locator(
    ".finding-card, .filter-tab, .findings-table .finding-link, .page-links a, .app-header button, .level-line a",
  );
  // eslint-disable-next-line warden/no-evaluate-all -- CSS selectors only: no accessible name to compute
  const sizes = await targets.evaluateAll((all) =>
    all.map((el) => {
      const box = el.getBoundingClientRect();
      return { what: el.textContent?.slice(0, 30), width: box.width, height: box.height };
    }),
  );
  expect(sizes.length).toBe(5 + 14 + 7 + 6 + 1 + 1);
  for (const size of sizes) {
    expect(size.width, size.what).toBeGreaterThanOrEqual(44);
    expect(size.height, size.what).toBeGreaterThanOrEqual(44);
  }
});

test(
  "on Products at 390px, the Products page link and each Repo URL link are at least 44 by 44px, and a Repo URL link shows a ring",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await ensureProduct(CEDAR, CHAT_ASSISTANT);
    await signIn(KATHERINE, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/products");
    const repoLinks = page
      .locator(".product", { hasText: "Chat assistant" })
      .getByRole("list", { name: "Repo URLs" })
      .getByRole("link");
    await expect(repoLinks).toHaveCount(2);

    await expectTargets([
      page.getByRole("navigation", { name: "Pages" }).getByRole("link", { name: "Products" }),
      ...(await repoLinks.all()),
    ]);
    await expectRings(page, [repoLinks.first()]);
  },
);

test(
  "at 390px, a CVE Finding's Product link, NVD and OSV links are each at least 44 by 44px and show a ring",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    const finding = await cedarCveFinding((assessment) => assessment.links.osv.length > 0);
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/findings");
    const links = (await openCveCard(page, finding)).locator(".patch-links").getByRole("link");
    await expect(links.first()).toHaveText("NVD");
    await expect(links.nth(1)).toHaveText(/^OSV/);
    // The Asset's Product name links to its entry on Products (#210).
    const product = page
      .locator(".detail-card")
      .getByRole("link", { name: LANGCHAIN_SERVICE.name, exact: true });

    const all = [product, ...(await links.all())];
    await expectTargets(all);
    await expectRings(page, all);
  },
);

test("at 390px, the panel's button, ✕, card's ✕, a Member's Propose buttons, input and Send are each at least 44 by 44px", async ({
  page,
}) => {
  await open(page, 390);
  await expectTargets([page.getByRole("button", { name: "Ask Warden" })]);

  // Pin and the divider aren't offered under 1100px: an open panel fills the screen.
  await page.locator(".finding-card").first().click();
  const panel = page.getByRole("complementary", { name: "Ask Warden" });
  await expect(panel).toHaveAttribute("data-shown", "full-screen");
  await expect(panel.getByRole("button", { name: "Pin" })).toHaveCount(0);
  await expect(panel.getByRole("separator")).toHaveCount(0);
  await expectTargets([
    panel.getByRole("button", { name: "Close Ask Warden" }),
    panel.getByRole("button", { name: "Clear the focus" }),
    panel.getByRole("button", { name: "Propose accepting" }),
    panel.getByRole("button", { name: "Propose False positive" }),
    panel.getByRole("textbox", { name: "Message" }),
    panel.getByRole("button", { name: "Send" }),
  ]);
});

/**
 * Edit's form on Chat assistant (two Repo URLs, Langflow and LiteLLM), as Cedar's Admin: each of its controls in Tab
 * order. The Internet-facing checkbox's touch target is its whole label row, so `targets` holds the row for it.
 */
function productFormControls(page: Page) {
  const form = page.getByRole("form", { name: "Edit Chat assistant" });
  /** A control, and its touch target when that's another element. */
  type Control = { control: Locator; target?: Locator };
  const one = (control: Locator): Control => ({ control });
  const row = (framework: string): Control[] => {
    const checkbox = { name: `Internet-facing, ${framework}` };
    return [
      one(form.getByRole("combobox", { name: `Dependency, ${framework}` })),
      one(form.getByRole("textbox", { name: `Version, ${framework}` })),
      one(form.getByRole("combobox", { name: `Usage, ${framework}` })),
      {
        control: form.getByRole("checkbox", checkbox),
        // `has` reads its locator from inside each label, so it starts at the page.
        target: form.locator("label.check").filter({ has: page.getByRole("checkbox", checkbox) }),
      },
      one(form.getByRole("button", { name: `Remove ${framework}` })),
    ];
  };
  const controls: Control[] = [
    one(form.getByRole("textbox", { name: "Name" })),
    one(form.getByRole("textbox", { name: "Repo URL 1" })),
    one(form.getByRole("button", { name: "Remove Repo URL 1" })),
    one(form.getByRole("textbox", { name: "Repo URL 2" })),
    one(form.getByRole("button", { name: "Remove Repo URL 2" })),
    one(form.getByRole("button", { name: "Add a Repo URL" })),
    ...row("Langflow"),
    ...row("LiteLLM"),
    one(form.getByRole("button", { name: "Add a Dependency" })),
    one(form.getByRole("button", { name: "Save" })),
    one(form.getByRole("button", { name: "Cancel" })),
  ];
  return {
    form,
    inOrder: controls.map(({ control }) => control),
    targets: controls.map(({ control, target }) => target ?? control),
  };
}

test(
  "on Products at 390px, an Admin's Add and Edit, and every button, field, select and checkbox of the Product form, are at least 44 by 44px",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await ensureProduct(CEDAR, CHAT_ASSISTANT);
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/products");
    const edit = page.getByRole("button", { name: "Edit Chat assistant" });
    await expectTargets([page.getByRole("button", { name: "Add a Product" }), edit]);

    await edit.click();
    const { form, targets } = productFormControls(page);
    await expect(form.locator(".dependency-fields")).toHaveCount(2);
    // Every control the form holds is in the list.
    const controls = form.locator("button, input, select");
    expect(await controls.count()).toBe(targets.length);
    await expectTargets(targets);
  },
);

test(
  "the keyboard alone opens Edit's Product form, reaches each control in order with a visible ring, and leaves it, Esc putting focus back on Edit",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await ensureProduct(CEDAR, CHAT_ASSISTANT);
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/products");
    const edit = page.getByRole("button", { name: "Edit Chat assistant" });
    await expectRings(page, [page.getByRole("button", { name: "Add a Product" }), edit]);

    await expect(edit).toBeFocused();
    await page.keyboard.press("Enter");
    const { form, inOrder } = productFormControls(page);
    await expect(inOrder[0]!).toBeFocused();
    for (const control of inOrder.slice(1)) {
      await page.keyboard.press("Tab");
      await expect(control).toBeFocused();
    }
    await expectRings(page, inOrder);

    // Past Cancel, focus leaves the form: the other Products' Edit buttons wait while it's open.
    await page.keyboard.press("Tab");
    expect(await form.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    await page.keyboard.press("Shift+Tab");
    await expect(form.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(edit).toBeFocused();
  },
);

/** The delete confirm on Chat assistant, and its two buttons. */
function deleteConfirm(page: Page) {
  const confirm = page.getByRole("group", {
    name: "Delete Chat assistant? Its CVE Findings turn Fixed.",
  });
  return {
    confirm,
    remove: confirm.getByRole("button", { name: "Delete", exact: true }),
    cancel: confirm.getByRole("button", { name: "Cancel" }),
  };
}

test(
  "on Products at 390px, an Admin's Delete and the delete confirm's Delete and Cancel are at least 44 by 44px",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await ensureProduct(CEDAR, CHAT_ASSISTANT);
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/products");
    const open = page.getByRole("button", { name: "Delete Chat assistant" });
    await expectTargets([open]);

    await open.click();
    const { remove, cancel } = deleteConfirm(page);
    await expectTargets([remove, cancel]);
  },
);

test(
  "the keyboard alone opens the delete confirm, reaches its Delete and Cancel with a visible ring, and leaves it",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await ensureProduct(CEDAR, CHAT_ASSISTANT);
    await signIn(HEDY, CEDAR);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/products");
    const open = page.getByRole("button", { name: "Delete Chat assistant" });
    await expectRings(page, [open]);

    await expect(open).toBeFocused();
    await page.keyboard.press("Enter");
    const { confirm, remove, cancel } = deleteConfirm(page);
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(remove).toBeFocused();
    await expectRings(page, [remove, cancel]);

    // Past Cancel, focus leaves the confirm, which stays open: it doesn't trap focus.
    await page.keyboard.press("Tab");
    expect(await confirm.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    await expect(confirm).toBeVisible();
  },
);
