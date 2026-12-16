// The Ask Warden panel in the app shell (story 9, story 3): its closed button, the Findings page opening it with the
// detail card, the card's pending Proposals from GET /api/proposals, clearing the focus, the context line, the
// chat (an answer streamed in, its ends and refusals, no Finding in focus), the person's stored choice, Esc, the divider's keys and an Organization switch. The whole App
// renders, Clerk and Warden's server faked; jsdom's window is 1024px wide, where the panel starts closed. Its starting
// state by width is tested below the UI (panel.test.ts); its layout, motion and drag in the browser (e2e/).
import {
  act,
  createEvent,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PendingProposal } from "@warden/contracts";
import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { App } from "../src/App.tsx";
import { useAskWardenChat } from "../src/AskWardenPanel.tsx";
import { controlDetail, overviewBody } from "./audit-fixture.ts";
import {
  answerStream,
  callsTo,
  deferred,
  fetchMock,
  json,
  meIn,
  noContent,
  serve,
  TEAM_NOT_CREATED,
  type Routes,
} from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";
import { demoFindings, ID, TEAM } from "./findings-fixture.ts";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = "sess_1";
  clerk.auth.orgId = TEAM;
  clerk.orgNames = { [TEAM]: "Acme" };
  clerk.memberships = [
    {
      publicUserData: {
        userId: "user_grace",
        firstName: "Grace",
        lastName: "Hopper",
        identifier: "grace@acme.test",
      },
    },
  ];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const pending = (fields: Partial<PendingProposal> = {}): PendingProposal => ({
  id: "p-1",
  finding_id: ID.lodash,
  decision: "mark_false_positive",
  reason: "Only a dev dependency",
  until: null,
  requested_by: { kind: "person", id: "user_grace" },
  requested_at: "2026-11-24T12:30:00Z",
  state: "pending",
  decided_by: null,
  decided_at: null,
  decided_reason: null,
  stale: false,
  ...fields,
});

const proposalsAnswer = (proposals: PendingProposal[] = [pending()], team = TEAM) =>
  json(200, { team, proposals });

/**
 * Opens `url` as a Member of TEAM, with the demo Findings, the pending Proposals and no earlier conversation answering
 * unless `routes` says.
 */
function open(url = "/findings", routes: Routes = {}) {
  window.history.replaceState(null, "", url);
  serve({
    me: meIn(TEAM, "member", { userId: "user_grace" }),
    findings: () => json(200, { team: TEAM, findings: demoFindings }),
    members: () => json(200, { members: [] }),
    proposals: () => proposalsAnswer(),
    chatConversation: () => json(200, { team: TEAM, turns: [] }),
    ...routes,
  });
  return render(<App />);
}

const panel = () => screen.getByRole("complementary", { name: "Ask Warden" });
const queryPanel = () => screen.queryByRole("complementary", { name: "Ask Warden" });
const askWardenButton = (name: string | RegExp = /^Ask Warden/) =>
  screen.getByRole("button", { name });
/** The detail card: the panel's first region (its Proposals section is a region inside it). */
const card = () => within(panel()).getAllByRole("region")[0]!;
const queryCard = () => within(panel()).queryAllByRole("region")[0] ?? null;
/** The "Start here" card holding `title`, once the page shows the cards. */
async function cardOf(title: string) {
  const cards = within(await screen.findByRole("list", { name: "Start here" })).getAllByRole(
    "button",
  );
  const found = cards.find((c) => within(c).queryByText(title) !== null);
  if (found === undefined) throw new Error(`no card for ${title}`);
  return found;
}
const address = () => location.pathname + location.search;

async function send(text: string) {
  const input = within(panel()).getByRole("textbox", { name: "Message" });
  await userEvent.clear(input);
  if (text !== "") await userEvent.type(input, text);
  await userEvent.click(within(panel()).getByRole("button", { name: "Send" }));
}

const STORED = "warden.askWardenPanel";
const stored = () => JSON.parse(localStorage.getItem(STORED) ?? "null") as unknown;

/** Renders at `width` (jsdom's window is 1024px otherwise), and puts it back after. */
function atWidth(width: number) {
  window.innerWidth = width;
  onTestFinished(() => {
    window.innerWidth = 1024;
  });
}

describe("the person's choice", () => {
  it("is stored when they open the panel themselves, and not when selecting a Finding opens it", async () => {
    open();
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    expect(panel()).toHaveAttribute("data-shown", "floating");
    expect(stored()).toBeNull();

    await userEvent.click(within(panel()).getByRole("button", { name: "Close Ask Warden" }));
    await userEvent.click(askWardenButton());
    expect(stored()).toEqual({ mode: "floating", width: 400 });
  });
});

describe("Esc", () => {
  it("closes a floating panel and puts focus back on its button", async () => {
    open();
    await screen.findByRole("table");
    await userEvent.click(askWardenButton());

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    expect(queryPanel()).not.toBeInTheDocument();
    expect(askWardenButton()).toHaveFocus();
  });

  it("in an open form's field closes only the form, keeps the panel open, and puts focus on the form's opener", async () => {
    // No Proposal pending on lodash: one would put the waiting line in the Propose buttons' place.
    open("/findings", { proposals: () => proposalsAnswer([]) });
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    // A Member's Propose buttons wait for the Proposals to load.
    await userEvent.click(
      await within(card()).findByRole("button", { name: "Propose False positive" }),
    );
    const form = within(card()).getByRole("form", { name: "Propose False positive" });
    await userEvent.type(within(form).getByRole("textbox", { name: "Reason" }), "A fixture");

    await userEvent.keyboard("{Escape}");

    expect(within(card()).queryByRole("form")).not.toBeInTheDocument();
    expect(panel()).toHaveAttribute("data-shown", "floating");
    expect(within(card()).getByRole("button", { name: "Propose False positive" })).toHaveFocus();
  });

  it.each([
    ["while an input method composes", { key: "Escape", isComposing: true }],
    ["that something else already handled", { key: "Escape" }],
  ])("leaves the panel open for an Esc %s", async (why, init) => {
    open();
    await screen.findByRole("table");
    await userEvent.click(askWardenButton());
    const event = createEvent.keyDown(document.activeElement!, init);
    if (why.startsWith("that")) event.preventDefault();

    fireEvent(document.activeElement!, event);

    expect(panel()).toHaveAttribute("data-shown", "floating");
  });
});

describe("the divider", () => {
  const divider = () => within(panel()).getByRole("separator", { name: "Resize Ask Warden" });

  it("→ narrows and ← widens the pinned panel by 24px, within 320 to 680px, and says its width", async () => {
    atWidth(1400);
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 400 }));
    open();
    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(divider()).toHaveAttribute("aria-valuenow", "400");
    expect(divider()).toHaveAttribute("tabindex", "0");

    fireEvent.keyDown(divider(), { key: "ArrowRight" });
    expect(divider()).toHaveAttribute("aria-valuenow", "376");
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    expect(divider()).toHaveAttribute("aria-valuenow", "424");
    // The app's frame holds the width, so the page column and the panel read one value (spec #1448, story 10).
    const frame = panel().closest<HTMLElement>(".app-frame")!;
    expect(frame.style.getPropertyValue("--panel-width")).toBe("424px");
    expect(stored()).toEqual({ mode: "pinned", width: 424 });

    for (let i = 0; i < 20; i++) fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    expect(divider()).toHaveAttribute("aria-valuenow", "680");
    for (let i = 0; i < 20; i++) fireEvent.keyDown(divider(), { key: "ArrowRight" });
    expect(divider()).toHaveAttribute("aria-valuenow", "320");
  });

  it("says the width that shows, capped so the page column keeps 390px, and its cap as the most; the stored width stays (#1503)", async () => {
    atWidth(1100);
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 680 }));
    open();
    await screen.findByRole("complementary", { name: "Ask Warden" });
    // 1100px less the 248px sidebar and a 390px column.
    expect(divider()).toHaveAttribute("aria-valuenow", "462");
    expect(divider()).toHaveAttribute("aria-valuemax", "462");
    expect(divider()).toHaveAttribute("aria-valuemin", "320");
    const frame = panel().closest<HTMLElement>(".app-frame")!;
    expect(frame.style.getPropertyValue("--panel-width")).toBe("462px");
    expect(localStorage.getItem(STORED)).toBe(JSON.stringify({ mode: "pinned", width: 680 }));

    // Widened, the stored width shows again, with no new choice.
    act(() => {
      window.innerWidth = 1600;
      window.dispatchEvent(new Event("resize"));
    });
    expect(divider()).toHaveAttribute("aria-valuenow", "680");
    expect(divider()).toHaveAttribute("aria-valuemax", "680");
    expect(frame.style.getPropertyValue("--panel-width")).toBe("680px");

    // Back at 1100px, → steps from the width that shows.
    act(() => {
      window.innerWidth = 1100;
      window.dispatchEvent(new Event("resize"));
    });
    fireEvent.keyDown(divider(), { key: "ArrowRight" });
    expect(divider()).toHaveAttribute("aria-valuenow", "438");
    expect(stored()).toEqual({ mode: "pinned", width: 438 });
  });

  it("at its cap, ← changes nothing: the stored width stays and shows again in a wider window (#1503)", async () => {
    atWidth(1100);
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 680 }));
    open();
    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(divider()).toHaveAttribute("aria-valuenow", "462");

    fireEvent.keyDown(divider(), { key: "ArrowLeft" });

    expect(divider()).toHaveAttribute("aria-valuenow", "462");
    expect(stored()).toEqual({ mode: "pinned", width: 680 });
    act(() => {
      window.innerWidth = 1600;
      window.dispatchEvent(new Event("resize"));
    });
    expect(divider()).toHaveAttribute("aria-valuenow", "680");
  });

  it("below its cap, ← widens only up to the cap (#1503)", async () => {
    atWidth(1100);
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 450 }));
    open();
    await screen.findByRole("complementary", { name: "Ask Warden" });

    fireEvent.keyDown(divider(), { key: "ArrowLeft" });

    expect(divider()).toHaveAttribute("aria-valuenow", "462");
    expect(stored()).toEqual({ mode: "pinned", width: 462 });
  });

  it("leaves a 390px column in the document's width, the window's less a classic scroll bar (#1503)", async () => {
    atWidth(1100);
    // jsdom lays nothing out: the document's width is set by hand, a 15px scroll bar inside the window.
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 1085,
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document.documentElement, "clientWidth");
    });
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 680 }));
    open();
    await screen.findByRole("complementary", { name: "Ask Warden" });

    // 1085px less the 248px sidebar and a 390px column.
    expect(divider()).toHaveAttribute("aria-valuenow", "447");
    expect(divider()).toHaveAttribute("aria-valuemax", "447");
    const frame = panel().closest<HTMLElement>(".app-frame")!;
    expect(frame.style.getPropertyValue("--panel-width")).toBe("447px");
  });
});

describe("an Organization switch", () => {
  it("never paints the last Team's focused Finding in the detail card", async () => {
    const { rerender } = open();
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent("lodash 4.17.20");

    // Every detail card title painted from here on.
    const painted: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const title of node.querySelectorAll(".detail-card h3")) {
            painted.push(title.textContent ?? "");
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    clerk.auth.orgId = "org_b";
    clerk.orgNames.org_b = "Bluebird";
    const bluebird = demoFindings.map((f) => ({ ...f, id: `b-${f.id}`, team: "org_b" }));
    serve({
      me: meIn("org_b", "member", { userId: "user_grace" }),
      findings: () => json(200, { team: "org_b", findings: bluebird }),
      proposals: () => proposalsAnswer([], "org_b"),
    });
    rerender(<App />);
    await screen.findByText("Bluebird");
    await screen.findByRole("table");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(painted).toEqual([]);
    expect(queryCard()).not.toBeInTheDocument();
  });
});

describe("selecting a Finding", () => {
  it.each([
    ["a card", () => cardOf("lodash 4.17.20 has a known vulnerability")],
    [
      "a row",
      async () =>
        within(await screen.findByRole("table")).getByRole("button", {
          name: /^lodash 4\.17\.20/,
        }),
    ],
  ])(
    "by %s, with the panel closed, opens it floating with that Finding's detail card",
    async (_what, target) => {
      open();
      await userEvent.click(await target());

      expect(panel()).toHaveAttribute("data-shown", "floating");
      expect(
        within(card()).getByRole("heading", { name: "lodash 4.17.20 has a known vulnerability" }),
      ).toBeInTheDocument();
    },
  );

  it("by a link that names it, opens the panel floating with its detail card, not stored: after a close, a load without the link starts at the width default", async () => {
    const { unmount } = open(`/findings?finding=${ID.lodash}`);
    expect(await screen.findByRole("complementary", { name: "Ask Warden" })).toHaveAttribute(
      "data-shown",
      "floating",
    );
    expect(
      within(card()).getByRole("heading", { name: "lodash 4.17.20 has a known vulnerability" }),
    ).toBeInTheDocument();
    expect(stored()).toBeNull();

    await userEvent.click(within(panel()).getByRole("button", { name: "Close Ask Warden" }));
    unmount();
    open("/findings");
    await screen.findByRole("table");

    // 1024px: the width default is closed.
    expect(queryPanel()).not.toBeInTheDocument();
    expect(askWardenButton()).toBeInTheDocument();
  });

  it("leaves a pinned panel pinned", async () => {
    localStorage.setItem(STORED, JSON.stringify({ mode: "pinned", width: 400 }));
    atWidth(1400);
    open();
    expect(await screen.findByRole("complementary", { name: "Ask Warden" })).toHaveAttribute(
      "data-shown",
      "pinned",
    );
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    expect(panel()).toHaveAttribute("data-shown", "pinned");
  });
});

// What the card shows of the list (each field, the focused Finding's only, stale, failures) is DetailCard.test.tsx's;
// here, how the panel asks for it and hands it over.
describe("the detail card's Proposals, from GET /api/proposals", () => {
  it("shows the server's Proposal for the focused Finding", async () => {
    open();
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));

    const list = await within(card()).findByRole("list", { name: "Pending Proposals" });
    expect(list).toHaveTextContent("Only a dev dependency");
    // The shell hands the card the session's userId, so the signed-in person's own Proposal reads "you".
    expect(list).toHaveTextContent("Asked by you");
  });

  it("asks when the card first shows, with the session token, and again for each Finding focused after", async () => {
    open();
    await screen.findByRole("table");
    expect(callsTo("/api/proposals")).toHaveLength(0);

    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    await within(card()).findByRole("list", { name: "Pending Proposals" });
    expect(callsTo("/api/proposals")).toEqual([
      ["/api/proposals", { method: "GET", headers: { Authorization: "Bearer session-token" } }],
    ]);

    await userEvent.click(await cardOf("A live Stripe secret key is committed"));
    await within(card()).findByRole("heading", { name: "A live Stripe secret key is committed" });
    await vi.waitFor(() => expect(callsTo("/api/proposals")).toHaveLength(2));
  });

  it("after Couldn't load Proposals, Retry asks again and shows the list", async () => {
    const answers = [json(503, { error: "Down" }), proposalsAnswer()];
    open("/findings", { proposals: () => answers.shift() ?? proposalsAnswer() });
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    await within(card()).findByText("Couldn't load Proposals");

    // The Proposals' own Retry: a Patch Finding's card has the Patch section's too, named apart.
    await userEvent.click(within(card()).getByRole("button", { name: "Retry Proposals" }));

    expect(
      await within(card()).findByRole("list", { name: "Pending Proposals" }),
    ).toHaveTextContent("Only a dev dependency");
    expect(within(card()).queryByText("Couldn't load Proposals")).not.toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    [
      "isn't answering",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    ["answers 403", () => json(403, { error: "Choose a Team first" })],
    [
      "answers 409",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        }),
    ],
    ["answers a body that doesn't parse", () => json(200, { team: TEAM, proposals: [{}] })],
  ])(
    "when the server %s, says Couldn't load Proposals and keeps the Finding's fields",
    async (_why, answer) => {
      open("/findings", { proposals: answer });
      await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));

      expect(await within(card()).findByText("Couldn't load Proposals")).toBeInTheDocument();
      expect(
        within(card()).getByRole("heading", { name: "lodash 4.17.20 has a known vulnerability" }),
      ).toBeInTheDocument();
      expect(within(card()).getByText("Evidence")).toBeInTheDocument();
    },
  );

  it("signs out when the server says the session has ended", async () => {
    open("/findings", { proposals: () => json(401, { error: "Not signed in" }) });
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));
    await vi.waitFor(() => expect(clerk.auth.signOut).toHaveBeenCalled());
  });

  it("asks again when the answer is about another Team, and never shows it", async () => {
    const answers = [
      proposalsAnswer([pending({ reason: "Bluebird's Proposal" })], "org_b"),
      proposalsAnswer([pending({ reason: "Acme's Proposal" })]),
    ];
    open("/findings", { proposals: () => answers.shift() ?? proposalsAnswer() });
    await userEvent.click(await cardOf("lodash 4.17.20 has a known vulnerability"));

    expect(
      await within(card()).findByText("Acme's Proposal", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Bluebird's Proposal")).not.toBeInTheDocument();
    expect(callsTo("/api/proposals")).toHaveLength(2);
  });
});

// Each decision's call, words and refusals are DetailCard.test.tsx's; here, that the shell hands the card the Role and
// that a decision reaches the Findings page.
describe("a Lead's decision in the detail card", () => {
  it("after an accept, the page's table and the card read Accepted without a reload", async () => {
    const lodash = demoFindings.find((f) => f.id === ID.lodash)!;
    const accepted = { ...lodash, status: "accepted", accepted_reason: "Only a dev dependency" };
    const answers = [
      demoFindings,
      demoFindings.map((f) =>
        f.id === ID.lodash ? { ...accepted, accepted_until: "2027-01-15T00:00:00.000Z" } : f,
      ),
    ];
    open("/findings?status=all", {
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      findings: () =>
        json(200, { team: TEAM, findings: answers.length > 1 ? answers.shift() : answers[0] }),
      findingAction: () =>
        json(
          200,
          answers[0]!.find((f) => f.id === ID.lodash),
        ),
    });
    const row = within(await screen.findByRole("table")).getByRole("button", {
      name: /^lodash 4\.17\.20/,
    });
    await userEvent.click(row);

    await userEvent.click(within(card()).getByRole("button", { name: "Accept" }));
    const form = within(within(card()).getByRole("form", { name: "Accept" }));
    await userEvent.type(
      form.getByRole("textbox", { name: "Why accept this risk?" }),
      "Only a dev dependency",
    );
    fireEvent.change(form.getByLabelText("Reopens on"), { target: { value: "2099-01-15" } });
    await userEvent.click(form.getByRole("button", { name: "Accept" }));

    expect(await within(card()).findByRole("status")).toHaveTextContent(/^Accepted\. Reopens on /);
    await vi.waitFor(() => expect(callsTo("/api/findings")).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        within(card()).getByText("Accepted", { selector: ".detail-status span" }),
      ).toBeInTheDocument(),
    );
    expect(row.closest("tr")).toHaveTextContent(/Accepted$/);
  });
});

describe("a decision on a Finding the Team no longer has", () => {
  it("says so on the page, where it outlives the card, and the floating panel over the page closes (#452)", async () => {
    const answers = [demoFindings, demoFindings.filter((f) => f.id !== ID.lodash)];
    open("/findings?status=all", {
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      findings: () =>
        json(200, { team: TEAM, findings: answers.length > 1 ? answers.shift() : answers[0] }),
      findingAction: () => json(404, { error: "No such Finding" }),
    });
    await userEvent.click(
      within(await screen.findByRole("table")).getByRole("button", { name: /^lodash 4\.17\.20/ }),
    );
    await userEvent.click(within(card()).getByRole("button", { name: "Mark False positive" }));
    const form = within(within(card()).getByRole("form", { name: "Mark False positive" }));
    await userEvent.type(form.getByRole("textbox", { name: "Reason" }), "A test fixture");
    await userEvent.click(form.getByRole("button", { name: "Mark False positive" }));

    await vi.waitFor(() => expect(queryPanel()).toBeNull());
    const notice = within(screen.getByRole("main")).getByRole("alert");
    expect(notice).toHaveTextContent("This Finding is no longer in your Team.");
    await vi.waitFor(() => expect(address()).toBe("/findings?status=all"));
  });
});

describe("the card's ✕", () => {
  it("removes finding= from the URL, the selection's aria-current and the card, and leaves the panel open", async () => {
    open(`/findings?severity=high`);
    const target = await cardOf("lodash 4.17.20 has a known vulnerability");
    await userEvent.click(target);
    expect(address()).toBe(`/findings?severity=high&finding=${ID.lodash}`);
    const entries = history.length;

    await userEvent.click(within(card()).getByRole("button", { name: "Clear the focus" }));

    expect(address()).toBe("/findings?severity=high");
    expect(history.length).toBe(entries);
    expect(target).not.toHaveAttribute("aria-current");
    expect(queryCard()).not.toBeInTheDocument();
    expect(panel()).toHaveAttribute("data-shown", "floating");
  });
});

describe("the context line", () => {
  const contextLine = () => within(panel()).getByText(/^Talking about:/);

  it("with a focus, names its short id and the view", async () => {
    // A link that names a Finding opens the panel.
    open(`/findings?severity=high&finding=${ID.lodash}`);
    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(contextLine()).toHaveTextContent(
      /^Talking about: a1c4e7f0 · view: Findings, Open, High$/,
    );
    expect(within(contextLine()).getByText("a1c4e7f0").tagName).toBe("CODE");
  });

  it("with a Control in focus on Overview, names its ref and the view", async () => {
    // A link that names a Control opens the panel.
    open("/overview?catalogue=vda-isa-2027.1&control=1.3.3", {
      overview: () => json(200, overviewBody(TEAM)),
      control: (_, ref) => json(200, controlDetail(ref)),
    });
    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(contextLine()).toHaveTextContent(/^Talking about: 1\.3\.3 · view: Overview$/);
    expect(within(contextLine()).getByText("1.3.3").tagName).toBe("CODE");
  });
});

const messageList = () => within(panel()).getByRole("list", { name: "Messages" });
/** Each message in the chat, as who sent it and its text. */
const messagesShown = () =>
  within(messageList())
    .queryAllByRole("listitem")
    .map((li) => [li.dataset.from, li.textContent]);
/** Warden's newest message. */
const wardenMessage = () => within(messageList()).getAllByRole("listitem").at(-1)!;
/** The lines of Warden's newest message: its text, then the line it ended with. */
const linesOf = (li: HTMLElement) => [...li.querySelectorAll("p")].map((p) => p.textContent);
const sendButton = () => within(panel()).getByRole("button", { name: "Send" });

/** Opens Findings with lodash in focus (the panel floating with its card), the chat's answers from `chatAnswer`. */
async function openWithFocus(chatAnswer: Routes["chatAnswer"]) {
  const shown = open(`/findings?finding=${ID.lodash}`, { chatAnswer });
  await screen.findByRole("complementary", { name: "Ask Warden" });
  return shown;
}

/**
 * Opens the chat as `openWithFocus` does, with a body that overflows, once Tab passes over it. jsdom lays nothing out:
 * the body says it's 900px tall and 0px high, so it overflows, and a jump to its bottom edge shows in scrollTop.
 */
async function openOverflowingBody(
  chatAnswer: Routes["chatAnswer"] = () => answerStream().response,
) {
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const shown = await openWithFocus(chatAnswer);
  const body = panel().querySelector(".panel-body")!;
  await vi.waitFor(() => expect(body).toHaveAttribute("tabindex", "-1"));
  return { shown, body };
}

describe("the chat, with a Finding in focus", () => {
  it("shows Warden is reading, then each piece as it arrives, busy with Send disabled until done", async () => {
    const answer = answerStream();
    const asked: unknown[] = [];
    await openWithFocus((body) => {
      asked.push(body);
      return answer.response;
    });

    await send("What is this?");

    expect(asked).toEqual([{ finding_id: ID.lodash, question: "What is this?" }]);
    expect(messagesShown()).toEqual([
      ["person", "What is this?"],
      ["warden", "Warden is reading the Finding…"],
    ]);
    expect(wardenMessage()).toHaveAttribute("aria-busy", "true");
    expect(sendButton()).toBeDisabled();
    // The person can still type while the answer is open.
    await userEvent.type(within(panel()).getByRole("textbox", { name: "Message" }), "And");
    expect(within(panel()).getByRole("textbox", { name: "Message" })).toHaveValue("And");

    answer.send({ type: "text", text: "lodash 4.17.20 has " });
    await vi.waitFor(() => expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 has "]));
    expect(wardenMessage()).toHaveAttribute("aria-busy", "true");

    answer.send({ type: "text", text: "a known vulnerability." });
    await vi.waitFor(() =>
      expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 has a known vulnerability."]),
    );
    expect(wardenMessage()).toHaveAttribute("aria-busy", "true");
    expect(sendButton()).toBeDisabled();

    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 has a known vulnerability."]);
    expect(sendButton()).toBeEnabled();
  });

  it.each([
    [
      "done, truncated",
      { type: "done", truncated: true },
      ["Upgrade lodash to", "This answer reached its length limit, so it stops here."],
    ],
    ["refused", { type: "refused" }, ["Upgrade lodash to", "Warden can't answer that question."]],
    [
      "failed",
      { type: "failed", error: "Warden's model didn't finish this answer. Try again." },
      ["Upgrade lodash to", "Warden's model didn't finish this answer. Try again."],
    ],
  ])("an answer ending %s shows its line after the text so far", async (_end, event, lines) => {
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("How do I fix it?");

    answer.send({ type: "text", text: "Upgrade lodash to" });
    answer.send(event);

    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(linesOf(wardenMessage())).toEqual(lines);
    expect(sendButton()).toBeEnabled();
  });

  it.each<[string, () => Response, string | null]>([
    ["a 400", () => json(400, { error: "Type a question first" }), "Type a question first."],
    [
      "a 413",
      () => json(413, { error: "A question can be at most 2000 characters" }),
      "A question can be at most 2000 characters.",
    ],
    [
      "a 404",
      () => json(404, { error: "No such Finding" }),
      "This Finding is no longer in your Team.",
    ],
    [
      "a person_hourly 429",
      () =>
        json(
          429,
          {
            error: "You can ask at most 20 questions an hour. Try again later.",
            limit: "person_hourly",
          },
          { "Retry-After": "720" },
        ),
      "Too many questions this hour. Try again in 12 minutes.",
    ],
    [
      "a team_daily 429",
      () =>
        json(429, {
          error: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
          limit: "team_daily",
        }),
      "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
    ],
    [
      "a 429 with no limit (the sign-in check's)",
      () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
    [
      "a 502",
      () => json(502, { error: "Warden's model didn't finish this answer. Try again." }),
      "Warden's model didn't finish this answer. Try again.",
    ],
    [
      "a 503",
      () => json(503, { error: "Ask Warden isn't set up on this Warden" }),
      "Ask Warden isn't set up on this Warden.",
    ],
    [
      "a 403",
      () => json(403, { error: "Choose a Team first" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "a 409",
      () => json(409, TEAM_NOT_CREATED),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a fetch that throws",
      () => {
        throw new TypeError("Failed to fetch");
      },
      "Warden's server isn't answering. Try again.",
    ],
    ["a 500", () => json(500, { error: "boom" }), "Warden's server isn't answering. Try again."],
    // A 401 ends the session: no Warden message, and the person is signed out.
    ["a 401", () => json(401, { error: "Not signed in" }), null],
  ])(
    "a question refused with %s shows its words in Warden's message, Send enabled",
    async (_why, refusal, words) => {
      await openWithFocus(refusal);

      await send("What is this?");

      if (words === null) {
        await vi.waitFor(() => expect(clerk.auth.signOut).toHaveBeenCalled());
        expect(document.querySelectorAll('.chat-message[data-from="warden"]')).toHaveLength(0);
        return;
      }
      await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
      expect(messagesShown()).toEqual([
        ["person", "What is this?"],
        ["warden", words],
      ]);
      expect(sendButton()).toBeEnabled();
    },
  );

  it("switching Team mid-answer aborts the request, empties the chat, and shows no later piece of it", async () => {
    const answer = answerStream();
    const signals: (AbortSignal | undefined)[] = [];
    const { rerender } = await openWithFocus((_body, signal) => {
      signals.push(signal);
      return answer.response;
    });
    await send("What is this?");
    answer.send({ type: "text", text: "lodash 4.17.20 " });
    await vi.waitFor(() => expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 "]));

    clerk.auth.orgId = "org_b";
    clerk.orgNames.org_b = "Bluebird";
    serve({
      me: meIn("org_b", "member", { userId: "user_grace" }),
      findings: () => json(200, { team: "org_b", findings: [] }),
      proposals: () => proposalsAnswer([], "org_b"),
    });
    rerender(<App />);
    await screen.findByText("Bluebird");
    answer.send({ type: "text", text: "has a known vulnerability." });
    answer.send({ type: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(signals[0]?.aborted).toBe(true);
    expect(document.querySelectorAll(".chat-message")).toHaveLength(0);
    expect(screen.queryByText(/has a known vulnerability/)).not.toBeInTheDocument();
  });

  it("closed to its button mid-answer, then opened again, shows the answer complete", async () => {
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("What is this?");
    answer.send({ type: "text", text: "lodash 4.17.20 " });
    await vi.waitFor(() => expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 "]));

    await userEvent.click(within(panel()).getByRole("button", { name: "Close Ask Warden" }));
    expect(queryPanel()).not.toBeInTheDocument();
    answer.send({ type: "text", text: "has a known vulnerability." });
    answer.send({ type: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await userEvent.click(askWardenButton("Ask Warden · 1 message"));

    expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 has a known vulnerability."]);
    expect(wardenMessage()).toHaveAttribute("aria-busy", "false");
  });

  it("keeps an answer streaming while a refused /api/me hides the page and the panel, and shows it whole once Retry brings them back", async () => {
    const answer = answerStream();
    const signals: (AbortSignal | undefined)[] = [];
    let meDown = false;
    open(`/findings?finding=${ID.lodash}`, {
      me: () => (meDown ? json(500, {}) : meIn(TEAM, "lead", { userId: "user_ada" })()),
      chatAnswer: (_body, signal) => {
        signals.push(signal);
        return answer.response;
      },
      // The server says the Role is too low, so the shell asks /api/me again, which isn't answering now.
      findingAction: () => {
        meDown = true;
        return json(403, { error: "Only a Lead or Admin can do that" });
      },
    });
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await send("What is this?");
    answer.send({ type: "text", text: "lodash 4.17.20 " });
    await vi.waitFor(() => expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 "]));

    await userEvent.click(within(card()).getByRole("button", { name: "Accept" }));
    const form = within(within(card()).getByRole("form", { name: "Accept" }));
    await userEvent.type(form.getByRole("textbox", { name: "Why accept this risk?" }), "Dev only");
    fireEvent.change(form.getByLabelText("Reopens on"), { target: { value: "2099-01-15" } });
    await userEvent.click(form.getByRole("button", { name: "Accept" }));
    await vi.waitFor(() => expect(queryPanel()).not.toBeInTheDocument());
    answer.send({ type: "text", text: "has a known vulnerability." });
    answer.send({ type: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signals[0]?.aborted).toBe(false);

    meDown = false;
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));

    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 has a known vulnerability."]);
    expect(wardenMessage()).toHaveAttribute("aria-busy", "false");
    expect(callsTo("/api/chat/answers")).toHaveLength(1);
  });

  it("an answer that ends while the panel is closed is scrolled into view when it opens again", async () => {
    const answer = answerStream();
    await openOverflowingBody(() => answer.response);
    await send("What is this?");
    answer.send({ type: "text", text: "lodash 4.17.20 " });
    await vi.waitFor(() => expect(linesOf(wardenMessage())).toEqual(["lodash 4.17.20 "]));

    await userEvent.click(within(panel()).getByRole("button", { name: "Close Ask Warden" }));
    answer.send({ type: "text", text: "has a known vulnerability." });
    answer.send({ type: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await userEvent.click(askWardenButton("Ask Warden · 1 message"));

    expect(panel().querySelector(".panel-body")!.scrollTop).toBe(900);
  });

  it("when what's above the chat grows after the panel opens, the chat stays at its newest message until the person scrolls", async () => {
    // jsdom lays nothing out and has no ResizeObserver: the body's height is set by hand, and each growth is told to
    // every observer the app made, as a browser does once the card's Proposals arrive.
    let height = 900;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height);
    const observers: { grew: () => void; connected: boolean }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        connected = true;
        readonly callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
          observers.push(this);
        }
        grew() {
          if (this.connected) this.callback();
        }
        observe() {}
        unobserve() {}
        disconnect() {
          this.connected = false;
        }
      },
    );
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const grow = (to: number) => {
      height = to;
      for (const observer of observers) observer.grew();
    };
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("What is this?");
    answer.send({ type: "text", text: "lodash 4.17.20 has a known vulnerability." });
    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    await userEvent.click(within(panel()).getByRole("button", { name: "Close Ask Warden" }));
    await userEvent.click(askWardenButton("Ask Warden · 1 message"));
    const body = panel().querySelector(".panel-body")!;
    expect(body.scrollTop).toBe(900);

    grow(1008);
    expect(body.scrollTop).toBe(1008);

    fireEvent.wheel(body);
    grow(1100);
    expect(body.scrollTop).toBe(1008);
  });

  it("a drag that ends with dragend, not mouseup, puts the body's tabindex back (#1515)", async () => {
    const { body } = await openOverflowingBody();

    fireEvent.mouseDown(body);
    expect(body).not.toHaveAttribute("tabindex");
    fireEvent.dragEnd(body);

    await vi.waitFor(() => expect(body).toHaveAttribute("tabindex", "-1"));
  });

  it.each([
    ["mouseup", fireEvent.mouseUp],
    ["dragend", fireEvent.dragEnd],
    ["the panel going", null],
  ] as const)(
    "a press in the body leaves no mouseup or dragend listener on the page once it ends by %s (#1515)",
    async (_end, fire) => {
      const { shown, body } = await openOverflowingBody();
      const added = vi.spyOn(document, "addEventListener");
      const removed = vi.spyOn(document, "removeEventListener");
      const ends = ["dragend", "mouseup"];

      fireEvent.mouseDown(body);
      const listening = added.mock.calls.filter(([type]) => ends.includes(type));
      expect(listening.map(([type]) => type).sort()).toEqual(ends);
      if (fire === null) shown.unmount();
      else fire(body);

      for (const [type, listener] of listening) {
        expect(removed.mock.calls.filter(([t, l]) => t === type && l === listener)).toHaveLength(1);
      }
    },
  );

  it("while /api/me names another Team, asks nothing and says Warden's server isn't answering", async () => {
    let switched = false;
    const meNow = (team: string) => meIn(team, "member", { userId: "user_grace" })();
    open(`/findings?finding=${ID.lodash}`, {
      me: () => meNow(switched ? "org_b" : TEAM),
      chatAnswer: () => answerStream().response,
    });
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await screen.findByRole("table");
    // Clerk hands out a token for another Team from now on, and /api/me answers about that one.
    switched = true;

    await send("What is this?");

    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"), {
      timeout: 3000,
    });
    expect(linesOf(wardenMessage())).toEqual(["Warden's server isn't answering. Try again."]);
    expect(callsTo("/api/chat/answers")).toHaveLength(0);
    expect(sendButton()).toBeEnabled();
  });
});

describe("the chat, with no Finding in focus", () => {
  it.each([
    ["Overview with a Control in focus", "/overview?catalogue=vda-isa-2027.1&control=1.3.3", true],
    ["Overview with nothing in focus", "/overview", false],
  ])(
    "on %s, Send shows that Ask Warden answers about one Finding, and asks no server route",
    async (_page, url, opensItself) => {
      open(url, {
        overview: () => json(200, overviewBody(TEAM)),
        control: (_, ref) => json(200, controlDetail(ref)),
      });
      if (opensItself) await screen.findByRole("complementary", { name: "Ask Warden" });
      else await userEvent.click(await screen.findByRole("button", { name: /^Ask Warden/ }));

      await send("what should I fix?");

      expect(messagesShown()).toEqual([
        ["person", "what should I fix?"],
        [
          "warden",
          "Ask Warden answers about one Finding at a time for now. Open a Finding, then ask about it.",
        ],
      ]);
      expect(callsTo("/api/chat/answers")).toHaveLength(0);
      expect(within(panel()).getByRole("textbox", { name: "Message" })).toHaveValue("");
      expect(sendButton()).toBeEnabled();
    },
  );

  it.each([" \n\t "])("adds nothing for a blank message (%j)", async (text) => {
    open();
    await screen.findByRole("table");
    await userEvent.click(askWardenButton());

    const input = within(panel()).getByRole("textbox", { name: "Message" });
    await userEvent.type(input, text.replace("\n", ""));
    await userEvent.click(within(panel()).getByRole("button", { name: "Send" }));

    expect(within(panel()).queryAllByRole("listitem")).toEqual([]);
  });
});

const TURNS = [
  { question: "Is lodash used at runtime?", answer: "Yes, by the server." },
  { question: "How do I fix it?", answer: "Upgrade lodash to 4.17.21." },
];
/** TURNS as the chat shows them: each question as the person's message, then its answer as Warden's. */
const LOADED = TURNS.flatMap(({ question, answer }) => [
  ["person", question],
  ["warden", answer],
]);
const conversationOf = (turns = TURNS, team = TEAM) => json(200, { team, turns });
/** Every message in the page's chat, panel open or not, as who sent it and its text. */
const chatShown = () =>
  [...document.querySelectorAll<HTMLElement>(".chat-message")].map((li) => [
    li.dataset.from,
    li.textContent,
  ]);
const messageInput = () => within(panel()).getByRole("textbox", { name: "Message" });
const headerButton = (name: string) => within(panel()).getByRole("button", { name });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const LOAD_FAILED = "Warden couldn't load your last conversation.";

/** Opens Findings with lodash in focus (the panel floating), with `routes` over open's. */
async function openChat(routes: Routes) {
  const shown = open(`/findings?finding=${ID.lodash}`, routes);
  await screen.findByRole("complementary", { name: "Ask Warden" });
  return shown;
}

describe("the person's latest conversation (story 6)", () => {
  it("shows its turns as the person's and Warden's messages in order, the list busy until it answers, and a question sent meanwhile after them", async () => {
    const read = deferred<Response>();
    const answer = answerStream();
    await openChat({ chatConversation: () => read.promise, chatAnswer: () => answer.response });
    await vi.waitFor(() => expect(messageList()).toHaveAttribute("aria-busy", "true"));

    await send("What is this?");
    expect(messagesShown()).toEqual([
      ["person", "What is this?"],
      ["warden", "Warden is reading the Finding…"],
    ]);
    read.resolve(conversationOf());
    await vi.waitFor(() => expect(messageList()).toHaveAttribute("aria-busy", "false"));
    answer.send({ type: "text", text: "lodash 4.17.20 has a known vulnerability." });
    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));

    expect(messagesShown()).toEqual([
      ...LOADED,
      ["person", "What is this?"],
      ["warden", "lodash 4.17.20 has a known vulnerability."],
    ]);
    // A loaded answer stands as it is: no line after it.
    const loadedAnswer = within(messageList()).getAllByRole("listitem")[1]!;
    expect(linesOf(loadedAnswer)).toEqual([TURNS[0]!.answer]);
  });

  it("is loading before the shell knows the Team, and reads nothing until it does", async () => {
    serve({ me: meIn(TEAM, "member"), chatConversation: () => conversationOf() });
    const getToken = () => Promise.resolve("t");
    const onSessionEnded = vi.fn();
    const hook = renderHook(
      ({ teamKnown }) => useAskWardenChat({ getToken, team: TEAM, teamKnown, onSessionEnded }),
      { initialProps: { teamKnown: false } },
    );

    expect(hook.result.current.loading).toBe(true);
    await settle();
    expect(callsTo("/api/chat/conversation")).toHaveLength(0);

    hook.rerender({ teamKnown: true });
    await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.messages.map((m) => m.text)).toEqual(LOADED.map(([, text]) => text));
  });

  it("is read while the panel is closed, and the closed button counts its questions", async () => {
    open("/findings", { chatConversation: () => conversationOf() });

    expect(await screen.findByRole("button", { name: "Ask Warden · 2 messages" })).toBeVisible();
    expect(queryPanel()).not.toBeInTheDocument();
  });

  // Every failure reads as failed (chat.test.ts's loadConversation cases), so one shows the line here.
  it.each<[string, () => Response]>([["a 500", () => json(500, { error: "boom" })]])(
    "that fails with %s shows one muted line, and Send still asks",
    async (_why, failure) => {
      const answer = answerStream();
      await openChat({ chatConversation: failure, chatAnswer: () => answer.response });

      const line = await within(panel()).findByText(LOAD_FAILED);
      expect(line).toHaveClass("muted");
      expect(messageList()).toHaveAttribute("aria-busy", "false");
      await send("What is this?");
      expect(callsTo("/api/chat/answers")).toHaveLength(1);
    },
  );

  it("signs out when the read says the session has ended", async () => {
    open(`/findings?finding=${ID.lodash}`, { chatConversation: () => json(401, {}) });

    await vi.waitFor(() => expect(clerk.auth.signOut).toHaveBeenCalled());
  });

  it("that answers after a Team switch shows nothing, and the new Team's conversation shows instead", async () => {
    const read = deferred<Response>();
    const { rerender } = await openChat({ chatConversation: () => read.promise });
    await vi.waitFor(() => expect(callsTo("/api/chat/conversation")).toHaveLength(1));

    clerk.auth.orgId = "org_b";
    clerk.orgNames.org_b = "Bluebird";
    const bluebirds = [{ question: "Is this key live?", answer: "Yes. Revoke it." }];
    serve({
      me: meIn("org_b", "member", { userId: "user_grace" }),
      findings: () => json(200, { team: "org_b", findings: [] }),
      proposals: () => proposalsAnswer([], "org_b"),
      chatConversation: () => conversationOf(bluebirds, "org_b"),
    });
    rerender(<App />);
    await screen.findByText("Bluebird");
    await vi.waitFor(() =>
      expect(chatShown()).toEqual([
        ["person", "Is this key live?"],
        ["warden", "Yes. Revoke it."],
      ]),
    );
    read.resolve(conversationOf());
    await settle();

    expect(chatShown()).toEqual([
      ["person", "Is this key live?"],
      ["warden", "Yes. Revoke it."],
    ]);
  });

  it("holds a question sent while the read is open until it answers, so an answer stored before the read can't show twice", async () => {
    const read = deferred<Response>();
    const answer = answerStream();
    await openChat({ chatConversation: () => read.promise, chatAnswer: () => answer.response });
    await vi.waitFor(() => expect(callsTo("/api/chat/conversation")).toHaveLength(1));

    await send("What is this?");
    await settle();
    expect(callsTo("/api/chat/answers")).toHaveLength(0);

    read.resolve(conversationOf());
    await vi.waitFor(() => expect(callsTo("/api/chat/answers")).toHaveLength(1));
    answer.send({ type: "text", text: "lodash 4.17.20 has a known vulnerability." });
    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(messagesShown()).toEqual([
      ...LOADED,
      ["person", "What is this?"],
      ["warden", "lodash 4.17.20 has a known vulnerability."],
    ]);
  });

  describe.each([["New chat", "new", "newChat"]] as const)("when %s", (_name, which, route) => {
    const hookIn = (routes: Routes, teamKnown = true) => {
      serve({ me: meIn(TEAM, "member"), ...routes });
      const onSessionEnded = vi.fn();
      const hook = renderHook(
        (props: { teamKnown: boolean }) =>
          useAskWardenChat({
            getToken: () => Promise.resolve("t"),
            team: TEAM,
            teamKnown: props.teamKnown,
            onSessionEnded,
          }),
        { initialProps: { teamKnown } },
      );
      return { hook, onSessionEnded };
    };

    it.each<[string, () => Response]>([
      ["is refused", () => json(500, { error: "boom" })],
      ["finds the session ended", () => json(401, {})],
    ])(
      "%s while the read is open, the read runs again and its turns show",
      async (_outcome, answer) => {
        const first = deferred<Response>();
        const { hook } = hookIn({
          chatConversation: () =>
            callsTo("/api/chat/conversation").length === 1 ? first.promise : conversationOf(),
          [route]: answer,
        });
        await vi.waitFor(() => expect(callsTo("/api/chat/conversation")).toHaveLength(1));

        await act(() => hook.result.current.change(which));

        await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));
        expect(callsTo("/api/chat/conversation")).toHaveLength(2);
        first.resolve(conversationOf());
        await act(settle);
        expect(hook.result.current.messages.map((m) => m.text)).toEqual(
          LOADED.map(([, text]) => text),
        );
      },
    );

    it("is refused before the read starts, the read still runs once the shell knows the Team", async () => {
      const { hook } = hookIn(
        { chatConversation: () => conversationOf(), [route]: () => json(500, { error: "boom" }) },
        false,
      );

      expect(await act(() => hook.result.current.change(which))).toBe(false);
      expect(callsTo("/api/chat/conversation")).toHaveLength(0);
      hook.rerender({ teamKnown: true });

      await vi.waitFor(() => expect(hook.result.current.loading).toBe(false));
      expect(hook.result.current.messages.map((m) => m.text)).toEqual(
        LOADED.map(([, text]) => text),
      );
    });

    it("is refused after a Team switch has rendered but before its effects ran, the new Team's chat shows no line", async () => {
      // Outside act, so React runs the switch's effects in a later task, as in the browser, and the refusal lands
      // between the switch's commit and its effects.
      const actBefore = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      const container = document.createElement("div");
      const root = createRoot(container);
      onTestFinished(() => {
        root.unmount();
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = actBefore;
      });
      let team = TEAM;
      const refused = deferred<Response>();
      const bluebirds = [{ question: "Is this key live?", answer: "Yes. Revoke it." }];
      serve({
        me: () => meIn(team, "member")(),
        chatConversation: () =>
          team === TEAM ? conversationOf([]) : conversationOf(bluebirds, "org_b"),
        [route]: () => refused.promise,
      });
      let chat!: ReturnType<typeof useAskWardenChat>;
      const onSessionEnded = vi.fn();
      const getToken = () => Promise.resolve("t");
      // The switch's commit, before its effects: the refusal arrives here.
      const onCommit = (committed: string) => {
        if (committed === "org_b") refused.resolve(json(500, { error: "boom" }));
      };
      function Probe({ active }: { active: string }) {
        chat = useAskWardenChat({ getToken, team: active, teamKnown: true, onSessionEnded });
        useLayoutEffect(() => onCommit(active), [active]);
        return null;
      }
      root.render(<Probe active={TEAM} />);
      await vi.waitFor(() => expect(chat.loading).toBe(false));
      void chat.change(which);
      await vi.waitFor(() => expect(callsTo("/api/chat/conversations")).toHaveLength(1));

      team = "org_b";
      root.render(<Probe active="org_b" />);

      // The render is scheduled, not done, when root.render returns: wait for the new Team's conversation.
      await vi.waitFor(() =>
        expect(chat.messages.map((m) => m.text)).toEqual(["Is this key live?", "Yes. Revoke it."]),
      );
      await settle();
      expect(chat.notice).toBeNull();
      expect(chat.changing).toBeNull();
    });
  });

  it.each(["New chat"])("that answers after %s was pressed shows nothing", async (name) => {
    const read = deferred<Response>();
    await openChat({
      chatConversation: () => read.promise,
      newChat: noContent,
      clearChat: noContent,
    });
    await vi.waitFor(() => expect(callsTo("/api/chat/conversation")).toHaveLength(1));

    await userEvent.click(headerButton(name));
    await vi.waitFor(() => expect(messageInput()).toHaveFocus());
    read.resolve(conversationOf());
    await settle();

    expect(messagesShown()).toEqual([]);
    expect(messageList()).toHaveAttribute("aria-busy", "false");
  });
});

// What the Markdown subset makes of an answer is chat-markdown.test.tsx's; these check the panel reads it again as each
// piece lands, keeps an unclosed token as text above the ending line, and renders stored turns the same way (#1213).
describe("Warden's answer as Markdown", () => {
  const NVD = "https://nvd.nist.gov/vuln/detail/CVE-2023-36188";

  it("shows a partial token mid-stream as text, then renders it once closed, with no piece lost", async () => {
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("Which CVE is it?");

    answer.send({ type: "text", text: "See [CVE-2023-36188](https://nvd.nist.g" });
    await vi.waitFor(() =>
      expect(wardenMessage()).toHaveTextContent("See [CVE-2023-36188](https://nvd.nist.g"),
    );
    expect(within(wardenMessage()).queryAllByRole("link")).toEqual([]);

    answer.send({ type: "text", text: "ov/vuln/detail/CVE-2023-36188) and **lang" });
    answer.send({ type: "text", text: "chain**." });
    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));

    const links = within(wardenMessage()).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAccessibleName("CVE-2023-36188");
    expect(links[0]).toHaveAttribute("href", NVD);
    expect([...wardenMessage().querySelectorAll("strong")].map((s) => s.textContent)).toEqual([
      "langchain",
    ]);
    expect(wardenMessage().textContent).toBe("See CVE-2023-36188 and langchain.");
  });

  it("keeps a bare address at the end of the text so far as text while the answer streams, then links it whole", async () => {
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("Where is the NVD entry?");

    answer.send({ type: "text", text: "It is at https://nvd.nist.g" });
    await vi.waitFor(() =>
      expect(wardenMessage()).toHaveTextContent("It is at https://nvd.nist.g"),
    );
    expect(within(wardenMessage()).queryAllByRole("link")).toEqual([]);

    answer.send({ type: "text", text: "ov/vuln/detail/CVE-2023-36188" });
    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(within(wardenMessage()).getByRole("link")).toHaveAttribute("href", NVD);
  });

  it("keeps a token never closed as text, above the cut-off line", async () => {
    const answer = answerStream();
    await openWithFocus(() => answer.response);
    await send("Which version fixes it?");

    answer.send({ type: "text", text: "Upgrade to **0.0.339" });
    answer.send({ type: "done", truncated: true });

    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(linesOf(wardenMessage())).toEqual([
      "Upgrade to **0.0.339",
      "This answer reached its length limit, so it stops here.",
    ]);
    expect(wardenMessage().querySelector("strong")).toBeNull();
  });

  it("renders a stored answer's link and bold, and leaves the person's stored question as typed", async () => {
    const question = "Is **x** at [a](https://example.com)?";
    await openChat({
      chatConversation: () =>
        conversationOf([{ question, answer: `See [CVE-2023-36188](${NVD}) and **upgrade**.` }]),
    });
    await vi.waitFor(() => expect(messageList()).toHaveAttribute("aria-busy", "false"));

    const [asked, answered] = [
      ...messageList().querySelectorAll<HTMLElement>(":scope > .chat-message"),
    ];
    expect(asked).toHaveAttribute("data-from", "person");
    expect(asked!.textContent).toBe(question);
    expect(within(asked!).queryAllByRole("link")).toEqual([]);
    expect(within(answered!).getByRole("link", { name: "CVE-2023-36188" })).toHaveAttribute(
      "href",
      NVD,
    );
    expect(answered!.querySelector("strong")).toHaveTextContent("upgrade");
  });

  it("leaves a refusal's words as text", async () => {
    await openWithFocus(() => json(400, { error: "Type a `question` at **least**" }));
    await send("x");

    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(wardenMessage().textContent).toBe("Type a `question` at **least**.");
    expect(wardenMessage().querySelector("code, strong")).toBeNull();
  });
});

describe("the panel header's chat buttons", () => {
  it("are New chat and Clear chat, after the title and before Pin and ✕", async () => {
    atWidth(1200);
    await openChat({});

    const header = panel().querySelector(".panel-header")!;
    expect(
      within(header as HTMLElement)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["New chat", "Clear chat", "Pin", "Close Ask Warden"]);
    expect(headerButton("New chat")).toHaveClass("secondary");
    expect(headerButton("Clear chat")).toHaveClass("secondary");
  });

  it("are both aria-disabled while an answer is open, and a press sends nothing", async () => {
    const answer = answerStream();
    await openChat({ chatAnswer: () => answer.response, newChat: noContent, clearChat: noContent });
    await send("What is this?");

    expect(headerButton("New chat")).toHaveAttribute("aria-disabled", "true");
    expect(headerButton("Clear chat")).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(headerButton("New chat"));
    await userEvent.click(headerButton("Clear chat"));
    expect(callsTo("/api/chat/conversations")).toHaveLength(0);

    answer.send({ type: "done" });
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(headerButton("New chat")).toHaveAttribute("aria-disabled", "false");
    expect(headerButton("Clear chat")).toHaveAttribute("aria-disabled", "false");
  });
});

describe.each([
  ["New chat", "POST", "newChat", "Warden couldn't start a new chat. Try again."],
  // The panel picks clearChat for this button: the only row that sees its DELETE sent.
  ["Clear chat", "DELETE", "clearChat", "Warden couldn't clear your chat. Try again."],
] as const)("%s", (name, method, route, refusedWords) => {
  const other = name === "New chat" ? "Clear chat" : "New chat";
  const sent = () =>
    callsTo("/api/chat/conversations").filter(([, init]) => init?.method === method);
  const openLoaded = async (answer: () => Response | Promise<Response>) => {
    await openChat({
      chatConversation: () => conversationOf(),
      [route]: answer,
      [route === "newChat" ? "clearChat" : "newChat"]: () => new Promise<Response>(() => {}),
    });
    await vi.waitFor(() => expect(messagesShown()).toEqual(LOADED));
  };

  it("answered 204, empties the chat and puts focus in the message input", async () => {
    await openLoaded(noContent);

    await userEvent.click(headerButton(name));

    await vi.waitFor(() => expect(messagesShown()).toEqual([]));
    expect(messageInput()).toHaveFocus();
    expect(sent()).toHaveLength(1);
    expect(within(panel()).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("refused, shows its line under the header and keeps the messages; the line goes at the next press of either button", async () => {
    await openLoaded(() => json(500, { error: "boom" }));

    await userEvent.click(headerButton(name));

    const line = await within(panel()).findByRole("alert");
    expect(line).toHaveTextContent(refusedWords);
    expect(line).toHaveClass("notice");
    expect(messagesShown()).toEqual(LOADED);
    expect(headerButton(name)).toHaveAttribute("aria-busy", "false");

    await userEvent.click(headerButton(other));
    expect(within(panel()).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("while it runs, is busy and aria-disabled, not disabled, and a second press sends nothing", async () => {
    const answer = deferred<Response>();
    await openLoaded(() => answer.promise);

    await userEvent.click(headerButton(name));

    expect(headerButton(name)).toHaveAttribute("aria-busy", "true");
    expect(headerButton(name)).toHaveAttribute("aria-disabled", "true");
    expect(headerButton(name)).toBeEnabled();
    expect(headerButton(other)).toHaveAttribute("aria-disabled", "true");
    expect(headerButton(other)).toHaveAttribute("aria-busy", "false");
    await userEvent.click(headerButton(name));
    await userEvent.click(headerButton(other));
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(callsTo("/api/chat/conversations")).toHaveLength(1);

    answer.resolve(noContent());
    await vi.waitFor(() => expect(headerButton(name)).toHaveAttribute("aria-busy", "false"));
    expect(headerButton(name)).toHaveAttribute("aria-disabled", "false");
    expect(messagesShown()).toEqual([]);
  });

  it("signs out when the server says the session has ended", async () => {
    await openLoaded(() => json(401, {}));

    await userEvent.click(headerButton(name));

    await vi.waitFor(() => expect(clerk.auth.signOut).toHaveBeenCalled());
  });
});

describe("at the asker's Total spending limit (#1710)", () => {
  const THANKS = "Thank you for trying Warden. If you found this useful let us know.";
  const feedbackForm = () => screen.queryByRole("form", { name: "Send Feedback" });

  /** A question answered with the limit: a 429 before any answer, or an answer failed partway at it. */
  const ANSWERS: [string, () => Response, string[]][] = [
    ["a person_total 429", () => json(429, { error: THANKS, limit: "person_total" }), [THANKS]],
    [
      "an answer failed at the limit",
      () => {
        const answer = answerStream();
        answer.send({ type: "text", text: "Upgrade lodash to" });
        answer.send({ type: "failed", error: THANKS, limit: "person_total" });
        return answer.response;
      },
      ["Upgrade lodash to", THANKS],
    ],
  ];

  it.each(ANSWERS)(
    "%s shows the thank-you line and a Feedback button that opens the Feedback form",
    async (_why, answer, lines) => {
      await openWithFocus(answer);
      await send("How do I fix it?");
      await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
      expect(linesOf(wardenMessage())).toEqual(lines);
      expect(feedbackForm()).toBeNull();

      await userEvent.click(within(wardenMessage()).getByRole("button", { name: "Feedback" }));

      // At 1024px the floating panel hides the dock, so it closes for the form above the dock.
      expect(feedbackForm()).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Your Feedback" })).toHaveFocus();
      expect(queryPanel()).toBeNull();
    },
  );

  // Where the dock shows is hidesDock's (panel.test.ts); this is only App asking it, rather than always closing.
  it("closes the panel only where hidesDock says it hides the dock", async () => {
    atWidth(1400);
    await openWithFocus(ANSWERS[0]![1]);
    await send("How do I fix it?");
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));

    await userEvent.click(within(wardenMessage()).getByRole("button", { name: "Feedback" }));

    expect(queryPanel()).not.toBeNull();
  });

  it.each<[string, () => Response]>([
    [
      "a team_daily 429",
      () =>
        json(429, {
          error: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
          limit: "team_daily",
        }),
    ],
    [
      "an answer failed with no limit",
      () => {
        const answer = answerStream();
        answer.send({
          type: "failed",
          error: "Warden's model didn't finish this answer. Try again.",
        });
        return answer.response;
      },
    ],
  ])("%s shows no Feedback button", async (_why, answer) => {
    await openWithFocus(answer);
    await send("How do I fix it?");
    await vi.waitFor(() => expect(wardenMessage()).toHaveAttribute("aria-busy", "false"));
    expect(within(wardenMessage()).queryByRole("button")).toBeNull();
  });
});
