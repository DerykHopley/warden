// The Overview page (story 10, and spec #341's stories 8 and 9): the audit section with its answer, Setup pointer,
// Control rows and credit, then the journey strip with its states in words and its bars (#1540), the trend line, and
// each answer GET /api/overview can get. It renders OverviewPage alone with spy props, Warden's server faked; focusing
// a Control in the Ask Warden panel (spec #341, slice 7a) renders the whole App, Clerk faked. Which Level is in which
// state, the trend's and the answer's wordings, and which rows a Catalogue shows with which Verdict, are tested below
// the page, in overview.test.ts; the Control card's parts, in ControlCard.test.tsx.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuditAnswer, OverviewBody, Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { App } from "../src/App.tsx";
import { OverviewPage } from "../src/Overview.tsx";
import { auditRow, controlDetail, ISA, isaOn, NO_CATALOGUE, reviewedRow } from "./audit-fixture.ts";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";
import { TEAM } from "./findings-fixture.ts";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const SCANNED = "2026-11-24T09:14:00Z";
const scannedOn = new Date(SCANNED).toLocaleDateString(undefined, { dateStyle: "medium" });

/** The demo seed's overview: everything opened during the period, one of eleven fixed. */
const overview = (fields: Partial<OverviewBody> = {}): OverviewBody => ({
  team: TEAM,
  level: "quick",
  audit: NO_CATALOGUE,
  last_scan_at: SCANNED,
  last_scan_at_by_module: { guard: SCANNED, patch: null, vouch: null },
  has_findings: true,
  period_days: 30,
  agent_sessions: { hook_active: false, judged: 0, needs_human_review: 0 },
  open_at_start: 0,
  open_now: 7,
  fix_rate: { fixed: 1, of: 11 },
  ...fields,
});

const answer = (fields: Partial<OverviewBody> = {}) => json(200, overview(fields));

/** The page's address as a link has it: its path, its params and its anchor. */
const address = () => location.pathname + location.search + location.hash;

/**
 * Renders OverviewPage at `url` for an Admin (or `role`) with GET /api/overview answering `fields` unless `routes` says
 * otherwise. Gives its props and `unmount`.
 */
function open(
  fields: Partial<OverviewBody> = {},
  routes: Routes = {},
  role: Role | null = "admin",
  url = "/overview",
) {
  window.history.replaceState(null, "", url);
  serve({ overview: () => answer(fields), ...routes });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_ada", team: TEAM, role, level: "quick" as const, firstVisit: false },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  const { unmount } = render(<OverviewPage {...props} />);
  return { ...props, unmount };
}

const journey = () => screen.getByRole("list", { name: "The journey" });
const cardOf = (word: string) => {
  const card = within(journey())
    .getAllByRole("listitem")
    .find((li) => within(li).queryByText(word, { selector: ".journey-level" }) !== null);
  if (card === undefined) throw new Error(`no ${word} on the journey strip`);
  return within(card);
};

describe("the journey", () => {
  it("shows each Level's word, its state in words, its bar and its notes, and not what it adds (#1540)", async () => {
    open({ audit: isaOn({ waiting: 1, controls: [reviewedRow("1.3.3"), auditRow("1.3.4")] }) });
    await screen.findByRole("list", { name: "The journey" });
    const quick = cardOf("Quick");
    expect(quick.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    expect(quick.getByText("Current")).toHaveClass("journey-state");
    expect(quick.getByText(`Last Scan: ${scannedOn}`)).toBeInTheDocument();
    expect(quick.getByText("Next: Standard adds the agent hook and the Judge")).toBeInTheDocument();
    // The Audit-ready item's note comes from the audit answer the page passes journeyCards.
    expect(cardOf("Audit-ready").getByText("1 of 2 Controls have a review")).toHaveClass(
      "journey-note",
    );
    // What each Level adds was the dark journey cards' line; the strip leaves it out.
    for (const adds of [
      "Repo scan and top fixes",
      "Agent hook and the Judge",
      "Evidence for an audit",
    ]) {
      expect(within(journey()).queryByText(adds)).not.toBeInTheDocument();
    }
  });

  it("comes after the whole audit section, under its own h2, with the trend line after it (#1540)", async () => {
    open({ audit: isaOn() });
    const list = await screen.findByRole("list", { name: "The journey" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Are we ready for the audit?",
      "The journey",
    ]);
    const heading = screen.getByRole("heading", { level: 2, name: "The journey" });
    expect(heading).toHaveAttribute("id", "journey");
    const follows = (a: Node, b: Node) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    // The audit section ends (its last Catalogue's licence) before the journey's heading starts.
    const audit = screen.getByRole("region", { name: "Are we ready for the audit?" });
    expect(follows(audit, heading) && !audit.contains(heading)).toBe(true);
    expect(follows(heading, list)).toBe(true);
    expect(follows(list, document.querySelector(".trend-line")!)).toBe(true);
  });
});

describe("the page", () => {
  describe("opened at an anchor: #audit, the first day's Vouch step (#945), or #journey (#1540)", () => {
    // jsdom lays nothing out, so it has no scrollIntoView: each test gives Element one, and records what it was called on.
    const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
    beforeEach(() => {
      scrolled.mockReset();
      Element.prototype.scrollIntoView = scrolled;
    });
    afterEach(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
      window.history.replaceState(null, "", "/overview");
    });

    it("opened at #audit, brings the audit heading into view once the Overview answers", async () => {
      const read = deferred<Response>();
      open({}, { overview: () => read.promise });
      window.history.replaceState(null, "", "/overview#audit");

      await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(1));
      expect(scrolled).not.toHaveBeenCalled();
      read.resolve(answer());

      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled.mock.contexts[0]).toBe(
        screen.getByRole("heading", { level: 2, name: "Are we ready for the audit?" }),
      );
    });

    it("opened at #journey, from the Findings Level line, brings the journey's heading into view once the Overview answers (#1540)", async () => {
      const read = deferred<Response>();
      open({}, { overview: () => read.promise });
      window.history.replaceState(null, "", "/overview#journey");

      await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(1));
      expect(scrolled).not.toHaveBeenCalled();
      read.resolve(answer());

      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled.mock.contexts[0]).toBe(
        screen.getByRole("heading", { level: 2, name: "The journey" }),
      );
    });

    // #1550: the address names the Control alone, so a reload or a shared copy opens on it, not on the anchor.
    it.each(["journey", "audit"])(
      "opened at #%s, selecting a Control writes it into the address and drops the anchor",
      async (anchor) => {
        open({ audit: isaOn() });
        window.history.replaceState(null, "", `/overview#${anchor}`);
        await userEvent.click((await rowOf("1.3.3")).getByRole("button"));
        expect(address()).toBe("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
      },
    );

    it("opened at a Control and #journey (an old shared link), lands on the Control: the anchor leaves the address and the journey isn't brought into view (#1550)", async () => {
      const read = deferred<Response>();
      open(
        {},
        { overview: () => read.promise },
        "admin",
        "/overview?catalogue=vda-isa-2027.1&control=1.3.3#journey",
      );

      await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(1));
      read.resolve(answer({ audit: isaOn() }));
      expect((await rowOf("1.3.3")).getByRole("button")).toHaveAttribute("aria-current", "true");
      expect(address()).toBe("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
      expect(scrolled).not.toHaveBeenCalled();
    });

    // #1571: a Control the page can't show leaves the address, and the anchor is all the link has left, so it stays and
    // the page lands on its heading, as /overview#journey does.
    it.each<[string, string, AuditAnswer, string]>([
      ["a half Control (no Catalogue)", "/overview?control=1.3.3#journey", isaOn(), "The journey"],
      [
        "a Control the answer doesn't hold",
        "/overview?catalogue=vda-isa-2027.1&control=9.9.9#audit",
        isaOn(),
        "Are we ready for the audit?",
      ],
      [
        "a Control, on a Team with no Catalogue on,",
        "/overview?catalogue=vda-isa-2027.1&control=1.3.3#journey",
        NO_CATALOGUE,
        "The journey",
      ],
    ])(
      "opened at %s and an anchor, keeps the anchor and lands on its heading (#1571)",
      async (_, url, audit, heading) => {
        const read = deferred<Response>();
        open({}, { overview: () => read.promise }, "admin", url);

        await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(1));
        read.resolve(answer({ audit }));

        await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
        expect(scrolled.mock.contexts[0]).toBe(
          screen.getByRole("heading", { level: 2, name: heading }),
        );
        expect(address()).toBe(`/overview${url.slice(url.indexOf("#"))}`);
      },
    );

    it("with a Control in the address, a change to #journey doesn't bring the journey into view: the Control wins (#1550)", async () => {
      open({ audit: isaOn() }, {}, "admin", "/overview?catalogue=vda-isa-2027.1&control=1.3.3");
      expect((await rowOf("1.3.3")).getByRole("button")).toHaveAttribute("aria-current", "true");

      window.history.replaceState(null, "", `${location.pathname}${location.search}#journey`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      expect(scrolled).not.toHaveBeenCalled();
    });
  });
});

const auditSection = async () =>
  within(await screen.findByRole("region", { name: "Are we ready for the audit?" }));
const NO_CATALOGUE_LINE = "Warden can answer this at Audit-ready, once Vouch checks your Controls.";
const rowsOf = async () =>
  (await auditSection())
    .getByRole("list", { name: "VDA ISA 2027.1 Controls" })
    .querySelectorAll<HTMLElement>(":scope > li");
/** The row of Control `ref`. */
const rowOf = async (ref: string) => {
  const row = [...(await rowsOf())].find(
    (li) => li.querySelector(".audit-ref")?.textContent === ref,
  );
  if (row === undefined) throw new Error(`no row for ${ref}`);
  return within(row);
};

describe("the audit section with no Catalogue on (spec #341)", () => {
  it("points an Admin to Setup's Catalogues, under the muted line, with no Control list", async () => {
    open();
    const audit = await auditSection();
    expect(audit.getByText(NO_CATALOGUE_LINE)).toHaveClass("muted");
    const setup = audit.getByRole("link", { name: "Setup" });
    expect(setup).toHaveAttribute("href", "/setup#setup-catalogues");
    expect(setup.parentElement).toHaveTextContent(/^Turn on a Catalogue on Setup\.$/);
    expect(setup.parentElement).toHaveClass("setup-line");
    expect(audit.queryByRole("list")).toBeNull();
    expect(audit.queryAllByRole("row")).toEqual([]);
  });

  it.each(["lead"] as const)("tells a %s an Admin turns one on, with no link", async (role) => {
    open({}, {}, role);
    const audit = await auditSection();
    expect(audit.getByText("An Admin turns on a Catalogue on Setup.")).toBeInTheDocument();
    expect(audit.queryByRole("link")).toBeNull();
    expect(audit.queryByRole("list")).toBeNull();
  });

  it("shows no pointer while the role isn't known", async () => {
    open({}, {}, null);
    const audit = await auditSection();
    expect(audit.getByText(NO_CATALOGUE_LINE)).toBeInTheDocument();
    expect(audit.queryByRole("link")).toBeNull();
    expect(audit.queryByText("An Admin turns on a Catalogue on Setup.")).toBeNull();
  });
});

describe("the audit section with ISA2027 on (spec #341, story 8)", () => {
  it("lists its Controls under an h3 of its name, in the server's order, each with its ref, question and words", async () => {
    open({ audit: isaOn() });
    const audit = await auditSection();
    expect(audit.getByRole("heading", { level: 3, name: "VDA ISA 2027.1" })).toBeInTheDocument();
    const rows = [...(await rowsOf())];
    expect(rows.map((row) => row.querySelector(".audit-ref")?.textContent)).toEqual([
      "1.3.3",
      "1.3.4",
      "4.1.3",
      "5.2.4",
    ]);
    const first = within(rows[0]!);
    expect(first.getByText("Question 1.3.3?")).toBeInTheDocument();
    expect(first.getByText("Not evidenced")).toHaveClass("audit-verdict");
    expect(first.getByText("Not reviewed")).toBeInTheDocument();
  });

  it("gives the credit and the licence, a link opening in a new tab, under the rows", async () => {
    open({ audit: isaOn() });
    const audit = await auditSection();
    const credit = audit.getByText("© 2026 ENX Association.");
    expect(credit).toHaveClass("muted");
    const licence = audit.getByRole("link", { name: "CC BY-ND 4.0" });
    expect(licence.parentElement).toHaveTextContent(/^Licence: CC BY-ND 4\.0$/);
    expect(licence).toHaveAttribute("href", ISA.licence_url);
    expect(licence).toHaveAttribute("target", "_blank");
    expect(licence).toHaveAttribute("rel", "noreferrer");
    const list = audit.getByRole("list", { name: "VDA ISA 2027.1 Controls" });
    expect(list.compareDocumentPosition(credit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("clears the panel's Control as the page goes", async () => {
    const {
      panel: { setContext },
      unmount,
    } = open({ audit: isaOn() }, {}, "admin", "/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    await vi.waitFor(() =>
      expect(setContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ control: expect.objectContaining({ catalogue: ISA }) }),
      ),
    );
    unmount();
    expect(setContext).toHaveBeenLastCalledWith(null);
  });
});

describe("focusing a Control (spec #341, slice 7a)", () => {
  beforeEach(() => {
    resetClerk();
    clerk.auth.isSignedIn = true;
    clerk.auth.sessionId = "sess_1";
    clerk.auth.orgId = TEAM;
    clerk.orgNames = { [TEAM]: "Acme" };
  });

  /** Opens `url` in the whole App as a Lead, ISA2027 on, each Control's read answering `control` unless given. */
  function openApp(url: string, control: Routes["control"] = (_, ref) => readOf(ref)) {
    window.history.replaceState(null, "", url);
    serve({
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      overview: () => answer({ audit: isaOn() }),
      control,
    });
    return render(<App />);
  }
  const readOf = (ref: string) =>
    json(200, controlDetail(ref, { reason: `Reason ${ref}`, question: `Question ${ref}?` }));

  const rowButton = async (ref: string) => (await rowOf(ref)).getByRole("button");
  const panel = () => screen.queryByRole("complementary", { name: "Ask Warden" });
  const cardOf = (ref: string) =>
    within(panel()!).queryByRole("region", { name: `Question ${ref}?` });

  it("clicking a row puts it in the address in place, marks it current and opens a closed panel with its card", async () => {
    openApp("/overview");
    const button = await rowButton("1.3.3");
    expect(panel()).toBeNull();
    const entries = history.length;

    await userEvent.click(button);
    expect(address()).toBe("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    expect(history.length).toBe(entries);
    expect(button).toHaveAttribute("aria-current", "true");
    expect(await rowButton("1.3.4")).not.toHaveAttribute("aria-current");
    expect(cardOf("1.3.3")).toBeVisible();
    expect(await within(cardOf("1.3.3")!).findByText("Reason 1.3.3")).toBeVisible();
  });

  it("a direct link to 1.3.4 selects it and opens its card", async () => {
    openApp("/overview?catalogue=vda-isa-2027.1&control=1.3.4");
    expect(await screen.findByRole("complementary", { name: "Ask Warden" })).toBeVisible();
    expect(await rowButton("1.3.4")).toHaveAttribute("aria-current", "true");
    expect(await within(cardOf("1.3.4")!).findByText("Reason 1.3.4")).toBeVisible();
    expect(address()).toBe("/overview?catalogue=vda-isa-2027.1&control=1.3.4");
  });

  // Which addresses name a Control the answer holds is focusedControl's, in overview.test.ts.
  // With no Control to open, the anchor is all the link has left, so it stays (#1571).
  it("a link to a Control the answer doesn't hold selects nothing, opens nothing, and only its params leave the address, not its anchor", async () => {
    openApp("/overview?tab=x&catalogue=vda-isa-2027.1&control=9.9.9#notes");
    for (const ref of ["1.3.3", "1.3.4", "4.1.3", "5.2.4"]) {
      expect(await rowButton(ref)).not.toHaveAttribute("aria-current");
    }
    await vi.waitFor(() => expect(address()).toBe("/overview?tab=x#notes"));
    expect(panel()).toBeNull();
    expect(callsTo("/api/vouch/catalogues/vda-isa-2027.1/controls/9.9.9")).toHaveLength(0);
  });

  // The anchor goes, so the address opens on the Control (#1550); the #journey and #audit cases are the page's, above.
  it("selecting a row changes only the Control in the address, keeping its other params and the entry's state, and drops its anchor", async () => {
    openApp("/overview?tab=x#notes");
    const button = await rowButton("1.3.3");
    history.replaceState({ kept: true }, "", location.href);

    await userEvent.click(button);
    expect(address()).toBe("/overview?tab=x&catalogue=vda-isa-2027.1&control=1.3.3");
    expect(history.state).toEqual({ kept: true });
  });

  it("a Team switch drops the focus, so a panel closed on the old Team stays closed on the new one", async () => {
    const { rerender } = openApp("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await userEvent.click(screen.getByRole("button", { name: "Close Ask Warden" }));
    expect(panel()).toBeNull();

    clerk.auth.orgId = "org_b";
    clerk.orgNames = { ...clerk.orgNames, org_b: "Bluebird" };
    serve({
      me: meIn("org_b", "lead", { userId: "user_ada" }),
      overview: () => json(200, { ...overview({ audit: isaOn() }), team: "org_b" }),
      control: (_, ref) => readOf(ref),
    });
    rerender(<App />);
    await vi.waitFor(() => expect(callsTo("/api/overview").length).toBeGreaterThanOrEqual(2));
    expect(await rowButton("1.3.3")).not.toHaveAttribute("aria-current");
    expect(address()).toBe("/overview");
    expect(panel()).toBeNull();
  });

  it("the card's ✕ removes the focus from the address, and the panel stays open", async () => {
    openApp("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await userEvent.click(
      within(cardOf("1.3.3")!).getByRole("button", { name: "Clear the focus" }),
    );
    expect(address()).toBe("/overview");
    expect(panel()).toBeVisible();
    expect(cardOf("1.3.3")).toBeNull();
    expect(await rowButton("1.3.3")).not.toHaveAttribute("aria-current");
    expect(within(panel()!).getByText(/^Talking about:/)).toHaveTextContent(
      /^Talking about: view: Overview$/,
    );
  });

  // Selecting dropped the anchor (#1550), so ✕ has none to bring back (#1571).
  it("opened at #journey, a Control selected and then cleared with the card's ✕ leaves no anchor (#1571)", async () => {
    // jsdom has no scrollIntoView, and the page lands on #journey as it opens.
    Element.prototype.scrollIntoView = vi.fn();
    onTestFinished(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });
    openApp("/overview#journey");
    await userEvent.click(await rowButton("1.3.3"));
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await userEvent.click(
      within(cardOf("1.3.3")!).getByRole("button", { name: "Clear the focus" }),
    );
    expect(await rowButton("1.3.3")).not.toHaveAttribute("aria-current");
    expect(address()).toBe("/overview");
  });

  it("when the card's read is newer than the row, the Overview asks again once, and the row shows what the card does", async () => {
    const reviewed = { verdict: "not_evidenced", review_state: "reviewed" } as const;
    const answers = [isaOn(), isaOn({ controls: [auditRow("1.3.3", reviewed)] })];
    window.history.replaceState(null, "", "/overview");
    serve({
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      overview: () => answer({ audit: answers.shift() ?? isaOn() }),
      control: (_, ref) => json(200, controlDetail(ref, reviewed)),
    });
    render(<App />);
    const row = await rowOf("1.3.3");
    expect(row.getByText("Not reviewed")).toBeVisible();

    await userEvent.click(row.getByRole("button"));
    expect(await row.findByText("Reviewed")).toBeVisible();
    expect(within(cardOf("1.3.3")!).getByText("Reviewed")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callsTo("/api/overview")).toHaveLength(2);
  });

  it("a read that agrees with the row asks the Overview nothing more", async () => {
    openApp("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(await within(cardOf("1.3.3")!).findByText("Reason 1.3.3")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callsTo("/api/overview")).toHaveLength(1);
  });

  it("a read that answers after the focus moved to another Control doesn't show on that Control's card", async () => {
    const late = deferred<Response>();
    openApp("/overview", (_, ref) => (ref === "1.3.3" ? late.promise : readOf(ref)));
    await userEvent.click(await rowButton("1.3.3"));
    expect(await within(cardOf("1.3.3")!).findByText("Loading the Control…")).toBeVisible();

    await userEvent.click(await rowButton("1.3.4"));
    expect(await within(cardOf("1.3.4")!).findByText("Reason 1.3.4")).toBeVisible();
    late.resolve(readOf("1.3.3"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(panel()!).queryByText("Reason 1.3.3")).toBeNull();
    expect(cardOf("1.3.3")).toBeNull();
    expect(within(cardOf("1.3.4")!).getByText("Reason 1.3.4")).toBeVisible();
  });

  // Slice 7b: a Lead's review in the card, and the row after it (story 7).
  const REVIEWS_133 = "/api/vouch/catalogues/vda-isa-2027.1/controls/1.3.3/reviews";
  const confirmed133 = () =>
    json(
      201,
      controlDetail("1.3.3", {
        reason: "Reason 1.3.3",
        review_state: "reviewed",
        reviewed_verdict: "not_evidenced",
        reviews: [
          {
            id: "r-1",
            worked_out_verdict: "not_evidenced",
            outcome: "confirmed",
            verdict: "not_evidenced",
            reason: null,
            reviewed_by: "user_ada",
            reviewed_at: "2026-11-25T10:30:00Z",
          },
        ],
      }),
    );
  const confirmIn = async (card: HTMLElement) => {
    await userEvent.click(await within(card).findByRole("button", { name: "Confirm" }));
    await userEvent.click(
      within(within(card).getByRole("form")).getByRole("button", { name: "Confirm" }),
    );
  };

  it("after a review in the card, the Overview asks again once, and the row shows the new review state", async () => {
    const answers = [isaOn(), isaOn({ controls: [reviewedRow("1.3.3", "not_evidenced")] })];
    window.history.replaceState(null, "", "/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    serve({
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      overview: () => answer({ audit: answers.shift() ?? isaOn() }),
      control: (_, ref) => readOf(ref),
      review: confirmed133,
    });
    render(<App />);
    const row = await rowOf("1.3.3");
    expect(row.getByText("Not reviewed")).toBeVisible();
    await confirmIn(await vi.waitFor(() => cardOf("1.3.3")!));

    expect(await within(cardOf("1.3.3")!).findByRole("status")).toHaveTextContent("Confirmed.");
    // The App hands the card the session's userId, so the signed-in Lead's own review reads "By you".
    expect(within(cardOf("1.3.3")!).getByText(/^By you,/)).toBeVisible();
    expect(await row.findByText("Reviewed")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(callsTo(REVIEWS_133)).toHaveLength(1);
    expect(callsTo("/api/overview")).toHaveLength(2);
  });

  it("a review's answer that arrives after the focus moved to another Control doesn't show on that Control's card, and the Overview still asks again", async () => {
    const late = deferred<Response>();
    openApp("/overview?catalogue=vda-isa-2027.1&control=1.3.3");
    serve({
      me: meIn(TEAM, "lead", { userId: "user_ada" }),
      overview: () => answer({ audit: isaOn() }),
      control: (_, ref) => readOf(ref),
      review: () => late.promise,
    });
    await confirmIn(await vi.waitFor(() => cardOf("1.3.3")!));
    await vi.waitFor(() => expect(callsTo(REVIEWS_133)).toHaveLength(1));

    await userEvent.click(await rowButton("1.3.4"));
    const card134 = within(cardOf("1.3.4")!);
    expect(await card134.findByText("Reason 1.3.4")).toBeVisible();
    late.resolve(confirmed133());
    await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(2));
    expect(card134.queryByRole("status")).toBeNull();
    expect(card134.queryByText("Confirmed: Not evidenced")).toBeNull();
    expect(card134.getByText("No reviews yet.")).toBeVisible();
    expect(cardOf("1.3.3")).toBeNull();
  });

  // #395: an answer asked for again that no longer holds the focused Control says so, under the page's heading.
  describe("when an answer asked for again no longer holds the focused Control (#395)", () => {
    /** ISA2027 still on, with every row but 1.3.3. */
    const without133 = () =>
      isaOn({ controls: ["1.3.4", "4.1.3", "5.2.4"].map((ref) => auditRow(ref)) });
    const card133 = () => screen.queryByRole("region", { name: "Question 1.3.3?" });

    /** Opens 1.3.3's card from a link as a Lead; the Overview answers ISA2027 on, then `next`. */
    function openThen(next: AuditAnswer, routes: Routes = {}) {
      const answers = [isaOn(), next];
      window.history.replaceState(null, "", "/overview?catalogue=vda-isa-2027.1&control=1.3.3");
      serve({
        me: meIn(TEAM, "lead", { userId: "user_ada" }),
        overview: () => answer({ audit: answers.length > 1 ? answers.shift()! : answers[0]! }),
        control: (_, ref) => readOf(ref),
        review: confirmed133,
        ...routes,
      });
      render(<App />);
      // The card once it shows; null once the notice has replaced it (a read newer than the row asks again at once),
      // which closes a floating panel.
      return vi.waitFor(() => {
        const card = card133();
        if (card === null && screen.queryByRole("alert") === null) throw new Error("Not yet");
        return card!;
      });
    }

    /** The notice reads `words` exactly, as the page's alert under its heading, and 1.3.3's card is gone. */
    async function expectNotice(words: string) {
      const notice = await screen.findByText(words);
      expect(notice.textContent).toBe(words);
      expect(notice).toHaveAttribute("role", "alert");
      expect(notice).toHaveClass("notice");
      const heading = screen.getByRole("heading", { level: 1, name: "Overview" });
      const audit = screen.getByRole("region", { name: "Are we ready for the audit?" });
      expect(
        heading.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(notice.compareDocumentPosition(audit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await vi.waitFor(() => expect(card133()).toBeNull());
    }

    /**
     * Opens 1.3.3's card with a read newer than its row, which asks the Overview's answer again with nothing pressed in
     * the card; that answer waits for `late`, so a test can put focus somewhere before the notice shows.
     */
    async function openWithLateRefresh() {
      const late = deferred<Response>();
      let asked = 0;
      await openThen(without133(), {
        overview: () => (++asked === 1 ? answer({ audit: isaOn() }) : late.promise),
        control: (_, ref) => json(200, controlDetail(ref, { review_state: "reviewed" })),
      });
      await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(2));
      return late;
    }

    it("a confirm stored, then no Catalogue in the answer: the notice says it's stored and the Catalogue is off", async () => {
      await confirmIn(await openThen(NO_CATALOGUE));
      await expectNotice(
        "Confirmed. Your review of 1.3.3 is stored, but VDA ISA 2027.1 is off now, so the Overview doesn't show it.",
      );
      expect(address()).toBe("/overview");
    });

    it("a review with no answer, then no Catalogue: the notice says only that the Catalogue is off, not that it's stored", async () => {
      await confirmIn(
        await openThen(NO_CATALOGUE, {
          review: () => Promise.reject(new TypeError("Failed to fetch")),
        }),
      );
      await expectNotice("1.3.3 is no longer on the Overview: VDA ISA 2027.1 is off now.");
    });

    it("a read newer than the row, with no review, then no Catalogue: the notice says the Catalogue is off", async () => {
      await openThen(NO_CATALOGUE, {
        control: (_, ref) => json(200, controlDetail(ref, { review_state: "reviewed" })),
      });
      await expectNotice("1.3.3 is no longer on the Overview: VDA ISA 2027.1 is off now.");
    });

    it.each<[string, (card: HTMLElement) => Promise<void>, string, Routes]>([
      [
        "a stored review",
        confirmIn,
        "Confirmed. Your review of 1.3.3 is stored, but the Overview no longer shows it.",
        {},
      ],
      [
        "no review (a read newer than the row)",
        async () => {},
        "1.3.3 is no longer on the Overview.",
        { control: (_, ref) => json(200, controlDetail(ref, { review_state: "reviewed" })) },
      ],
    ])(
      "with the Catalogue still listed but not the row, after %s, the notice doesn't say it's off",
      async (_, step, words, routes) => {
        await step(await openThen(without133(), routes));
        await expectNotice(words);
      },
    );

    // Which shown states cover the page is the panel reducer's "uncover", in panel.test.ts.
    it.each<[number, string, "floating" | "pinned", string | null]>([
      [1024, "closes the floating panel", "floating", null],
    ])("at %ipx the notice %s, so it can be read", async (width, _, chosen, shownAfter) => {
      window.innerWidth = width;
      onTestFinished(() => {
        window.innerWidth = 1024;
      });
      localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode: chosen, width: 400 }));
      await confirmIn(await openThen(NO_CATALOGUE));
      const words =
        "Confirmed. Your review of 1.3.3 is stored, but VDA ISA 2027.1 is off now, so the Overview doesn't show it.";
      await expectNotice(words);
      await vi.waitFor(() => expect(panel()?.dataset.shown ?? null).toBe(shownAfter));
    });

    // #492: a pinned panel stays, but the card that had focus goes with its Control, so focus would fall to <body>.
    describe("at 1600px, with the panel pinned (#492)", () => {
      const PINNED = JSON.stringify({ mode: "pinned", width: 400 });
      beforeEach(() => {
        window.innerWidth = 1600;
        localStorage.setItem("warden.askWardenPanel", PINNED);
      });
      afterEach(() => {
        window.innerWidth = 1024;
      });

      it("with focus in the card, the panel stays pinned, the notice takes focus, and the stored choice stays", async () => {
        const card = await openThen(without133());
        await confirmIn(card);
        // The card's Done line takes focus, in the panel, before the Overview's answer comes back.
        await vi.waitFor(() =>
          expect(card).toContainElement(document.activeElement as HTMLElement),
        );
        const words =
          "Confirmed. Your review of 1.3.3 is stored, but the Overview no longer shows it.";
        await expectNotice(words);
        const notice = screen.getByText(words);
        await vi.waitFor(() => expect(document.activeElement).toBe(notice));
        expect(panel()?.dataset.shown).toBe("pinned");
        expect(localStorage.getItem("warden.askWardenPanel")).toBe(PINNED);

        await userEvent.tab();
        expect(document.activeElement).toBe(await rowButton("1.3.4"));
      });

      it.each<[string, () => Promise<HTMLElement> | HTMLElement]>([
        [
          "the panel's chat input",
          () => within(panel()!).getByRole("textbox", { name: "Message" }),
        ],
      ])("with focus in %s, the notice leaves focus where it was", async (_, target) => {
        const late = await openWithLateRefresh();
        const focused = await target();
        focused.focus();

        late.resolve(answer({ audit: without133() }));
        await expectNotice("1.3.3 is no longer on the Overview.");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(panel()?.dataset.shown).toBe("pinned");
        expect(document.activeElement).toBe(focused);
      });
    });

    // #453: focus in a panel the notice closes would fall to <body>, and the first Tab to the closed Ask Warden button.
    it.each<[number, string]>([[1024, "closes the floating panel and takes focus"]])(
      "at %ipx, with focus in the card, the notice %s",
      async (width) => {
        window.innerWidth = width;
        onTestFinished(() => {
          window.innerWidth = 1024;
        });
        localStorage.setItem(
          "warden.askWardenPanel",
          JSON.stringify({ mode: "floating", width: 400 }),
        );
        const card = await openThen(without133());
        await confirmIn(card);
        // The card's Done line takes focus, in the panel, before the Overview's answer comes back.
        await vi.waitFor(() =>
          expect(card).toContainElement(document.activeElement as HTMLElement),
        );
        const words =
          "Confirmed. Your review of 1.3.3 is stored, but the Overview no longer shows it.";
        await expectNotice(words);
        const notice = screen.getByText(words);
        await vi.waitFor(() => expect(panel()).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(notice));
        await userEvent.tab();
        expect(document.activeElement).toBe(await rowButton("1.3.4"));
      },
    );

    it("with focus on the page, not in the panel, the notice closes the panel and leaves focus where it was", async () => {
      const late = await openWithLateRefresh();
      const row = await rowButton("1.3.4");
      row.focus();

      late.resolve(answer({ audit: without133() }));
      await expectNotice("1.3.3 is no longer on the Overview.");
      await vi.waitFor(() => expect(panel()).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.activeElement).toBe(row);
    });

    it("a review's 201 that lands after the focus moved to 1.3.4, then an answer without 1.3.3: no notice, and 1.3.4's card stays", async () => {
      const late = deferred<Response>();
      await confirmIn(await openThen(without133(), { review: () => late.promise }));
      await vi.waitFor(() => expect(callsTo(REVIEWS_133)).toHaveLength(1));

      await userEvent.click(await rowButton("1.3.4"));
      expect(await within(cardOf("1.3.4")!).findByText("Reason 1.3.4")).toBeVisible();
      late.resolve(confirmed133());
      await vi.waitFor(() => expect(callsTo("/api/overview")).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(within(cardOf("1.3.4")!).getByText("Reason 1.3.4")).toBeVisible();
    });

    it("clearing the focus with ✕, or selecting another row, shows no notice", async () => {
      const card = await openThen(without133());
      await userEvent.click(await rowButton("1.3.4"));
      expect(await within(cardOf("1.3.4")!).findByText("Reason 1.3.4")).toBeVisible();
      expect(card).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();

      await userEvent.click(
        within(cardOf("1.3.4")!).getByRole("button", { name: "Clear the focus" }),
      );
      expect(cardOf("1.3.4")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("a link to a Control the first answer doesn't hold shows no notice", async () => {
      openApp("/overview?catalogue=vda-isa-2027.1&control=9.9.9");
      await vi.waitFor(() => expect(address()).toBe("/overview"));
      await rowButton("1.3.3");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("after the notice shows, selecting a Control row removes it", async () => {
      await openThen(without133(), {
        control: (_, ref) =>
          json(200, controlDetail(ref, ref === "1.3.3" ? { review_state: "reviewed" } : {})),
      });
      await expectNotice("1.3.3 is no longer on the Overview.");
      await userEvent.click(await rowButton("1.3.4"));
      expect(screen.queryByText("1.3.3 is no longer on the Overview.")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(cardOf("1.3.4")).toBeVisible();
    });
  });
});

describe("waiting and refusals", () => {
  it("shows Loading Overview… until the answer arrives, asking with the session token", async () => {
    const late = deferred<Response>();
    open({}, { overview: () => late.promise });
    expect(screen.getByText("Loading Overview…")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "The journey" })).not.toBeInTheDocument();
    late.resolve(answer());
    expect(await screen.findByRole("list", { name: "The journey" })).toBeInTheDocument();
    expect(screen.queryByText("Loading Overview…")).not.toBeInTheDocument();
    expect(callsTo("/api/overview")[0]?.[1]).toEqual({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });
  });

  it("says the server isn't answering when it can't be reached, and Retry asks again", async () => {
    let answered = 0;
    open(
      {},
      {
        overview: () => {
          answered += 1;
          if (answered === 1) throw new TypeError("Failed to fetch");
          return answer();
        },
      },
    );
    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "The journey" })).toBeInTheDocument();
  });

  it("counts a body that doesn't parse as not answering", async () => {
    open({}, { overview: () => json(200, { ...overview(), level: "expert" }) });
    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
  });

  // The refusals' words are the shared CallRefused's, also proven on Findings (Findings.test.tsx), which spec #1275 is
  // changing; these stay until it lands, so the page's wiring stays proven.
  it("shows the too-many-attempts notice on a 429", async () => {
    open(
      {},
      {
        overview: () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "12" }),
      },
    );
    expect(
      await screen.findByText("Too many sign-in attempts. Try again in 12 seconds."),
    ).toBeInTheDocument();
  });

  it("asks to choose a Team on a 403", async () => {
    open({}, { overview: () => json(403, { error: "Choose a Team first" }) });
    expect(
      await screen.findByText("Choose a Team first, from the switcher above."),
    ).toBeInTheDocument();
  });

  it("says the Team wasn't created on Warden on a 409", async () => {
    open({}, { overview: () => json(409, { error: "Open it first" }) });
    expect(
      await screen.findByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "The journey" })).not.toBeInTheDocument();
  });

  it("ends the session on a 401", async () => {
    const props = open({}, { overview: () => json(401, { error: "Not signed in" }) });
    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
  });

  it("after three more answers about another Team, says the server isn't answering", async () => {
    open({}, { overview: () => answer({ team: "org_b", open_now: 99 }) });
    expect(
      await screen.findByText("Warden's server isn't answering", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(callsTo("/api/overview")).toHaveLength(4);
    expect(screen.queryByText(/99/)).not.toBeInTheDocument();
  });

  // useOverview's own: it reads the answer's Team.
  it("asks again when the answer is about another Team, and never shows it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const answers = [answer({ team: "org_b", open_now: 99 }), answer()];
      open({}, { overview: () => answers.shift() ?? answer() });
      await vi.advanceTimersByTimeAsync(250);
      expect(
        await screen.findByText("Open Findings went from 0 to 7 in 30 days; fix rate 9%."),
      ).toBeInTheDocument();
      expect(callsTo("/api/overview")).toHaveLength(2);
      expect(screen.queryByText(/99/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
