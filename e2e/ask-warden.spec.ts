// The Ask Warden panel (docs/design.md: Side panel, Layout, Motion): its starting state by window width, floating and
// Esc, full screen on a phone, pinning and the divider, a person's choice kept over a reload, and stories 9 and 3 end
// to end: a Member's detail card for a chosen Finding, and the Proposal she made in it; and stories 1 and 2 of spec
// #1072: her question about a Finding answered by the OpenRouter fake's canned stream (`fake-openrouter.ts`), and the
// one-Finding reply on Overview, which sends nothing; and its stories 4, 3 and 5 (#1157, #1169): the agent's
// `status_history`, `fix_pr` and `scan_coverage` tools, called when the fake is asked to by a marker in the question;
// and its story 6 (#1188): a person's latest conversation back after a reload, theirs alone, and New chat and Clear chat
// in the panel's header at each width, with ✕ kept at its top right (#1205); and an answer's Markdown shown as its
// subset, live and stored, fitting the message at each width (#1213); and story 9 of spec #1448: New chat, Clear chat
// and Pin as icon buttons, named by their label and title, on one line with the title; and #1710: a question at the
// asker's Total spending limit gets the thank-you line, whose Feedback link opens the Feedback form.
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { DEMO_OBSERVATIONS, DEMO_OUTCOME } from "@warden/contracts/demo";
import { createPool } from "../server/src/database.ts";
import { createLogger } from "../server/src/log.ts";
import { ask } from "./ask-warden-chat.ts";
import {
  ANSWER,
  ANSWERS_MARKDOWN,
  callsTool,
  NVD_ADDRESS,
  type Logged,
} from "./fake-openrouter.ts";
import { isOnTop } from "./on-top.ts";
import {
  ACME,
  ANNIE,
  asAdmin,
  BLUEBIRD,
  DAHLIA,
  DOROTHY,
  e2eDatabase,
  expect,
  GRACE,
  LINUS,
  MARGARET,
  sessionToken,
  signInEachTest,
  signingKey,
  signInOn,
  SIGNS_IN_ITSELF,
  test,
  type Person,
} from "./session.ts";

const panel = (page: Page) => page.getByRole("complementary", { name: "Ask Warden" });
const messages = (page: Page) => panel(page).locator(".chat-message");

/**
 * Each message's text, in order. Read with `evaluate` on the list, never `allTextContents` or `evaluateAll`: Playwright
 * runs those in the page's own world, where naming the panel (its `aria-labelledby`, read as `ariaLabelledByElements`)
 * crashes Firefox's page process; `evaluate` finds the list in Playwright's isolated world first (#285, #1233).
 */
const messageTexts = (page: Page) =>
  panel(page)
    .getByRole("list", { name: "Messages" })
    .evaluate((list) =>
      [...list.querySelectorAll(".chat-message")].map((message) => message.textContent ?? ""),
    );

/**
 * Waits until the person's latest conversation has been read into the chat (story 6), and returns how many messages
 * it brought: a test that counts its own messages counts those after it.
 */
async function conversationRead(page: Page) {
  await expect(panel(page).getByRole("list", { name: "Messages" })).toHaveAttribute(
    "aria-busy",
    "false",
  );
  return messages(page).count();
}
const askWarden = (page: Page) => page.getByRole("button", { name: /^Ask Warden/ });
const divider = (page: Page) => page.getByRole("separator", { name: "Resize Ask Warden" });

// Grace, Acme's Member, except in a test that signs in itself (story 3's, as Dahlia's Annie).
signInEachTest(GRACE);

async function openAt(page: Page, width: number, url = "/findings") {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(url);
  await expect(page.locator(".findings-table tbody tr")).toHaveCount(7);
}

const panelWidth = async (page: Page) => (await panel(page).boundingBox())!.width;

/** Resolves once the floating panel's slide has ended: its box moves until then. */
const slidIn = (page: Page) =>
  panel(page).evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

/** The viewport's right edge, left of any scroll bar: where a pinned panel ends. */
const viewportRight = (page: Page) => page.evaluate(() => document.documentElement.clientWidth);

/** Pins the panel at 1400px wide, from the closed button. */
async function pinnedAt1400(page: Page) {
  await openAt(page, 1400);
  await askWarden(page).click();
  await panel(page).getByRole("button", { name: "Pin" }).click();
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
}

// The starting state by width: closed at 1024px (the floating test) and at 1400px (pinnedAt1400) opens from the
// button; pinned at 1700px is story 9's. Each width's rule is panel.test.ts's.

test("opened at 1024px, the panel floats over the page beside the sidebar; Esc closes it and puts focus back on its button", async ({
  page,
}) => {
  await openAt(page, 1024);
  await askWarden(page).click();

  await expect(panel(page)).toHaveAttribute("data-shown", "floating");
  await slidIn(page);
  const box = (await panel(page).boundingBox())!;
  const main = (await page.locator("main.page").boundingBox())!;
  // Over the page: the page keeps its width, and the panel overlaps its right side.
  expect(main.x + main.width).toBeGreaterThan(box.x);
  expect(await panel(page).evaluate((el) => getComputedStyle(el).position)).toBe("fixed");
  // Beside the sidebar (spec #1448, story 3): 16px below the window's top, right of the sidebar, and Sign out is still
  // the element under its own centre, and takes a click.
  const sidebar = (await page.getByRole("banner").boundingBox())!;
  expect(box.y).toBe(16);
  expect(box.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
  expect(await isOnTop(page.getByRole("button", { name: "Sign out" }))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(askWarden(page)).toBeFocused();
});

test("under 640px, opening the panel fills the screen", async ({ page }) => {
  await openAt(page, 390);
  await askWarden(page).click();
  await expect(panel(page)).toHaveAttribute("data-shown", "full-screen");
  expect(await panel(page).boundingBox()).toEqual({
    x: 0,
    y: 0,
    width: await viewportRight(page),
    height: await page.evaluate(() => document.documentElement.clientHeight),
  });
});

test("Pin is offered at 1100px and wider, and not at 1024px", async ({ page }) => {
  await openAt(page, 1024);
  await askWarden(page).click();
  await expect(panel(page).getByRole("button", { name: "Close Ask Warden" })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Pin" })).toHaveCount(0);

  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(panel(page).getByRole("button", { name: "Pin" })).toBeVisible();
});

const headerButton = (page: Page, name: string) =>
  panel(page).locator(".panel-header").getByRole("button", { name, exact: true });

/**
 * Checks the header's button `name` is an icon button: its `title` its name, no text shown, an icon hidden from screen
 * readers, and a 44px square at least. Returns its icon's shape (the first path: the pushpin's head) as `fill` reads.
 */
async function iconButton(page: Page, name: string) {
  const button = headerButton(page, name);
  await expect(button).toHaveAttribute("title", name);
  expect(await button.evaluate((el) => (el as HTMLElement).innerText)).toBe("");
  await expect(button.locator("svg")).toHaveAttribute("aria-hidden", "true");
  const box = (await button.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  return button
    .locator("svg path")
    .first()
    .evaluate((path) => getComputedStyle(path).fill);
}

test("story 9: at 1100px New chat, Clear chat and Pin are icon buttons named by their title, each 44px square; pinned, Unpin's pushpin is filled", async ({
  page,
}) => {
  await openAt(page, 1100);
  await askWarden(page).click();
  await expect(panel(page)).toHaveAttribute("data-shown", "floating");
  await slidIn(page);

  await iconButton(page, "New chat");
  await iconButton(page, "Clear chat");
  expect(await iconButton(page, "Pin")).toBe("none");

  await headerButton(page, "Pin").click();
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
  expect(await iconButton(page, "Unpin")).not.toBe("none");

  await headerButton(page, "Unpin").click();
  await expect(panel(page)).toHaveAttribute("data-shown", "floating");
  await slidIn(page);
  expect(await iconButton(page, "Pin")).toBe("none");
});

test("pinned at 1400px, the page ends at or left of the panel's left edge", async ({ page }) => {
  await pinnedAt1400(page);
  const main = (await page.locator("main.page").boundingBox())!;
  const box = (await panel(page).boundingBox())!;
  expect(main.x + main.width).toBeLessThanOrEqual(box.x);
  expect(box.x + box.width).toBe(await viewportRight(page));
});

// #1719: the page behind the panel scrolled down a step at each key while a question was typed. Pinned at 1600px; at
// 1024px Pin isn't offered (from 1100px), so the panel opens floating there, as a pinned choice shows at that width.
for (const width of [1600, 1024] as const) {
  test(`typing a long question into Ask Warden at ${width}px leaves the page's scroll where it was (#1719)`, async ({
    page,
  }) => {
    await openAt(page, width);
    await askWarden(page).click();
    if (width === 1600) {
      await panel(page).getByRole("button", { name: "Pin" }).click();
      await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
    } else {
      await expect(panel(page)).toHaveAttribute("data-shown", "floating");
    }
    // The page has room to scroll down, so a scroll would show.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
      ),
    ).toBeGreaterThan(200);
    const before = await page.evaluate(() => window.scrollY);

    await panel(page).getByRole("textbox", { name: "Message" }).click();
    await page.keyboard.type(
      "Why is this Finding open, which repo does it come from, and what would I change to close it? " +
        "Say what the fix touches, who on the Team should look at it, and what to check once it lands.",
    );

    expect(await page.evaluate(() => window.scrollY)).toBe(before);
  });
}

// The keys' steps and limits, and aria-valuenow, are AskWardenPanel.test.tsx's; here, that a real key moves the panel.
test("the divider takes focus; → narrows and ← widens the panel by 24px", async ({ page }) => {
  await pinnedAt1400(page);
  await divider(page).focus();
  await expect(divider(page)).toBeFocused();

  await page.keyboard.press("ArrowRight");
  expect(await panelWidth(page)).toBe(376);
  await page.keyboard.press("ArrowLeft");
  expect(await panelWidth(page)).toBe(400);
});

test("dragging the divider past either end stops at 680 or 320px, and stores the width when the drag ends", async ({
  page,
}) => {
  await pinnedAt1400(page);
  const right = await viewportRight(page);
  const grip = (await divider(page).boundingBox())!;
  const y = grip.y + grip.height / 2;
  const storedWidth = () =>
    page.evaluate(
      () =>
        (JSON.parse(localStorage.getItem("warden.askWardenPanel") ?? "{}") as { width?: number })
          .width,
    );

  await page.mouse.move(grip.x + grip.width / 2, y);
  await page.mouse.down();
  await expect(divider(page)).toHaveAttribute("data-dragging", "true");
  await page.mouse.move(10, y, { steps: 5 });
  expect(await panelWidth(page)).toBe(680);
  await page.mouse.move(right - 10, y, { steps: 5 });
  expect(await panelWidth(page)).toBe(320);
  expect(await storedWidth()).toBe(400);
  await page.mouse.up();
  await expect(divider(page)).not.toHaveAttribute("data-dragging");
  expect(await storedWidth()).toBe(320);
});

test("at 1100px, dragging the divider past the cap stops at the width that leaves a 390px page column, and stores what showed (#1503)", async ({
  page,
}) => {
  await openAt(page, 1100);
  await askWarden(page).click();
  await panel(page).getByRole("button", { name: "Pin" }).click();
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
  // The document's width less the 248px sidebar and a 390px column (462px without a scroll bar).
  const cap = (await viewportRight(page)) - 248 - 390;
  const grip = (await divider(page).boundingBox())!;
  const y = grip.y + grip.height / 2;

  await page.mouse.move(grip.x + grip.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(10, y, { steps: 5 });
  expect(await panelWidth(page)).toBe(cap);
  await page.mouse.up();

  const stored = await page.evaluate(() => localStorage.getItem("warden.askWardenPanel"));
  expect(stored).toBe(JSON.stringify({ mode: "pinned", width: cap }));
});

test("a person's choice survives a reload and wins over the width default: pinned at a width, at 1400px", async ({
  page,
}) => {
  await pinnedAt1400(page);
  await divider(page).focus();
  await page.keyboard.press("ArrowLeft");
  await page.reload();
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
  expect(await panelWidth(page)).toBe(424);
});

test("story 9: a Member at 1700px lands on Findings with the panel pinned, and the first card fills the detail card", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1700, height: 900 });
  await page.goto("/");
  await expect(page).toHaveURL(/\/findings$/);
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
  expect(await panelWidth(page)).toBe(400);

  const first = page.locator(".finding-card").first();
  const title = await first.locator(".card-title").textContent();
  await first.click();

  const card = panel(page).locator(".detail-card");
  await expect(card.getByRole("heading", { level: 3 })).toHaveText(title!);
  const id = new URL(page.url()).searchParams.get("finding")!;
  await expect(panel(page).locator(".context-line")).toHaveText(
    `Talking about: ${id.slice(0, 8)} · view: Findings, Open`,
  );
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
});

for (const [width, shown] of [
  [1024, "floating"],
  [390, "full-screen"],
] as const) {
  test(`story 9: a link to a Finding at ${width}px opens the panel ${shown} with that Finding's detail card`, async ({
    page,
  }) => {
    await openAt(page, width);
    const first = page.locator(".finding-card").first();
    const title = await first.locator(".card-title").textContent();
    const id = await first.getAttribute("data-finding");

    await page.goto(`/findings?finding=${id}`);

    await expect(panel(page)).toHaveAttribute("data-shown", shown);
    await expect(panel(page).locator(".detail-card").getByRole("heading", { level: 3 })).toHaveText(
      title!,
    );
  });
}

test("story 3: after Grace proposes on a seeded Finding, she sees the Proposal in its detail card", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const token = await sessionToken(await signingKey(), origin, GRACE, ACME, "member");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const findings = (await (await fetch(`${origin}/api/findings`, { headers })).json()) as {
    findings: { id: string; title: string }[];
  };
  const target = findings.findings.find((f) => f.title.startsWith("minimist 1.2.5"))!;
  const reason = `Only a build tool, never shipped (${test.info().project.name})`;
  const proposed = await fetch(`${origin}/api/findings/${target.id}/proposals`, {
    method: "POST",
    headers,
    body: JSON.stringify({ decision: "mark_false_positive", reason }),
  });
  expect(proposed.status).toBe(201);
  const { id } = (await proposed.json()) as { id: string };

  try {
    await page.setViewportSize({ width: 1700, height: 900 });
    await page.goto(`/findings?finding=${target.id}`);

    const card = panel(page).locator(".detail-card");
    await expect(card.getByRole("heading", { level: 3 })).toHaveText(target.title);
    const mine = card.getByRole("listitem").filter({ hasText: reason });
    await expect(mine).toContainText("Mark False positive");
    // Her own Proposal: "Asked by you" (#59).
    await expect(mine).toContainText("Asked by you");
  } finally {
    // A Finding takes one pending Proposal at a time (#87): Ada rejects Grace's, so a later run or project on this
    // database can propose on minimist again, and Grace's Propose buttons show on it in the other tests.
    const admin = await sessionToken(await signingKey(), origin, ACME.admin, ACME, "admin");
    const rejected = await fetch(`${origin}/api/proposals/${id}/reject`, {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${admin}` },
      body: JSON.stringify({ reason: "Put back after a test" }),
    });
    expect(rejected.status).toBe(200);
  }
});

/** The OpenRouter fake's log (`fake-openrouter.ts`): each request the server sent it, in order. */
function openRouterRequests(): Logged[] {
  return readFileSync(process.env.E2E_FAKE_OPENROUTER_LOG!, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** Every message's text in a logged request's body, joined: what the model was asked. */
const askedIn = (logged: Logged) =>
  ((logged.body as { messages?: { content: string }[] }).messages ?? [])
    .map((message) => message.content)
    .join("\n");

test("stories 1 and 2: a Member asks about one of Acme's Guard repo Findings, and reads each answer streamed whole", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const token = await sessionToken(await signingKey(), origin, GRACE, ACME, "member");
  const findings = (await (
    await fetch(`${origin}/api/findings`, { headers: { Authorization: `Bearer ${token}` } })
  ).json()) as {
    findings: {
      id: string;
      title: string;
      module: string;
      rule_id: string;
      asset: { kind: string };
    }[];
  };
  const target = findings.findings.find((f) => f.module === "guard" && f.asset.kind === "repo")!;
  expect(target).toBeDefined();
  const before = openRouterRequests().length;

  await openAt(page, 1024);
  await page.goto(`/findings?finding=${target.id}`);
  await expect(panel(page).locator(".detail-card").getByRole("heading", { level: 3 })).toHaveText(
    target.title,
  );
  // Grace's earlier questions in this run (the tests above and below ask too) come back first.
  const earlier = await conversationRead(page);

  const first = await ask(page, "What is this?");
  await expect(first).toHaveText(ANSWER);
  const second = await ask(page, "How do I fix it?");
  await expect(second).toHaveText(ANSWER);
  expect((await messageTexts(page)).slice(earlier)).toEqual([
    "What is this?",
    ANSWER,
    "How do I fix it?",
    ANSWER,
  ]);

  // Other workers' tests send to the fake too (decisions.spec.ts asks its own questions about Bluebird's Findings, whose
  // titles the demo seed makes alike): the requests since `before` asking one of this test's questions about this
  // Finding are its two.
  const questions = ["What is this?", "How do I fix it?"];
  const sent = openRouterRequests()
    .slice(before)
    .filter(
      (logged) =>
        askedIn(logged).includes(target.title) &&
        questions.some((question) => askedIn(logged).includes(question)),
    );
  expect(sent).toHaveLength(2);
  for (const [i, logged] of sent.entries()) {
    expect(logged).toMatchObject({
      method: "POST",
      path: "/api/v1/chat/completions",
      body: {
        stream: true,
        provider: { zdr: true, data_collection: "deny", require_parameters: true },
      },
    });
    expect(askedIn(logged)).toContain(target.rule_id);
    expect(askedIn(logged)).toContain(questions[i]);
  }
});

/**
 * Checks `answer` shows the fake's Markdown answer (ANSWER_MARKDOWN_PIECES) as its subset: the CVE a link to NVD's
 * page opening in a new tab, bold and a code span as elements, no `**` left in its text.
 */
async function markdownShown(answer: Locator) {
  const link = answer.getByRole("link", { name: "CVE-2023-36188", exact: true });
  await expect(link).toHaveAttribute("href", NVD_ADDRESS);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(answer.locator("strong").first()).toHaveText("langchain");
  await expect(answer.locator("code")).toHaveText("pkg:pypi/langchain");
  await expect(answer.locator("ul > li")).toHaveCount(2);
  expect(await answer.textContent()).not.toContain("**");
}

/**
 * Whether `answer` fits its message: nothing in it, the panel's body or the page scrolls sideways, and its list's
 * markers show inside the message's border, as do its items.
 */
const fitsMessage = (answer: Locator) =>
  answer.evaluate((message) => {
    const box = message.getBoundingClientRect();
    const inner = box.left + parseFloat(getComputedStyle(message).borderLeftWidth);
    const list = message.querySelector("ul")!.getBoundingClientRect();
    const items = [...message.querySelectorAll("li")];
    const body = message.closest(".panel-body")!;
    return {
      noSideways:
        message.scrollWidth <= message.clientWidth &&
        body.scrollWidth <= body.clientWidth &&
        document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      markersShown: items.every((li) => getComputedStyle(li).listStyleType === "disc"),
      // An outside marker sits in the list's left padding, left of its item: that padding lies inside the border.
      markersInside:
        list.left >= inner &&
        items.every((li) => li.getBoundingClientRect().left - list.left >= 12),
      itemsInside: items.every((li) => li.getBoundingClientRect().right <= box.right),
    };
  });

const FITS = { noSideways: true, markersShown: true, markersInside: true, itemsInside: true };

test("#1213: an answer's Markdown shows as its subset, its link a link opening a new tab, now and after a reload, and it fits at 390, 1024 and 1600px and pinned at 320px", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const token = await sessionToken(await signingKey(), origin, GRACE, ACME, "member");
  const findings = (await (
    await fetch(`${origin}/api/findings`, { headers: { Authorization: `Bearer ${token}` } })
  ).json()) as { findings: { id: string; module: string; asset: { kind: string } }[] };
  const target = findings.findings.find((f) => f.module === "guard" && f.asset.kind === "repo")!;
  expect(target).toBeDefined();
  // Grace's conversation holds other tests' questions too: this one is the test's own.
  const question = `Which CVE is it? ${ANSWERS_MARKDOWN} (${test.info().project.name})`;

  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`/findings?finding=${target.id}`);
  await expect(panel(page)).toHaveAttribute("data-shown", "full-screen");
  await conversationRead(page);
  const answer = await ask(page, question);
  await markdownShown(answer);
  expect(await fitsMessage(answer)).toEqual(FITS);

  await page.reload();
  await conversationRead(page);
  const stored = messages(page)
    .filter({ hasText: question })
    .last()
    .locator("xpath=following-sibling::li[1]");
  await expect(stored).toHaveAttribute("data-from", "warden");
  await markdownShown(stored);
  expect(await fitsMessage(stored)).toEqual(FITS);

  for (const width of [1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(panel(page)).toHaveAttribute("data-shown", "floating");
    expect(await fitsMessage(stored), `at ${width}px`).toEqual(FITS);
  }

  // Pinned at 1400px, the divider dragged to the panel's 320px least.
  await page.setViewportSize({ width: 1400, height: 900 });
  await panel(page).getByRole("button", { name: "Pin" }).click();
  await expect(panel(page)).toHaveAttribute("data-shown", "pinned");
  const grip = (await divider(page).boundingBox())!;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(grip.x + grip.width / 2, y);
  await page.mouse.down();
  await page.mouse.move((await viewportRight(page)) - 10, y, { steps: 5 });
  await page.mouse.up();
  expect(await panelWidth(page)).toBe(320);
  expect(await fitsMessage(stored), "pinned at 320px").toEqual(FITS);
});

test("on Overview, a question gets the one-Finding reply, and OpenRouter gets no request", async ({
  page,
}) => {
  const question = `What should I fix first on the Overview? (${test.info().project.name})`;
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/overview");
  await askWarden(page).click();

  const answer = await ask(page, question);

  await expect(answer).toHaveText(
    "Ask Warden answers about one Finding at a time for now. Open a Finding, then ask about it.",
  );
  expect(openRouterRequests().filter((logged) => askedIn(logged).includes(question))).toEqual([]);
});

/** The tool results a logged request sent: each tool message's text, in order. */
const toolResults = (logged: Logged) =>
  ((logged.body as { messages?: { role: string; content: string }[] }).messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => message.content);

/**
 * Opens `findingId`'s detail card in the panel at 1024px, asks `question`, and waits for the canned answer. Returns
 * the fake's logged requests that asked it: the question is this test's own, so no other test's requests are among them.
 */
async function askWithTool(page: Page, findingId: string, title: string, question: string) {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(`/findings?finding=${findingId}`);
  await expect(panel(page).locator(".detail-card").getByRole("heading", { level: 3 })).toHaveText(
    title,
  );
  const answer = await ask(page, question);
  await expect(answer).toHaveText(ANSWER);
  return openRouterRequests().filter((logged) => askedIn(logged).includes(question));
}

test("story 4: a Member asks why Acme's False positive is one; the agent reads its Status history, then answers", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const token = await sessionToken(await signingKey(), origin, GRACE, ACME, "member");
  const findings = (await (
    await fetch(`${origin}/api/findings`, { headers: { Authorization: `Bearer ${token}` } })
  ).json()) as { findings: { id: string; title: string; status: string; rule_id: string }[] };
  // The demo seed's False positive, decided with DEMO_OUTCOME.push's reason.
  const target = findings.findings.find(
    (f) => f.status === "false_positive" && f.rule_id === DEMO_OBSERVATIONS.push.rule_id,
  )!;
  expect(target).toBeDefined();
  const question = `Why is this a False positive? ${callsTool("status_history")} (${test.info().project.name})`;

  const sent = await askWithTool(page, target.id, target.title, question);

  // The first call asks for the tool; the second holds its result and is answered.
  expect(sent).toHaveLength(2);
  expect(toolResults(sent[0]!)).toEqual([]);
  const [result] = toolResults(sent[1]!);
  expect(result).toMatch(/^<status_history>\n[\s\S]*\n<\/status_history>$/);
  expect(result).toContain(DEMO_OUTCOME.push.decidedReason!);
  expect(result).toContain("False positive");
});

test("story 5: a Member asks what the last Scan covered on one of Acme's Guard repo Findings; the agent reads its Scan coverage, then answers", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const token = await sessionToken(await signingKey(), origin, GRACE, ACME, "member");
  const findings = (await (
    await fetch(`${origin}/api/findings`, { headers: { Authorization: `Bearer ${token}` } })
  ).json()) as { findings: { id: string; title: string; rule_id: string }[] };
  // The demo seed's Open secret, on the demo Repo both demo Guard Scans covered.
  const target = findings.findings.find((f) => f.rule_id === DEMO_OBSERVATIONS.secret.rule_id)!;
  expect(target).toBeDefined();
  const question = `What did the last Scan cover on this repo? ${callsTool("scan_coverage")} (${test.info().project.name})`;

  const sent = await askWithTool(page, target.id, target.title, question);

  expect(sent).toHaveLength(2);
  expect(toolResults(sent[0]!)).toEqual([]);
  const [result] = toolResults(sent[1]!);
  expect(result).toMatch(/^<scan_coverage>\n[\s\S]*\n<\/scan_coverage>$/);
  expect(result).toMatch(
    new RegExp(`^${DEMO_OBSERVATIONS.secret.rule_id}: newest covering Scan started `, "m"),
  );
});

test(
  "story 3: Dahlia's Member asks about its fixable Open Finding; the agent reads its Fix PR and the card's offer, then answers",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(ANNIE, DAHLIA);
    const { origin, headers } = await asAdmin(DAHLIA);
    const findings = (await (await fetch(`${origin}/api/findings`, { headers })).json()) as {
      findings: { id: string; title: string; rule_id: string }[];
    };
    // The global setup's `seedDahliaFixPr`: Open and fixable, in a Team holding a write grant. fix-pr.spec.ts may open
    // its one Fix PR on it first, which changes the result's Fix PR line but not the offer; its story 11 accepts and
    // reopens Dahlia's other Finding, never this one, so this one stays Open (#1326).
    const target = findings.findings.find((f) => f.rule_id === "guard/agent-can-read-env")!;
    expect(target).toBeDefined();
    const question = `Can I get a Fix PR for this? ${callsTool("fix_pr")} (${test.info().project.name})`;

    const sent = await askWithTool(page, target.id, target.title, question);

    expect(sent).toHaveLength(2);
    expect(toolResults(sent[0]!)).toEqual([]);
    const [result] = toolResults(sent[1]!);
    expect(result).toMatch(/^<fix_pr>\n[\s\S]*\n<\/fix_pr>$/);
    expect(result).toContain(
      'The card offers the "Open a Fix PR" button, which the person presses.',
    );
  },
);

test(
  "story 6: Margaret's question about one of Bluebird's Findings is back after a reload and hers alone; New chat and Clear chat each empty her chat for good",
  SIGNS_IN_ITSELF,
  async ({ page, signIn, browser, baseURL }) => {
    await signIn(MARGARET, BLUEBIRD);
    const origin = new URL(baseURL!).origin;
    const token = await sessionToken(await signingKey(), origin, MARGARET, BLUEBIRD, "member");
    const findings = (await (
      await fetch(`${origin}/api/findings`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { findings: { id: string; title: string; rule_id: string }[] };
    // The demo seed's Open secret: decisions.spec.ts, which reads Bluebird too, decides on other Findings.
    const target = findings.findings.find((f) => f.rule_id === DEMO_OBSERVATIONS.secret.rule_id)!;
    expect(target).toBeDefined();
    const project = test.info().project.name;
    const question = `Is this key still live? (${project})`;
    const chatButton = (name: string) => panel(page).getByRole("button", { name, exact: true });
    const reloaded = async () => {
      await page.reload();
      return conversationRead(page);
    };

    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto(`/findings?finding=${target.id}`);
    await expect(panel(page).locator(".detail-card").getByRole("heading", { level: 3 })).toHaveText(
      target.title,
    );
    await conversationRead(page);
    await expect(await ask(page, question)).toHaveText(ANSWER);

    await reloaded();
    expect((await messageTexts(page)).slice(-2)).toEqual([question, ANSWER]);

    // Linus, Bluebird's Admin, in a browser of his own: her conversation isn't his.
    const context = await browser.newContext();
    try {
      const his = await context.newPage();
      await signInOn(his, baseURL!, LINUS, BLUEBIRD);
      await his.setViewportSize({ width: 1024, height: 900 });
      await his.goto(`/findings?finding=${target.id}`);
      await conversationRead(his);
      await expect(messages(his).filter({ hasText: question })).toHaveCount(0);
    } finally {
      await context.close();
    }

    await chatButton("New chat").click();
    await expect(messages(page)).toHaveCount(0);
    expect(await reloaded()).toBe(0);

    await expect(await ask(page, `Who can rotate it? (${project})`)).toHaveText(ANSWER);
    await chatButton("Clear chat").click();
    await expect(messages(page)).toHaveCount(0);
    expect(await reloaded()).toBe(0);
  },
);

/** The panel header's rows: floating at each width (full screen at 390px), and pinned, narrowed to its 320px least. */
const HEADER_ROWS = [390, 1024, 1600, "pinned at 320px"] as const;

/**
 * Opens the panel as `row` says, once its slide has ended, so each box is read in one place; returns its header and
 * the header's buttons' names, in their order.
 */
async function headerOpened(page: Page, row: (typeof HEADER_ROWS)[number]) {
  if (row === "pinned at 320px") {
    await pinnedAt1400(page);
    const grip = (await divider(page).boundingBox())!;
    const y = grip.y + grip.height / 2;
    await page.mouse.move(grip.x + grip.width / 2, y);
    await page.mouse.down();
    await page.mouse.move((await viewportRight(page)) - 10, y, { steps: 5 });
    await page.mouse.up();
    expect(await panelWidth(page)).toBe(320);
  } else {
    await openAt(page, row);
    await askWarden(page).click();
    await slidIn(page);
  }
  const pin = row === "pinned at 320px" ? ["Unpin"] : row >= 1100 ? ["Pin"] : [];
  return {
    header: panel(page).locator(".panel-header"),
    names: ["New chat", "Clear chat", ...pin, "Close Ask Warden"],
  };
}

for (const row of HEADER_ROWS) {
  const label = typeof row === "number" ? `at ${row}px` : row;
  test(`${label}, the panel header's New chat, Clear chat and ✕ each take a click, none covers another or the title, and nothing scrolls sideways`, async ({
    page,
  }) => {
    const { header, names } = await headerOpened(page, row);
    const buttons = names.map((name) => header.getByRole("button", { name, exact: true }));

    const title = header.getByRole("heading", { name: "Ask Warden", exact: true });
    expect(await isOnTop(title)).toBe(true);
    const boxes = [(await title.boundingBox())!];
    for (const button of buttons) {
      await expect(button).toBeVisible();
      expect(await isOnTop(button)).toBe(true);
      boxes.push((await button.boundingBox())!);
    }
    // No two of the title and the buttons overlap: isOnTop checks each button's centre, this each whole box.
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        const apart =
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.y + a.height <= b.y ||
          b.y + b.height <= a.y;
        expect(apart).toBe(true);
      }
    }
    expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });

  // #1205: when the row doesn't fit, the other buttons wrap under the title; ✕ keeps the title's row, at the right.
  test(`${label}, the panel header's ✕ stays at its top right, on the title's row`, async ({
    page,
  }) => {
    const { header } = await headerOpened(page, row);
    const box = (await panel(page).boundingBox())!;
    const title = (await header
      .getByRole("heading", { name: "Ask Warden", exact: true })
      .boundingBox())!;
    const close = (await header
      .getByRole("button", { name: "Close Ask Warden", exact: true })
      .boundingBox())!;

    // Within the header's 8px right padding of the panel's right edge, plus the floating panel's 1px border.
    const border = await panel(page).evaluate((el) =>
      parseFloat(getComputedStyle(el).borderRightWidth),
    );
    const gap = box.x + box.width - (close.x + close.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(8 + border);
    expect(Math.abs(close.y + close.height / 2 - (title.y + title.height / 2))).toBeLessThanOrEqual(
      4,
    );
  });

  // Story 9: with icon buttons the header fits on one line floating and full screen. Pinned at 320px it may still
  // wrap, by #1205's rule above.
  if (typeof row !== "number") continue;
  test(`${label}, the panel header's title and buttons sit on one line`, async ({ page }) => {
    const { header, names } = await headerOpened(page, row);
    const middle = (box: { y: number; height: number }) => box.y + box.height / 2;
    const title = middle(
      (await header.getByRole("heading", { name: "Ask Warden", exact: true }).boundingBox())!,
    );
    for (const name of names) {
      const button = (await header.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(Math.abs(middle(button) - title), name).toBeLessThanOrEqual(4);
    }
  });
}

test.describe("motion", () => {
  /** The element's animation, by name. */
  const animation = (page: Page, selector: string) =>
    page.locator(selector).evaluate((el) => getComputedStyle(el).animationName);

  test("the floating panel slides in, and the detail card fades in", async ({ page }) => {
    await openAt(page, 1024);
    await page.locator(".finding-card").first().click();
    expect(await animation(page, ".ask-warden.floating")).toBe("panel-slide-in");
    expect(await animation(page, ".detail-card")).toBe("detail-card-in");
  });

  test("with reduced motion, both appear without moving", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openAt(page, 1024);
    await page.locator(".finding-card").first().click();
    expect(await animation(page, ".ask-warden.floating")).toBe("none");
    expect(await animation(page, ".detail-card")).toBe("none");
  });
});

/**
 * Records that `person` has spent `usd` in total, as the server's own checks would (`person_spending`, outside Team
 * row-level security, #1710), as warden_app in the run's database.
 */
async function spentInTotal(person: Person, usd: string) {
  const { host, port, database } = e2eDatabase();
  const pool = createPool(
    createLogger(() => {}),
    { host, port, user: "warden_app", database, max: 1 },
  );
  try {
    await pool.query(
      `insert into person_spending (user_id, spent_usd) values ($1, $2)
       on conflict (user_id) do update set spent_usd = excluded.spent_usd`,
      [person.userId, usd],
    );
  } finally {
    await pool.end();
  }
}

test(
  "#1710: at her Total spending limit, Dahlia's Admin's question gets the thank-you line, and its Feedback link opens the Feedback form",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    // Dorothy: no other browser test makes a paid call for her, so her limit, reached here, stops none of theirs.
    await spentInTotal(DOROTHY, "0.50");
    await signIn(DOROTHY, DAHLIA);
    const { origin, headers } = await asAdmin(DAHLIA);
    const findings = (await (await fetch(`${origin}/api/findings`, { headers })).json()) as {
      findings: { id: string }[];
    };
    const target = findings.findings[0]!;
    expect(target).toBeDefined();
    const before = openRouterRequests().length;

    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto(`/findings?finding=${target.id}`);
    await conversationRead(page);
    const answer = await ask(page, `What is this? (${test.info().project.name})`);

    await expect(answer).toContainText(
      "Thank you for trying Warden. If you found this useful let us know.",
    );
    expect(openRouterRequests().length, "no paid call at the limit").toBe(before);
    await answer.getByRole("button", { name: "Feedback", exact: true }).click();
    // At 1024px the floating panel covers the dock, so it closes for the form.
    await expect(panel(page)).toBeHidden();
    const form = page.getByRole("form", { name: "Send Feedback" });
    await expect(form.getByRole("textbox", { name: "Your Feedback" })).toBeFocused();
  },
);
