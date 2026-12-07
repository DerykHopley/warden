// Story 4 in the detail card (docs/design.md: Detail card, Chat message, Accessibility floor): a Lead's decisions and a
// Member's Proposal end to end, the chat keeping its newest message in view, and the card's controls by keyboard, at
// phone size and without sideways scroll. Every test reads Bluebird, whose Findings no other browser test decides on, and puts back
// what it changed (each Finding's seeded Status, no Proposal left pending) even when it fails. The words, the bodies
// sent, who sees which button and each refusal are dashboard/test/DetailCard.test.tsx's.
import type { Locator, Page } from "@playwright/test";
import { expectRings, expectTargets } from "./a11y.ts";
import {
  BLUEBIRD,
  expect,
  LINUS,
  MARGARET,
  sessionToken,
  signingKey,
  test,
  type Person,
} from "./session.ts";

const panel = (page: Page) => page.getByRole("complementary", { name: "Ask Warden" });
const card = (page: Page) => panel(page).locator(".detail-card");

/** A Member's line in place of the Propose buttons while the Finding has a pending Proposal. */
const WAITING = "Waiting for a Lead or Admin to decide.";

/** A far Reopens on day, so every run's accept is in the future whatever the day. */
const UNTIL = "2099-01-15";

type FindingRow = { id: string; title: string; status: string };

/** Calls Warden's API as `person` in Bluebird, as the dashboard would. */
async function apiAs(baseURL: string | undefined, person: Person) {
  const origin = new URL(baseURL!).origin;
  const role = person === BLUEBIRD.admin ? "admin" : "member";
  const token = await sessionToken(await signingKey(), origin, person, BLUEBIRD, role);
  const call = (path: string, body?: unknown) =>
    fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const findings = async () =>
    ((await (await call("/api/findings")).json()) as { findings: FindingRow[] }).findings;
  return {
    call,
    async finding(titleStart: string, status = "open"): Promise<FindingRow> {
      const found = (await findings()).find(
        (f) => f.title.startsWith(titleStart) && f.status === status,
      );
      if (found === undefined) throw new Error(`no ${status} Finding "${titleStart}…" in Bluebird`);
      return found;
    },
    /** Puts the Open Finding `id` back as seeded (a Lead's calls): Open, and no Proposal of it left pending. */
    async restore(id: string) {
      const { proposals } = (await (await call("/api/proposals")).json()) as {
        proposals: { id: string; finding_id: string }[];
      };
      for (const proposal of proposals.filter((p) => p.finding_id === id)) {
        await call(`/api/proposals/${proposal.id}/reject`, { reason: "Put back after a test" });
      }
      if ((await findings()).find((f) => f.id === id)?.status !== "open") {
        await call(`/api/findings/${id}/reopen`, { reason: "Put back after a test" });
      }
    },
  };
}

/** Margaret asks for `id` to be marked a False positive, through the API. */
async function proposeAsMargaret(baseURL: string | undefined, id: string, reason: string) {
  const asked = await (
    await apiAs(baseURL, MARGARET)
  ).call(`/api/findings/${id}/proposals`, { decision: "mark_false_positive", reason });
  expect(asked.status).toBe(201);
}

/** The table row of the Finding `id`, by its short id: two demo Findings share a title. */
const rowById = (page: Page, id: string) =>
  page.locator(".findings-table tbody tr").filter({
    has: page.locator(".rule-id", { hasText: id.slice(0, 8) }),
  });

/** Opens Findings with every Status in the table, and focuses `finding` from its row. */
async function focus(page: Page, finding: FindingRow, width = 1600, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto("/findings?status=all");
  await rowById(page, finding.id).getByRole("button").click();
  await expect(card(page).getByRole("heading", { level: 3 })).toHaveText(finding.title);
}

test("story 4: Linus accepts and reopens a Finding; Margaret proposes a False positive on another, and Linus approves it", async ({
  page,
  signIn,
  baseURL,
}) => {
  const linus = await apiAs(baseURL, LINUS);
  const lodash = await linus.finding("lodash 4.17.20");
  const disk = await linus.finding("The disk isn't encrypted");
  const reason = "The laptop is a kiosk with nothing on it";
  try {
    await signIn(MARGARET, BLUEBIRD);
    await focus(page, disk);
    await card(page).getByRole("button", { name: "Propose False positive" }).click();
    const propose = card(page).getByRole("form", { name: "Propose False positive" });
    await propose.getByRole("textbox", { name: "Reason" }).fill(reason);
    await propose.getByRole("button", { name: "Propose" }).click();
    await expect(card(page).getByRole("status")).toHaveText(
      "Proposal sent. A Lead or an Admin decides.",
    );
    // One pending Proposal per Finding: hers waits, so no Propose buttons. The sent line says so, alone: one box.
    await expect(card(page).getByRole("button", { name: /^Propose/ })).toHaveCount(0);
    await expect(card(page).locator(".card-line")).toHaveCount(1);
    // Opened again, the waiting line stands in the Propose buttons' place.
    await focus(page, disk);
    await expect(card(page).getByText(WAITING)).toBeVisible();
    await expect(card(page).getByRole("button", { name: /^Propose/ })).toHaveCount(0);

    await signIn(LINUS, BLUEBIRD);
    await focus(page, lodash);
    const statusCell = rowById(page, lodash.id).locator("td").last();
    await card(page).getByRole("button", { name: "Accept" }).click();
    const accept = card(page).getByRole("form", { name: "Accept" });
    await accept
      .getByRole("textbox", { name: "Why accept this risk?" })
      .fill("Only a dev dependency");
    await accept.getByLabel("Reopens on").fill(UNTIL);
    await accept.getByRole("button", { name: "Accept" }).click();
    // The day as the browser says it, in its own locale: "Jan 15, 2099" in English.
    const untilDay = await page.evaluate(
      (day) => new Date(`${day}T12:00`).toLocaleDateString(undefined, { dateStyle: "medium" }),
      UNTIL,
    );
    await expect(card(page).getByRole("status")).toHaveText(`Accepted. Reopens on ${untilDay}.`);
    await expect(card(page).locator("time", { hasText: untilDay })).toBeVisible();
    await expect(card(page).locator(".detail-status")).toContainText("Accepted");
    await expect(statusCell).toHaveText("Accepted");

    await card(page).getByRole("button", { name: "Reopen" }).click();
    const reopen = card(page).getByRole("form", { name: "Reopen" });
    await reopen.getByRole("textbox", { name: "Reason" }).fill("The dev server ships it after all");
    await reopen.getByRole("button", { name: "Reopen" }).click();
    await expect(card(page).getByRole("status")).toHaveText("Reopened.");
    await expect(card(page).locator(".detail-status")).toContainText("Open");
    await expect(statusCell).toHaveText("Open");

    const { history } = (await (await linus.call(`/api/findings/${lodash.id}/history`)).json()) as {
      history: { status_after: string; cause: unknown; reason: string }[];
    };
    expect(history.slice(-2)).toEqual([
      expect.objectContaining({
        status_after: "accepted",
        cause: { kind: "person", id: LINUS.userId },
        reason: "Only a dev dependency",
      }),
      expect.objectContaining({
        status_after: "open",
        cause: { kind: "person", id: LINUS.userId },
        reason: "The dev server ships it after all",
      }),
    ]);

    await rowById(page, disk.id).getByRole("button").click();
    const hers = card(page).getByRole("listitem").filter({ hasText: reason });
    await expect(hers).toContainText("Asked by Margaret Hamilton");
    await hers.getByRole("button", { name: "Approve" }).click();
    await expect(card(page).getByRole("status")).toHaveText("Proposal approved.");
    await expect(hers).toHaveCount(0);
    await expect(card(page).locator(".detail-status")).toContainText("False positive");

    // Nothing waits on the Finding now: reopened, Margaret's card has her Propose buttons again and no line.
    // (A False positive card shows neither, so it is reopened first to make the check mean something.)
    await linus.restore(disk.id);
    await signIn(MARGARET, BLUEBIRD);
    await focus(page, disk);
    await expect(card(page).getByRole("button", { name: "Propose False positive" })).toBeVisible();
    await expect(card(page).getByText(WAITING)).toHaveCount(0);
  } finally {
    await linus.restore(lodash.id);
    await linus.restore(disk.id);
  }
});

test("with a detail card showing at 1600 by 600px, each send keeps Warden's newest reply in view", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(LINUS, BLUEBIRD);
  const target = await (await apiAs(baseURL, LINUS)).finding("lodash 4.17.20");
  await focus(page, target, 1600, 600);
  const body = panel(page).locator(".panel-body");
  const replies = panel(page).locator('.chat-message[data-from="warden"]');
  // Linus's latest conversation comes back first (story 6): this test's replies are those after it.
  await expect(panel(page).getByRole("list", { name: "Messages" })).toHaveAttribute(
    "aria-busy",
    "false",
  );
  const earlier = await replies.count();

  for (let sent = 1; sent <= 3; sent++) {
    await panel(page).getByRole("textbox", { name: "Message" }).fill(`What now? (${sent})`);
    await panel(page).getByRole("button", { name: "Send" }).click();
    await expect(replies).toHaveCount(earlier + sent);
    // One question at a time: Send waits for the answer (the OpenRouter fake's stream) to end.
    await expect(replies.last()).toHaveAttribute("aria-busy", "false");
    // The card and the chat outgrow the panel, so the body scrolls: the test means something.
    expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const reply = (await replies.last().boundingBox())!;
    const box = (await body.boundingBox())!;
    expect(reply.y).toBeGreaterThanOrEqual(box.y);
    expect(reply.y + reply.height).toBeLessThanOrEqual(box.y + box.height);
  }
});

test("a slow double click on Approve sends one approve, and its second click does nothing (#643)", async ({
  page,
  signIn,
  baseURL,
}) => {
  const linus = await apiAs(baseURL, LINUS);
  const target = await linus.finding("@aws-sdk/client-cognito-identity");
  const reason = "Asked so a double click has a Proposal to approve";
  let answerProposals = () => {};
  try {
    await proposeAsMargaret(baseURL, target.id, reason);
    await signIn(LINUS, BLUEBIRD);
    await focus(page, target);
    const c = card(page);
    const item = c.getByRole("listitem").filter({ hasText: reason });
    const approve = item.getByRole("button", { name: "Approve" });
    // The Proposals' refresh answers late, as on a loaded runner: until the second click is in, Approve stays, enabled.
    const proposalsHeld = new Promise<void>((resolve) => (answerProposals = resolve));
    await page.route("**/api/proposals", async (route) => {
      await proposalsHeld;
      await route.continue();
    });
    // The first click's approve answers at once, so Approve is enabled again before the second click: Linus approves
    // through the API now, and the browser's approve gets that answer. A second approve goes to Warden.
    const { proposals } = (await (await linus.call("/api/proposals")).json()) as {
      proposals: { id: string; finding_id: string }[];
    };
    const proposal = proposals.find((p) => p.finding_id === target.id)!;
    const approved = await linus.call(`/api/proposals/${proposal.id}/approve`, {});
    expect(approved.status).toBe(200);
    const answer = await approved.text();
    await page.route(
      "**/api/proposals/*/approve",
      (route) => route.fulfill({ status: 200, contentType: "application/json", body: answer }),
      { times: 1 },
    );
    const approves: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/approve")) {
        approves.push(request.url());
      }
    });
    // Each click that reaches Approve, by its detail: a disabled button gets none, so [1, 2] says the second click
    // landed on Approve while it could act, and the test can't pass on a swallowed click.
    await approve.evaluate((button: HTMLElement) => {
      const details: number[] = [];
      (window as unknown as { approveClicks: number[] }).approveClicks = details;
      button.addEventListener("click", (event) => details.push(event.detail), { capture: true });
    });

    // The double click's two halves, the second after the first's approve is answered. The Done line that answer adds
    // above the Proposal moves Approve, as the panel's scroll follows focus to the line, by an amount each browser
    // differs on (#694: Firefox moved it off a pointer that stayed put, Chromium didn't), so the second half is aimed
    // at Approve where it is now: the pointer is on it, as in #643.
    await approve.click({ delay: 150 });
    await expect(c.getByRole("status")).toHaveText("Proposal approved.");
    // Busy until the Proposals' refresh lands (#687), as `aria-disabled`: a click still reaches it.
    await expect(approve).not.toHaveAttribute("disabled");
    await approve.hover();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    answerProposals();
    await expect(item).toHaveCount(0);
    expect(
      await page.evaluate(() => (window as unknown as { approveClicks: number[] }).approveClicks),
    ).toEqual([1, 2]);
    // The second click sent nothing and opened nothing: no refusal line, no form, and the card still shows this Finding.
    await expect(c.getByRole("alert")).toHaveCount(0);
    await expect(c.getByRole("form")).toHaveCount(0);
    await expect(c.getByRole("heading", { level: 3 })).toHaveText(target.title);
    expect(approves).toHaveLength(1);
  } finally {
    answerProposals();
    await linus.restore(target.id);
  }
});

/**
 * Holds the page's GET of `path` (`/api/proposals`, `/api/findings`) from now until `release`: the refresh a card's call
 * asks for answers late, as on a slow connection.
 */
async function holdRefresh(page: Page, path: string) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() === "GET") await held;
    await route.fallback();
  });
  return release;
}

/** The POSTs the page sends from now whose path ends in `ending` ("/approve", "/reject", "/false-positive"). */
function postsEndingIn(page: Page, ending: string): string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith(ending)) {
      sent.push(request.url());
    }
  });
  return sent;
}

test.describe("once a call is answered, until the refresh it asked for lands (#687)", () => {
  // A second, separate click (not the rest of a double click, #643) in the gap. The buttons are busy then
  // (`aria-disabled`, or disabled for another call's), so Playwright's click waits on them: `force` clicks where they
  // are, as a person would.
  for (const first of ["Approve", "Reject"] as const) {
    test(`after ${first}, a second click on Approve or Reject sends nothing, and the done line stays`, async ({
      page,
      signIn,
      baseURL,
    }) => {
      const linus = await apiAs(baseURL, LINUS);
      const target = await linus.finding("@aws-sdk/client-cognito-identity");
      const reason = `Asked so a second click after ${first} has a Proposal to land on`;
      let release = () => {};
      try {
        await proposeAsMargaret(baseURL, target.id, reason);
        await signIn(LINUS, BLUEBIRD);
        await focus(page, target);
        const c = card(page);
        const item = c.getByRole("listitem").filter({ hasText: reason });
        const approves = postsEndingIn(page, "/approve");
        const rejects = postsEndingIn(page, "/reject");
        release = await holdRefresh(page, "/api/proposals");

        let done: string;
        if (first === "Approve") {
          await item.getByRole("button", { name: "Approve" }).click();
          done = "Proposal approved.";
        } else {
          await item.getByRole("button", { name: "Reject" }).click();
          const form = c.getByRole("form", { name: "Reject" });
          await form.getByRole("textbox", { name: "Reason" }).fill("Not a test fixture after all");
          await form.getByRole("button", { name: "Reject" }).click();
          done = "Proposal rejected.";
        }
        await expect(c.getByRole("status")).toHaveText(done);
        // The Proposal still shows: its refresh is held.
        await expect(item).toHaveCount(1);
        await item.getByRole("button", { name: "Approve" }).click({ force: true });
        await item.getByRole("button", { name: "Reject" }).click({ force: true });
        await expect(c.getByRole("form")).toHaveCount(0);
        await expect(c.getByRole("status")).toHaveText(done);

        release();
        await expect(item).toHaveCount(0);
        await expect(c.getByRole("status")).toHaveText(done);
        await expect(c.getByRole("alert")).toHaveCount(0);
        expect(approves).toHaveLength(first === "Approve" ? 1 : 0);
        expect(rejects).toHaveLength(first === "Reject" ? 1 : 0);
      } finally {
        release();
        await linus.restore(target.id);
      }
    });
  }

  test("after a decision, a second click on a decision button opens and sends nothing, and the done line stays", async ({
    page,
    signIn,
    baseURL,
  }) => {
    const linus = await apiAs(baseURL, LINUS);
    const target = await linus.finding("lodash 4.17.20");
    let releaseFindings = () => {};
    let releaseProposals = () => {};
    try {
      await signIn(LINUS, BLUEBIRD);
      await focus(page, target);
      const c = card(page);
      const decided = postsEndingIn(page, "/false-positive");
      releaseFindings = await holdRefresh(page, "/api/findings");
      releaseProposals = await holdRefresh(page, "/api/proposals");

      await c.getByRole("button", { name: "Mark False positive" }).click();
      const form = c.getByRole("form", { name: "Mark False positive" });
      await form
        .getByRole("textbox", { name: "Reason" })
        .fill("A fixture's lockfile, never shipped");
      await form.getByRole("button", { name: "Mark False positive" }).click();
      await expect(c.getByRole("status")).toHaveText("Marked a False positive.");
      // The card still shows the Finding as it was, Open, with its decisions: the list's refresh is held.
      await expect(c.locator(".detail-status")).toContainText("Open");
      for (const decision of ["Mark False positive", "Accept"]) {
        await c.getByRole("button", { name: decision }).click({ force: true });
        await expect(c.getByRole("form")).toHaveCount(0);
        await expect(c.getByRole("status")).toHaveText("Marked a False positive.");
      }

      releaseFindings();
      releaseProposals();
      await expect(c.locator(".detail-status")).toContainText("False positive");
      await expect(c.getByRole("button", { name: "Reopen" })).toBeEnabled();
      await expect(c.getByRole("status")).toHaveText("Marked a False positive.");
      await expect(c.getByRole("alert")).toHaveCount(0);
      expect(decided).toHaveLength(1);
    } finally {
      releaseFindings();
      releaseProposals();
      await linus.restore(target.id);
    }
  });
});

/** Presses Tab until `target` has focus, at most 80 times: the keyboard reaches it. */
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 80; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

/** Tab reaches each of `targets` in turn, and each shows a focus ring. */
async function reachEach(page: Page, targets: Locator[]) {
  for (const target of targets) {
    await tabTo(page, target);
    await expectRings(page, [target]);
  }
}

test.describe("the keyboard", () => {
  test("reaches a Lead's decision buttons, the Accept form's fields, submit and Cancel, and Approve and Reject, each with a focus ring", async ({
    page,
    signIn,
    baseURL,
  }) => {
    const linus = await apiAs(baseURL, LINUS);
    const target = await linus.finding("@aws-sdk/client-cognito-identity");
    const reason = "Asked so the keyboard has a Proposal to reach";
    try {
      await proposeAsMargaret(baseURL, target.id, reason);
      await signIn(LINUS, BLUEBIRD);
      await focus(page, target);
      const c = card(page);
      await reachEach(page, [
        c.getByRole("button", { name: "Accept" }),
        c.getByRole("button", { name: "Mark False positive" }),
      ]);

      await c.getByRole("button", { name: "Accept" }).click();
      const form = c.getByRole("form", { name: "Accept" });
      await form
        .getByRole("textbox", { name: "Why accept this risk?" })
        .fill("Checked by keyboard");
      await form.getByLabel("Reopens on").fill(UNTIL);
      // Tab on from the card's ✕, just before the form: past the page's end, Firefox leaves the page, not wraps.
      await c.getByRole("button", { name: "Clear the focus" }).focus();
      await reachEach(page, [
        form.getByRole("textbox", { name: "Why accept this risk?" }),
        // The ring is read off the date input itself. In WebKit the keyboard focuses its inner fields, so the input
        // never matches :focus-visible; styles.css rings it through :focus-within, which this reads (failed in WebKit
        // before that rule, run 45488827212).
        form.getByLabel("Reopens on"),
        form.getByRole("button", { name: "Accept" }),
        form.getByRole("button", { name: "Cancel" }),
      ]);

      await form.getByRole("button", { name: "Cancel" }).click();
      const item = c.getByRole("listitem").filter({ hasText: reason });
      await reachEach(page, [
        item.getByRole("button", { name: "Approve" }),
        item.getByRole("button", { name: "Reject" }),
      ]);
    } finally {
      await linus.restore(target.id);
    }
  });

  test("reaches Mark moved's candidate and Cancel, each with a focus ring", async ({
    page,
    signIn,
    baseURL,
  }) => {
    const target = await (
      await apiAs(baseURL, LINUS)
    ).finding("The agent can read .env files", "fixed");
    await signIn(LINUS, BLUEBIRD);
    await focus(page, target);
    await reachEach(page, [card(page).getByRole("button", { name: "Mark moved" })]);
    await card(page).getByRole("button", { name: "Mark moved" }).click();
    const form = card(page).getByRole("form", { name: "Mark moved" });
    await reachEach(page, [form.getByRole("radio"), form.getByRole("button", { name: "Cancel" })]);
  });
});

test.describe("at 390px", () => {
  test("a Lead's controls, the Accept form's and a Proposal's are each at least 44 by 44px", async ({
    page,
    signIn,
    baseURL,
  }) => {
    const linus = await apiAs(baseURL, LINUS);
    const target = await linus.finding("@aws-sdk/client-cognito-identity");
    const reason = "Asked so a phone has a Proposal to measure";
    try {
      await proposeAsMargaret(baseURL, target.id, reason);
      await signIn(LINUS, BLUEBIRD);
      await focus(page, target, 390, 844);
      const c = card(page);
      const item = c.getByRole("listitem").filter({ hasText: reason });
      await expectTargets([
        c.getByRole("button", { name: "Accept" }),
        c.getByRole("button", { name: "Mark False positive" }),
        item.getByRole("button", { name: "Approve" }),
        item.getByRole("button", { name: "Reject" }),
      ]);

      await c.getByRole("button", { name: "Accept" }).click();
      const form = c.getByRole("form", { name: "Accept" });
      await expectTargets([
        form.getByRole("textbox", { name: "Why accept this risk?" }),
        form.getByLabel("Reopens on"),
        form.getByRole("button", { name: "Accept" }),
        form.getByRole("button", { name: "Cancel" }),
      ]);
    } finally {
      await linus.restore(target.id);
    }
  });

  test("Mark moved's candidate is a 44px-high target", async ({ page, signIn, baseURL }) => {
    const target = await (
      await apiAs(baseURL, LINUS)
    ).finding("The agent can read .env files", "fixed");
    await signIn(LINUS, BLUEBIRD);
    await focus(page, target, 390, 844);
    await card(page).getByRole("button", { name: "Mark moved" }).click();
    const form = card(page).getByRole("form", { name: "Mark moved" });
    // The radio's target is its whole row: the label it sits in.
    await expectTargets([form.locator("label.candidate")]);
  });
});

for (const width of [390, 1024, 1600]) {
  test(`with the Accept form open at ${width}px, nothing scrolls sideways`, async ({
    page,
    signIn,
    baseURL,
  }) => {
    const target = await (await apiAs(baseURL, LINUS)).finding("lodash 4.17.20");
    await signIn(LINUS, BLUEBIRD);
    await focus(page, target, width, 844);
    await card(page).getByRole("button", { name: "Accept" }).click();
    await expect(card(page).getByRole("form", { name: "Accept" })).toBeVisible();

    for (const selector of ["html", ".panel-body"]) {
      const { scroll, client } = await page
        .locator(selector)
        .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(scroll, selector).toBeLessThanOrEqual(client);
    }
  });
}
