// Me's Connect step (Guard Local spec #562, story 4; #910): a person with a Laptop profile sees how to install Guard
// Local and log in, in the typed-link form's place, with the page's origin and their Team's id in the commands. A link
// they already have still shows; a person without a profile keeps the form. Their Your sessions line says "connect".
// Each case renders MePage alone with spy props, as Me.test.tsx does; the call itself is me-laptop-profile.test.ts's.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_WAIT_MS } from "../src/bounded-wait.ts";
import { HEADER_NOTHING_STARTED } from "../src/first-day.ts";
import { MePage } from "../src/Me.tsx";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { answersRead } from "./fake-timeouts.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const NOT_LINKED = { linked: false, sessions: [], more: false, findings: [], hasDevice: false };
const TYPED_LINK = {
  pseudonym: "ab12cd34".repeat(8),
  linkedAt: "2026-11-30T09:00:00.000Z",
  verified: false,
};
const UNVERIFIED =
  "Unverified: you typed this user name in. Logging in with Guard Local verifies it.";
/** The line under the install command: running it again is how a laptop updates (#1682, docs/guard-local.md, Upgrading). */
const UPDATE_LINE =
  "Run it again to update Guard Local in place; the laptop stays linked. After updating from 0.2.0 or earlier, run the login command below once to add the hook.";
const HAS_PROFILE = { hasLaptopProfile: true };
const NO_PROFILE = { hasLaptopProfile: false };
const HAS_PROFILE_409 = {
  error: "You have a Laptop profile, so your laptop links when you log in with Guard Local.",
  code: "has_laptop_profile",
};

/**
 * Renders MePage as a Member, in the Team `at.team` names (org_a to start), with the first day shown, no link and no
 * sessions unless `routes` says otherwise; the function it returns moves the page to another Team. The first-day start
 * is given as the shell gives it: for an Admin, nothing started (#1358); for a Member, a Team that has run a Scan whose
 * Findings they opened (#1533), so their path opens at step 2, where the Connect step is (#1378).
 */
function renderMe(routes: Routes, at = { team: "org_a" }, role: Role = "member") {
  serve({
    me: () => meIn(at.team, role)(),
    firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
    pseudonymLink: () => json(200, { link: null }),
    mySessions: () => json(200, NOT_LINKED),
    ...routes,
  });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: at.team, role, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
    firstDayStart:
      role === "admin"
        ? HEADER_NOTHING_STARTED
        : { ...HEADER_NOTHING_STARTED, scanRun: true, findingsSeen: true },
  };
  const { rerender } = render(<MePage {...props} />);
  return (team: string) => {
    at.team = team;
    rerender(<MePage {...props} me={{ ...props.me, team }} />);
  };
}

const firstDay = async () => within(await screen.findByRole("region", { name: "Your first day" }));
/** The Connect step's heading: an h4 inside a Member's step 2 (#1378), an h3 in an Admin's card under Your sessions. */
const connectHeading = () => screen.queryByRole("heading", { name: "Connect your laptop" });
/** The Connect step's heading once it shows, in `scope`: a Member's step 2 waits for Your sessions' answer (#1556). */
const findConnectHeading = (scope: Pick<typeof screen, "findByRole"> = screen) =>
  scope.findByRole("heading", { name: "Connect your laptop" });
/** The first-day path's step card: the one region inside Your first day, named by its step's title. */
const stepCard = async () => within((await firstDay()).getAllByRole("region")[0]!);
const userNameField = () => screen.queryByRole("textbox", { name: "Your laptop user name" });
const yourSessions = () => screen.findByRole("region", { name: "Your sessions" });

describe("the Connect step", () => {
  it("shows a person with a Laptop profile the install and login commands in the path's step 2, with the page's origin and their Team's id, and the /device link", async () => {
    renderMe({ myLaptopProfile: () => json(200, HAS_PROFILE) });
    await firstDay();
    // The Connect step sits in step 2's card (#1378), under the card's title.
    const section = await stepCard();

    expect(section.getByRole("heading", { level: 3 })).toHaveTextContent("Link your laptop");
    expect(
      await section.findByRole("heading", { name: "Connect your laptop" }),
    ).toBeInTheDocument();
    expect(
      section.getByText(
        "Your Team gave you a Laptop profile, so Guard Local runs on the laptop you code on (Linux or macOS). Run these in a terminal there, as yourself, not with sudo.",
      ),
    ).toBeInTheDocument();
    const steps = within(section.getByRole("list", { name: "Connect your laptop" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    const origin = location.origin;
    expect(steps).toEqual([
      `Install or update Guard Local:curl -fsSL ${origin}/api/guard-local/install.sh | shCopy install command${UPDATE_LINE}`,
      `Link it to you:guard-local login --team org_aCopy login commandIt asks whether this is a Company device or a Personal device, then shows a code. Enter the code at ${origin}/device, signed in to Warden.`,
    ]);
    // Each command is mono, in a block of its own; the update line names no command of its own, as a login needs the
    // Team's id the login step's block carries (#1682).
    expect(
      section
        .getAllByText(/^(curl|guard-local) /)
        .map((command) => [command.textContent, command.tagName, command.closest("pre") !== null]),
    ).toEqual([
      [`curl -fsSL ${origin}/api/guard-local/install.sh | sh`, "CODE", true],
      ["guard-local login --team org_a", "CODE", true],
    ]);
    expect(section.getByRole("link", { name: `${origin}/device` })).toHaveAttribute(
      "href",
      "/device",
    );
  });

  it("shows a person with a profile and no link no typed-link form, no How do I find it?, and no Link your laptop heading but the card's title", async () => {
    renderMe({ myLaptopProfile: () => json(200, HAS_PROFILE) });
    await firstDay();
    await screen.findByRole("heading", { name: "Connect your laptop" });

    expect(userNameField()).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link" })).not.toBeInTheDocument();
    expect(screen.queryByText("How do I find it?")).not.toBeInTheDocument();
    expect(screen.getAllByRole("heading", { name: "Link your laptop" })).toHaveLength(1);
  });

  it("still shows a person with a profile their typed link and its Unverified line, with no form", async () => {
    renderMe({
      myLaptopProfile: () => json(200, HAS_PROFILE),
      pseudonymLink: () => json(200, { link: TYPED_LINK }),
    });
    const section = await firstDay();

    expect(await section.findByText(/^Linked on /)).toHaveTextContent(/the pseudonym ab12cd34\.$/);
    expect(section.getByText(UNVERIFIED)).toBeInTheDocument();
    expect(await findConnectHeading(section)).toBeInTheDocument();
    expect(userNameField()).not.toBeInTheDocument();
  });

  it("shows a person without a profile the Link step's form, and no Connect step", async () => {
    renderMe({ myLaptopProfile: () => json(200, NO_PROFILE) });
    await firstDay();

    expect(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
    ).toBeInTheDocument();
    expect(connectHeading()).not.toBeInTheDocument();
  });

  it.each<[string, Routes["myLaptopProfile"]]>([
    ["a 5xx", () => json(500, { error: "boom" })],
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])(
    "makes a refused profile read (%s) the page's refusal, with Retry, and shows neither the form nor the step",
    async (_, answer) => {
      renderMe({ myLaptopProfile: answer });

      expect(await screen.findByRole("alert")).toHaveTextContent("Warden's server isn't answering");
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
      expect(userNameField()).not.toBeInTheDocument();
      expect(connectHeading()).not.toBeInTheDocument();
    },
  );
});

describe("a typed link from someone given a profile while Me is open", () => {
  it("reads the page again on a 409 has_laptop_profile: the form goes and the Connect step shows, with no reload", async () => {
    const answers = [NO_PROFILE, HAS_PROFILE];
    renderMe({
      myLaptopProfile: () => json(200, answers.shift() ?? HAS_PROFILE),
      claimPseudonym: () =>
        json(409, {
          error:
            "You have a Laptop profile, so your laptop links when you log in with Guard Local.",
          code: "has_laptop_profile",
        }),
    });
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    await userEvent.click(screen.getByRole("button", { name: "Link" }));

    expect(await screen.findByRole("heading", { name: "Connect your laptop" })).toBeInTheDocument();
    expect(userNameField()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(callsTo("/api/me/laptop-profile")).toHaveLength(2);
  });

  it("keeps Link busy until the page is read again, so a second press sends nothing, then focuses the Connect step's heading", async () => {
    const reread = deferred<Response>();
    const answers: (() => Response | Promise<Response>)[] = [
      () => json(200, NO_PROFILE),
      () => reread.promise,
    ];
    renderMe({
      myLaptopProfile: () => (answers.shift() ?? (() => json(200, HAS_PROFILE)))(),
      claimPseudonym: () => json(409, HAS_PROFILE_409),
    });
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    const link = screen.getByRole("button", { name: "Link" });
    await userEvent.click(link);
    await vi.waitFor(() => expect(callsTo("/api/me/laptop-profile")).toHaveLength(2));

    expect(link).toHaveAttribute("aria-busy", "true");
    await userEvent.click(link);
    expect(callsTo("/api/me/pseudonym").filter(([, init]) => init?.method === "PUT")).toHaveLength(
      1,
    );

    reread.resolve(json(200, HAS_PROFILE));
    // The heading shows in one commit; Me moves focus to it in an effect after that commit, which can run after
    // findByRole has returned. So the focus is waited for, not read once (#1597).
    const heading = await findConnectHeading();
    await vi.waitFor(() => expect(heading).toHaveFocus());
    expect(userNameField()).not.toBeInTheDocument();
  });

  it("says so under the form when the page read again still shows no profile, and frees Link", async () => {
    renderMe({
      myLaptopProfile: () => json(200, NO_PROFILE),
      claimPseudonym: () => json(409, HAS_PROFILE_409),
    });
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    await userEvent.click(screen.getByRole("button", { name: "Link" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your Laptop profile changed while this page was open. Press Link to try again.",
    );
    expect(callsTo("/api/me/laptop-profile")).toHaveLength(2);
    expect(userNameField()).toHaveValue("ada");
    expect(screen.getByRole("button", { name: "Link" })).not.toHaveAttribute("aria-busy");
    expect(connectHeading()).not.toBeInTheDocument();
  });

  it.each<[string, Partial<Routes>]>([
    ["the first-day read answers a 5xx", { firstDay: () => json(500, { error: "boom" }) }],
    [
      "the link read gets no answer",
      { pseudonymLink: () => Promise.reject(new TypeError("Failed to fetch")) },
    ],
    ["the profile read answers a 5xx", { myLaptopProfile: () => json(500, { error: "boom" }) }],
  ])(
    "keeps the page shown when the read again is refused (%s), and says so under the form",
    async (_, refusedAgain) => {
      // Each read answers as the page opens, then as `refusedAgain` says when the page is read again.
      const answers: Required<Pick<Routes, "firstDay" | "pseudonymLink" | "myLaptopProfile">> = {
        firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
        pseudonymLink: () => json(200, { link: null }),
        myLaptopProfile: () => json(200, NO_PROFILE),
      };
      const read = (name: keyof typeof answers) => () => {
        const first = answers[name];
        answers[name] = refusedAgain[name] ?? first;
        return first();
      };
      renderMe({
        firstDay: read("firstDay"),
        pseudonymLink: read("pseudonymLink"),
        myLaptopProfile: read("myLaptopProfile"),
        claimPseudonym: () => json(409, HAS_PROFILE_409),
      });
      await userEvent.type(
        await screen.findByRole("textbox", { name: "Your laptop user name" }),
        "ada",
      );
      await userEvent.click(screen.getByRole("button", { name: "Link" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "You have a Laptop profile, but Warden's server isn't answering, so the steps to connect your laptop can't show. Press Link to try again.",
      );
      expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
      expect(userNameField()).toHaveValue("ada");
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Link" })).not.toHaveAttribute("aria-busy");
    },
  );

  it("keeps the form, and the server's words, on a 409 pseudonym_taken", async () => {
    renderMe({
      myLaptopProfile: () => json(200, NO_PROFILE),
      claimPseudonym: () =>
        json(409, {
          error: "Someone else in your Team has linked that user name",
          code: "pseudonym_taken",
        }),
    });
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    await userEvent.click(screen.getByRole("button", { name: "Link" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Someone else in your Team has linked that user name.",
    );
    expect(userNameField()).toHaveValue("ada");
    expect(connectHeading()).not.toBeInTheDocument();
    expect(callsTo("/api/me/laptop-profile")).toHaveLength(1);
  });
});

describe("Your sessions, not linked, for a person with a profile", () => {
  it("says to connect the laptop in Your first day", async () => {
    renderMe({ myLaptopProfile: () => json(200, HAS_PROFILE) });

    expect(
      await within(await yourSessions()).findByText(
        "Connect your laptop in Your first day to see your sessions here.",
      ),
    ).toBeInTheDocument();
  });

  it("with the first day hidden, says to show it again, then connect there", async () => {
    renderMe({
      myLaptopProfile: () => json(200, HAS_PROFILE),
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });

    expect(
      await within(await yourSessions()).findByText(
        "Show your first day again, then connect your laptop there to see your sessions here.",
      ),
    ).toBeInTheDocument();
  });
});

// A Member's or a Lead's laptop that logged in with no user name, or with a claim left pending, has a Device and no link
// (#1535): Your sessions says so, from the sessions answer's `hasDevice`, as an Admin's does from their own laptop's
// read (#1224), rather than telling them to connect a laptop they already connected.
describe("Your sessions, not linked, for a Member or a Lead whose laptop is connected (#1535)", () => {
  const CONNECTED_NOT_LINKED =
    "Your laptop is connected, but its user name isn't linked to you yet, so its sessions can't show here.";
  const CONNECT_IN_FIRST_DAY = "Connect your laptop in Your first day to see your sessions here.";
  const SHOW_THEN_CONNECT =
    "Show your first day again, then connect your laptop there to see your sessions here.";
  const firstDayAnswer = (dismissed: boolean) => () =>
    json(200, { dismissed, privacyTier: "details", place: null });

  /** Renders Me as `role` with a Laptop profile, the first day hidden or shown, and the sessions answer's `hasDevice`. */
  function renderConnected(role: Role, dismissed: boolean, hasDevice: boolean) {
    renderMe(
      {
        myLaptopProfile: () => json(200, HAS_PROFILE),
        firstDay: firstDayAnswer(dismissed),
        mySessions: () => json(200, { ...NOT_LINKED, hasDevice }),
      },
      { team: "org_a" },
      role,
    );
  }

  it.each<[string, Role, boolean]>([
    ["a Member, the first day hidden", "member", true],
    ["a Member, the first day shown", "member", false],
    ["a Lead, the first day hidden", "lead", true],
    ["a Lead, the first day shown", "lead", false],
  ])(
    "tells %s, with a Device of their own and no link, that their laptop is connected but not linked",
    async (_, role, dismissed) => {
      renderConnected(role, dismissed, true);

      const section = within(await yourSessions());
      expect(await section.findByText(CONNECTED_NOT_LINKED)).toBeInTheDocument();
      expect(section.queryByText(SHOW_THEN_CONNECT)).not.toBeInTheDocument();
      expect(section.queryByText(CONNECT_IN_FIRST_DAY)).not.toBeInTheDocument();
    },
  );

  it.each<[string, boolean, string]>([
    ["hidden", true, SHOW_THEN_CONNECT],
    ["shown", false, CONNECT_IN_FIRST_DAY],
  ])(
    "keeps a Member's line with no Device of their own, the first day %s",
    async (_, dismissed, line) => {
      renderConnected("member", dismissed, false);

      const section = within(await yourSessions());
      expect(await section.findByText(line)).toBeInTheDocument();
      expect(section.queryByText(CONNECTED_NOT_LINKED)).not.toBeInTheDocument();
    },
  );
});

// The same connected, unlinked laptop in the path's step 2 (#1551): the Connect step says so, under its heading and above
// the paragraph and the commands, so it doesn't read as if nothing were connected; under the heading, a later sessions
// answer that brings or takes the line never moves the heading (#1587). The commands stay, as a second login with a
// user name is how a person links; the heading stays, as Guard's step and `#connect-laptop` lead to it.
const CONNECTED_LINE = "Your laptop is connected, but its user name isn't linked to you yet.";
/** Whether `a` comes before `b` in the page. */
const before = (a: Node, b: Node) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("step 2's Connect step for a Member or a Lead whose laptop is connected (#1551)", () => {
  /** Renders Me as `role` with a Laptop profile, the first day shown, and the sessions answer's `hasDevice`. */
  function renderStep2(role: Role, hasDevice: boolean) {
    renderMe(
      {
        myLaptopProfile: () => json(200, HAS_PROFILE),
        mySessions: () => json(200, { ...NOT_LINKED, hasDevice }),
      },
      { team: "org_a" },
      role,
    );
  }

  it.each<[string, Role]>([
    ["a Member", "member"],
    ["a Lead", "lead"],
  ])(
    "shows %s with a Device of their own and no link the connected line in step 2, under the Connect step's heading and above its paragraph and commands",
    async (_, role) => {
      renderStep2(role, true);
      const card = await stepCard();

      const line = await card.findByText(CONNECTED_LINE);
      const heading = card.getByRole("heading", { level: 4, name: "Connect your laptop" });
      const paragraph = card.getByText(/^Your Team gave you a Laptop profile/);
      const commands = card.getByRole("list", { name: "Connect your laptop" });
      expect(before(heading, line)).toBe(true);
      expect(before(line, paragraph)).toBe(true);
      expect(before(line, commands)).toBe(true);
      expect(card.getByText("guard-local login --team org_a")).toBeInTheDocument();
      // Still not linked, so step 2 isn't Done.
      expect(card.getByText("Step 2 of 2 · optional")).toBeInTheDocument();
    },
  );

  it("shows a Member with no Device of their own step 2 as before, with no connected line", async () => {
    renderStep2("member", false);
    const card = await stepCard();

    await within(await yourSessions()).findByText(
      "Connect your laptop in Your first day to see your sessions here.",
    );
    // Your sessions tells Me it answered in an effect after its line shows, and only then does step 2's Connect step
    // show, so its heading is waited for, not read once (#1612, as #1597).
    expect(
      await card.findByRole("heading", { level: 4, name: "Connect your laptop" }),
    ).toBeInTheDocument();
    expect(card.getByText("guard-local login --team org_a")).toBeInTheDocument();
    expect(card.queryByText(/is connected/)).not.toBeInTheDocument();
  });

  // #1556: the line comes from Your sessions' read, so step 2's Connect step waits for it, inside READ_WAIT_MS (#1588).
  // Shown before it answers, the paragraph and commands would drop under the line when it arrives.
  it("shows no Connect step in step 2 while the sessions read is held, then the heading with the connected line under it once it answers", async () => {
    const sessions = deferred<Response>();
    renderMe(
      {
        myLaptopProfile: () => json(200, HAS_PROFILE),
        mySessions: () => sessions.promise,
      },
      { team: "org_a" },
      "member",
    );
    const card = await stepCard();
    await within(await yourSessions()).findByText("Loading your sessions…");

    expect(card.getByText("Step 2 of 2 · optional")).toBeInTheDocument();
    expect(card.queryByRole("heading", { name: "Connect your laptop" })).not.toBeInTheDocument();
    expect(card.queryByText(/guard-local login/)).not.toBeInTheDocument();

    sessions.resolve(json(200, { ...NOT_LINKED, hasDevice: true }));
    const heading = await card.findByRole("heading", { level: 4, name: "Connect your laptop" });
    // The line is there in the same render as the heading, so nothing under it is shown before it arrives.
    expect(before(heading, card.getByText(CONNECTED_LINE))).toBe(true);
  });

  // #1588: a sessions read that never answers can't hold step 2 empty for good. The Connect step waits at most
  // READ_WAIT_MS, then shows without the line; an answer that lands later brings the line in under the heading (#1587).
  describe("with the sessions read held past READ_WAIT_MS (#1588)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => vi.useRealTimers());

    it("shows the Connect step without the connected line once READ_WAIT_MS passes, then the line under its heading when the read answers", async () => {
      const sessions = deferred<Response>();
      renderMe(
        {
          myLaptopProfile: () => json(200, HAS_PROFILE),
          mySessions: () => sessions.promise,
        },
        { team: "org_a" },
        "member",
      );
      await answersRead();
      // Read at once: the find queries poll on timeouts, which are fake here.
      const path = within(screen.getByRole("region", { name: "Your first day" }));
      const card = within(path.getAllByRole("region")[0]!);
      expect(card.getByText("Step 2 of 2 · optional")).toBeInTheDocument();
      expect(card.queryByRole("heading", { name: "Connect your laptop" })).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS - 1));
      expect(card.queryByRole("heading", { name: "Connect your laptop" })).not.toBeInTheDocument();
      expect(card.queryByText(/guard-local login/)).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(1));
      const heading = card.getByRole("heading", { level: 4, name: "Connect your laptop" });
      expect(card.getByText("guard-local login --team org_a")).toBeInTheDocument();
      expect(card.queryByText(CONNECTED_LINE)).not.toBeInTheDocument();

      sessions.resolve(json(200, { ...NOT_LINKED, hasDevice: true }));
      await answersRead();
      // The same heading, not one mounted anew, with the line under it.
      expect(card.getByRole("heading", { level: 4, name: "Connect your laptop" })).toBe(heading);
      expect(before(heading, card.getByText(CONNECTED_LINE))).toBe(true);
    });

    // #1591: opened at `#connect-laptop`, the page lands on step 2 once its Connect step shows, here when the wait runs
    // out, not when the late answer comes: landing then would move the page under the reader.
    describe("opened at /me#connect-laptop (#1591)", () => {
      // jsdom lays nothing out, so it has no scrollIntoView: each test gives Element one, and records what it was called on.
      const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
      beforeEach(() => {
        scrolled.mockReset();
        Element.prototype.scrollIntoView = scrolled;
        window.history.replaceState(null, "", "/me#connect-laptop");
      });
      afterEach(() => {
        delete (Element.prototype as Partial<Element>).scrollIntoView;
        window.history.replaceState(null, "", "/");
      });

      it("brings step 2's card into view once the Connect step shows, READ_WAIT_MS in, and not again when the read answers after", async () => {
        const sessions = deferred<Response>();
        renderMe({
          myLaptopProfile: () => json(200, HAS_PROFILE),
          mySessions: () => sessions.promise,
        });
        await answersRead();
        const path = within(screen.getByRole("region", { name: "Your first day" }));
        const card = path.getAllByRole("region")[0]!;

        await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS - 1));
        expect(scrolled).not.toHaveBeenCalled();

        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(
          within(card).getByRole("heading", { level: 4, name: "Connect your laptop" }),
        ).toBeInTheDocument();
        expect(scrolled).toHaveBeenCalledTimes(1);
        expect(scrolled.mock.contexts[0]).toBe(card);
        expect(card).toHaveAttribute("id", "connect-laptop");

        sessions.resolve(json(200, { ...NOT_LINKED, hasDevice: true }));
        await answersRead();
        expect(within(card).getByText(CONNECTED_LINE)).toBeInTheDocument();
        expect(scrolled).toHaveBeenCalledTimes(1);
      });
    });
  });

  // A 5xx and no answer at all both reach Your sessions as not answering (`callWarden`, `parsed`), so one case covers
  // a refused read.
  it("shows step 2's Connect step without the connected line when the sessions read is refused", async () => {
    renderMe({
      myLaptopProfile: () => json(200, HAS_PROFILE),
      mySessions: () => json(500, { error: "boom" }),
    });
    const card = await stepCard();

    expect(
      await card.findByRole("heading", { level: 4, name: "Connect your laptop" }),
    ).toBeInTheDocument();
    expect(card.getByText("guard-local login --team org_a")).toBeInTheDocument();
    expect(card.queryByText(CONNECTED_LINE)).not.toBeInTheDocument();
  });
});

// An Admin's Connect step (#1214): under Your sessions, in the card of its own, whenever they have a Laptop profile, so
// Guard's "Connect your laptop" step in Your modules always lands on it. The typed-link part keeps #945's rule.
describe("an Admin's Connect step, under Your sessions", () => {
  /** An Admin's Team start, nothing started, and their own laptop's reads: no Device, no profile in the Team. */
  const ADMIN_START: Routes = {
    installations: () => json(200, { installations: [] }),
    repos: () => json(200, { repos: [] }),
    overview: () => json(500, { error: "boom" }),
    products: () => json(200, { team: "org_a", products: [] }),
    members: () => json(200, { members: [], notOpened: [] }),
    invitations: () => json(200, { invitations: [] }),
    laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
    devices: () => json(200, { devices: [] }),
  };
  const firstDayAnswer = (dismissed: boolean) => () =>
    json(200, { dismissed, privacyTier: "details", place: null });
  const VERIFIED = { ...TYPED_LINK, verified: true };

  /** Renders Me as an Admin with the first-day path shown or hidden, the profile answer and the link given. */
  async function renderAdmin(dismissed: boolean, profile: object, link: object | null = null) {
    renderMe(
      {
        ...ADMIN_START,
        firstDay: firstDayAnswer(dismissed),
        myLaptopProfile: () => json(200, profile),
        pseudonymLink: () => json(200, { link }),
      },
      { team: "org_a" },
      "admin",
    );
    await within(await yourSessions()).findByText(/^(No sessions|Connect|Link)/);
    if (!dismissed) await screen.findByRole("list", { name: "Your steps" });
    else await screen.findByRole("button", { name: "Show your first day again" });
  }
  const linkHeading = () => screen.queryByRole("heading", { level: 3, name: "Link your laptop" });

  // The last column: whether the typed link's lines show beside it, only with the first day hidden, as #945's did.
  it.each<[string, boolean, object | null, boolean]>([
    ["the first-day path shown, no link", false, null, false],
    ["the first day hidden, no link", true, null, false],
    ["the first-day path shown, a verified link", false, VERIFIED, false],
    ["the first day hidden, a verified link", true, VERIFIED, false],
    ["the first-day path shown, a typed link", false, TYPED_LINK, false],
    ["the first day hidden, a typed link", true, TYPED_LINK, true],
  ])(
    "shows an Admin with a profile the Connect step under Your sessions, with %s",
    async (_, dismissed, link, linkedLines) => {
      await renderAdmin(dismissed, HAS_PROFILE, link);

      const heading = connectHeading();
      expect(heading).toHaveAttribute("id", "connect-laptop");
      expect(heading?.closest("section")).toHaveClass("admin-link");
      const following =
        (await yourSessions()).compareDocumentPosition(heading!) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(following).toBeTruthy();
      expect(screen.getByText("guard-local login --team org_a")).toBeInTheDocument();
      expect(userNameField()).not.toBeInTheDocument();
      expect(linkHeading() !== null).toBe(linkedLines);
    },
  );

  it("tells an Admin with a profile to connect below while the first-day path shows", async () => {
    await renderAdmin(false, HAS_PROFILE);

    expect(
      within(await yourSessions()).getByText(
        "Connect your laptop below to see your sessions here.",
      ),
    ).toBeInTheDocument();
  });

  // Your sessions' line follows the same own-Device answer as Guard's laptop step (#1224): a Device of the Admin's own
  // with no link isn't "connect below", which Guard's Done would contradict. Until the Devices read answers, and when
  // it's refused, it's no Device, as for Guard's step.
  describe("Your sessions' line beside the Admin's own laptop (#1224)", () => {
    const CONNECTED_NOT_LINKED =
      "Your laptop is connected, but its user name isn't linked to you yet, so its sessions can't show here.";
    const CONNECT_BELOW = "Connect your laptop below to see your sessions here.";
    /** A Device of `userId`'s in the Team, never seen. */
    const deviceOf = (userId: string) => ({
      id: "7d3e2c1b-0a9f-4e8d-8c7b-6a5f4e3d2c1b",
      userId,
      kind: "company",
      createdAt: "2026-12-01T09:00:00.000Z",
      lastSeenAt: null,
      latestReport: null,
    });

    /** Renders Me as an Admin (user_1) with a profile and the first-day path shown, the Devices and sessions answers given. */
    function renderWithDevices(devices: () => Response, mySessions = () => json(200, NOT_LINKED)) {
      renderMe(
        {
          ...ADMIN_START,
          firstDay: firstDayAnswer(false),
          myLaptopProfile: () => json(200, HAS_PROFILE),
          devices,
          mySessions,
        },
        { team: "org_a" },
        "admin",
      );
    }
    /** Your sessions once the Devices read has answered, so a line that waits on it has had its chance to change. */
    const sessionsOnceDevicesAnswer = async () => {
      const section = within(await yourSessions());
      await section.findByText(/^(No sessions|Connect|Your laptop)/);
      await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(1));
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      return section;
    };

    it("tells an Admin with a Device of their own and no link that their laptop is connected but not linked, reading sessions once", async () => {
      renderWithDevices(() => json(200, { devices: [deviceOf("user_1")] }));

      const section = within(await yourSessions());
      expect(await section.findByText(CONNECTED_NOT_LINKED)).toBeInTheDocument();
      expect(section.queryByText(CONNECT_BELOW)).not.toBeInTheDocument();
      // The laptop read answering changes only the line: the sessions aren't read again.
      expect(callsTo("/api/me/sessions")).toHaveLength(1);
    });

    it("still tells an Admin to connect below when the only Device in the Team is another person's", async () => {
      renderWithDevices(() => json(200, { devices: [deviceOf("user_2")] }));

      const section = await sessionsOnceDevicesAnswer();
      expect(section.getByText(CONNECT_BELOW)).toBeInTheDocument();
      expect(section.queryByText(CONNECTED_NOT_LINKED)).not.toBeInTheDocument();
    });

    it("still tells an Admin to connect below when the Devices read answers 500", async () => {
      renderWithDevices(() => json(500, { error: "boom" }));

      const section = await sessionsOnceDevicesAnswer();
      expect(section.getByText(CONNECT_BELOW)).toBeInTheDocument();
      expect(section.queryByText(CONNECTED_NOT_LINKED)).not.toBeInTheDocument();
    });

    it("tells an Admin with a Device of their own and a link, with no sessions, that none came yet", async () => {
      renderWithDevices(
        () => json(200, { devices: [deviceOf("user_1")] }),
        () => json(200, { ...NOT_LINKED, linked: true }),
      );

      const section = await sessionsOnceDevicesAnswer();
      expect(
        section.getByText(
          "No sessions yet. They show here once the agent hook sends one from your laptop.",
        ),
      ).toBeInTheDocument();
      expect(section.queryByText(CONNECTED_NOT_LINKED)).not.toBeInTheDocument();
    });
  });

  it("shows an Admin without a profile no Connect step and no link card while the first-day path shows", async () => {
    await renderAdmin(false, NO_PROFILE);

    expect(connectHeading()).not.toBeInTheDocument();
    expect(linkHeading()).not.toBeInTheDocument();
    expect(document.querySelector(".admin-link")).toBeNull();
  });

  it("shows an Admin without a profile the typed-link card once the first day is hidden, with no verified link", async () => {
    await renderAdmin(true, NO_PROFILE);

    expect(linkHeading()).toBeInTheDocument();
    expect(userNameField()).toBeInTheDocument();
    expect(connectHeading()).not.toBeInTheDocument();
  });

  it("shows an Admin without a profile and with a verified link no card", async () => {
    await renderAdmin(true, NO_PROFILE, VERIFIED);

    expect(document.querySelector(".admin-link")).toBeNull();
  });
});

describe("a Team switch", () => {
  it("follows each Team's answer: the form where the person has no profile, the step with that Team's id where they have one", async () => {
    const at = { team: "org_a" };
    const holds = new Set(["org_a", "org_c"]);
    const switchTo = renderMe(
      { myLaptopProfile: () => json(200, { hasLaptopProfile: holds.has(at.team) }) },
      at,
    );
    const loginCommand = () => screen.findByText(/^guard-local login --team /);

    expect(await loginCommand()).toHaveTextContent("guard-local login --team org_a");

    switchTo("org_b");
    expect(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
    ).toBeInTheDocument();
    expect(connectHeading()).not.toBeInTheDocument();

    switchTo("org_a");
    expect(await loginCommand()).toHaveTextContent("guard-local login --team org_a");
    expect(userNameField()).not.toBeInTheDocument();

    switchTo("org_c");
    await vi.waitFor(() => expect(screen.queryByText(/--team org_a$/)).not.toBeInTheDocument());
    expect(await loginCommand()).toHaveTextContent("guard-local login --team org_c");
  });

  // #1592: Your sessions' answer belongs to a Team, so the new Team's step 2 waits for its own, as the first did (#1588).
  describe("with the new Team's sessions read held (#1592)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => vi.useRealTimers());

    it("shows no Connect step in the new Team's step 2 before READ_WAIT_MS, then the heading with the connected line under it once that Team's read answers", async () => {
      const at = { team: "org_a" };
      const orgB = deferred<Response>();
      const switchTo = renderMe(
        {
          myLaptopProfile: () => json(200, HAS_PROFILE),
          mySessions: () => (at.team === "org_b" ? orgB.promise : json(200, NOT_LINKED)),
        },
        at,
      );
      await answersRead();
      // Read at once: the find queries poll on timeouts, which are fake here.
      const card = () =>
        within(
          within(screen.getByRole("region", { name: "Your first day" })).getAllByRole("region")[0]!,
        );
      expect(card().getByText("guard-local login --team org_a")).toBeInTheDocument();

      switchTo("org_b");
      await answersRead();
      expect(card().getByText("Step 2 of 2 · optional")).toBeInTheDocument();
      expect(
        card().queryByRole("heading", { name: "Connect your laptop" }),
      ).not.toBeInTheDocument();
      expect(card().queryByText(/guard-local login/)).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS - 1));
      expect(
        card().queryByRole("heading", { name: "Connect your laptop" }),
      ).not.toBeInTheDocument();

      orgB.resolve(json(200, { ...NOT_LINKED, hasDevice: true }));
      await answersRead();
      // The line is there in the same render as the heading, so nothing under it is shown before it arrives.
      const heading = card().getByRole("heading", { level: 4, name: "Connect your laptop" });
      expect(before(heading, card().getByText(CONNECTED_LINE))).toBe(true);
      expect(card().getByText("guard-local login --team org_b")).toBeInTheDocument();
    });
  });
});
