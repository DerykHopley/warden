// The dashboard's sign-in states, with Clerk's React hooks stubbed and Warden's server faked.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { goTo } from "../src/navigate.ts";
import { TEAM_NOT_CREATED, callsTo, fetchMock, json, meIn, serve } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));
vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  resetClerk();
  vi.mocked(goTo).mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function signIn(sessionId = "sess_1", orgId: string | null = "org_1") {
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = sessionId;
  clerk.auth.orgId = orgId;
  clerk.orgNames = { org_1: "Acme" };
}

function signOut() {
  clerk.auth.isSignedIn = false;
  clerk.auth.sessionId = null;
  clerk.auth.orgId = null;
}

const header = () => within(screen.getByRole("banner"));

/** /api/me's answer, past the user id, to someone in no Team. */
const NO_TEAM_ME = { team: null, role: null, level: null, firstVisit: false, firstDayShown: false };

/** The signed-out overview's four install cards, by their headings, in order. */
const CARD_NAMES = [
  "Read-only GitHub App",
  "Write GitHub App",
  "Agent hook",
  "Sign-in through Clerk and Discord",
];
/** The cards shown, by their headings, in the page's order. */
const cardNames = () =>
  screen
    .queryAllByRole("region")
    .map((card) => within(card).getByRole("heading", { level: 2 }).textContent);
const discordButton = () => screen.queryByRole("button", { name: "Sign in with Discord" });

describe("while Clerk loads", () => {
  const NOTICE = "Sign-in couldn't load. An ad blocker or a lost connection can stop it.";

  beforeEach(() => {
    vi.useFakeTimers();
    clerk.auth.isLoaded = false;
    clerk.status = "loading";
  });
  afterEach(() => vi.useRealTimers());

  it("shows Loading… for 10 seconds, then the notice with Try again, which reloads the page", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(<App />);

    act(() => vi.advanceTimersByTime(9_999));
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalled();
  });

  it("shows the notice at once when Clerk reports that it failed to load", () => {
    clerk.status = "error";
    render(<App />);
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("shows the app, not the notice, once Clerk loads in time", () => {
    const { rerender } = render(<App />);
    act(() => vi.advanceTimersByTime(5_000));
    clerk.auth.isLoaded = true;
    clerk.status = "ready";
    rerender(<App />);
    act(() => vi.advanceTimersByTime(10_000));
    expect(landingHeadline()).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

/** The landing page's headline, which only a signed-out visit to `/` shows (#1284). */
const landingHeadline = () =>
  screen.queryByRole("heading", { level: 1, name: "Secure agents. Secure business." });

describe("signed out at / (#1284)", () => {
  it("shows the landing page, not the signed-out overview, and asks the server nothing", () => {
    render(<App />);
    expect(landingHeadline()).toBeInTheDocument();
    for (const name of CARD_NAMES) {
      expect(screen.queryByRole("region", { name })).not.toBeInTheDocument();
    }
    expect(discordButton()).not.toBeInTheDocument();
    expect(clerk.signInProps).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("at /?sign-in=choose, where its Sign in goes, shows the signed-out overview, whose sign-ins come back to /", () => {
    window.history.replaceState(null, "", "/?sign-in=choose");
    render(<App />);
    expect(landingHeadline()).not.toBeInTheDocument();
    expect(cardNames()).toEqual(CARD_NAMES);
    expect(discordButton()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with email" })).toHaveAttribute(
      "href",
      "/?sign-in=email",
    );
  });
});

describe("signed out (spec #845, stories 1 and 2)", () => {
  it.each(["/?sign-in=choose", "/findings", "/me"])(
    "at %s, shows the signed-out overview: the four cards in order and the Discord button, not Clerk's sign-in",
    (path) => {
      window.history.replaceState(null, "", path);
      render(<App />);
      expect(screen.getByRole("heading", { level: 1, name: "Warden" })).toBeInTheDocument();
      expect(cardNames()).toEqual(CARD_NAMES);
      expect(discordButton()).toBeInTheDocument();
      expect(clerk.signInProps).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("the email form at /?sign-in=email: the h1 and Clerk's sign-in-or-up, with no cards", () => {
    window.history.replaceState(null, "", "/?sign-in=choose");
    render(<App />);
    expect(screen.getByRole("link", { name: "Sign in with email" })).toHaveAttribute(
      "href",
      "/?sign-in=email",
    );
    cleanup();

    window.history.replaceState(null, "", "/?sign-in=email");
    render(<App />);
    expect(screen.getByRole("heading", { level: 1, name: "Warden" })).toBeInTheDocument();
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(clerk.signInProps).toEqual([{ withSignUp: true }]);
    expect(cardNames()).toEqual([]);
    expect(discordButton()).not.toBeInTheDocument();
  });

  // The return path (#892): the email link and the email form come back to the address the signed-out page opened.
  it.each([
    ["/setup/github?installation_id=1", "/setup/github?installation_id=1&sign-in=email"],
    ["/?sign-in=choose", "/?sign-in=email"],
  ])("at %s, Sign in with email links to %s", (address, href) => {
    window.history.replaceState(null, "", address);
    render(<App />);
    expect(screen.getByRole("link", { name: "Sign in with email" })).toHaveAttribute("href", href);
  });

  it.each([
    [
      "/setup/github?installation_id=1&sign-in=email",
      [
        {
          withSignUp: true,
          forceRedirectUrl: "/setup/github?installation_id=1",
          signUpForceRedirectUrl: "/setup/github?installation_id=1",
        },
      ],
    ],
    ["/?sign-in=email", [{ withSignUp: true }]],
  ])("the email form at %s gives Clerk's sign-in the props %j", (address, props) => {
    window.history.replaceState(null, "", address);
    render(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(clerk.signInProps).toEqual(props);
  });

  // An invitation's link brings a person back with `__clerk_ticket` and `__clerk_status` (#636): Clerk's sign-in-or-up
  // flow signs a new person up on Warden's origin, instead of sending them to the Account Portal's sign-up.
  it.each([
    "/?__clerk_ticket=t&__clerk_status=sign_up",
    "/?__clerk_ticket=t",
    "/?__clerk_status=sign_in",
  ])("the invitation bypass: %s opens Clerk's sign-in-or-up at once, with no cards", (address) => {
    window.history.replaceState(null, "", address);
    render(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(clerk.signInProps).toEqual([{ withSignUp: true }]);
    expect(cardNames()).toEqual([]);
  });

  // Clerk's sign-in strips `__clerk_ticket` and `__clerk_status` from the address once it has used them; a later
  // render mid-sign-up keeps the form the address chose when the signed-out page opened.
  it("keeps the email form when Clerk strips the invitation's query after it opened", () => {
    window.history.replaceState(null, "", "/?__clerk_ticket=t&__clerk_status=sign_up");
    const { rerender } = render(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();

    window.history.replaceState(null, "", "/");
    rerender(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(cardNames()).toEqual([]);
    expect(discordButton()).not.toBeInTheDocument();
  });

  // The return path the Discord start kept (#892): the app at that path, the email form for more steps at it too. A
  // kept path on another origin is no return path.
  it.each([
    ["nothing kept", null, "/", "/?sign-in=email"],
    [
      "/setup/github?installation_id=1 kept",
      "/setup/github?installation_id=1",
      "/setup/github?installation_id=1",
      "/setup/github?installation_id=1&sign-in=email",
    ],
    ["//evil.example kept", "//evil.example", "/", "/?sign-in=email"],
  ])(
    "at /sso-callback with %s, renders Clerk's HandleSSOCallback: the app and the email form at the return path, then forgets it",
    (_kept, kept, app, emailForm) => {
      if (kept !== null) sessionStorage.setItem("warden.returnPath", kept);
      window.history.replaceState(null, "", "/sso-callback");
      render(<App />);
      expect(screen.getByText("Clerk SSO callback")).toBeInTheDocument();
      expect(cardNames()).toEqual([]);
      const props = clerk.ssoCallbackProps.at(-1)!;

      const decorateUrl = vi.fn((url: string) => `https://clerk.example/refresh?to=${url}`);
      props.navigateToApp({ session: null, decorateUrl });
      expect(decorateUrl).toHaveBeenCalledWith(app);
      expect(goTo).toHaveBeenLastCalledWith(`https://clerk.example/refresh?to=${app}`);

      props.navigateToSignIn();
      expect(goTo).toHaveBeenLastCalledWith(emailForm);
      props.navigateToSignUp();
      expect(goTo).toHaveBeenLastCalledWith(emailForm);
      expect(sessionStorage.getItem("warden.returnPath")).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

// A pending session waits on a Clerk session task (#937). Warden finishes only the choose-organization one, with Name
// your Team; any other (MFA setup, a password reset) is Clerk's to finish, so Warden counts that session signed out.
describe("a session waiting on a Clerk session task (#937)", () => {
  it("on the choose-organization task, is signed in with no Team: Name your Team", async () => {
    signIn("sess_1", null);
    clerk.sessionTask = "choose-organization";
    serve({
      me: () => json(200, { userId: "user_1", ...NO_TEAM_ME }),
    });
    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Or create your own Team" }),
    ).toBeInTheDocument();
  });

  // At `/`: Clerk still holds the session, so it gets the sign-in that finishes its task, never the landing page (#1284).
  it.each(["setup-mfa", "reset-password"] as const)(
    "on the %s task, is signed out, even with an active Team, and asks the server nothing",
    (task) => {
      signIn();
      clerk.sessionTask = task;
      render(<App />);
      expect(discordButton()).toBeInTheDocument();
      expect(screen.queryByRole("banner")).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // The device approval page (Guard Local spec #562, story 6) reads the session through the shell's useWardenAuth too.
  it("at /device on the setup-mfa task, is signed out: no approval form, and the server is asked nothing", () => {
    window.history.replaceState(null, "", "/device");
    signIn();
    clerk.sessionTask = "setup-mfa";
    render(<App />);
    expect(discordButton()).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Approve a laptop" })).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("at /device on the choose-organization task, is signed in: the shell asks /api/me", async () => {
    window.history.replaceState(null, "", "/device");
    signIn("sess_1", null);
    clerk.sessionTask = "choose-organization";
    serve({
      me: () => json(200, { userId: "user_1", ...NO_TEAM_ME }),
    });
    render(<App />);
    expect(await screen.findByRole("banner")).toBeInTheDocument();
    expect(discordButton()).not.toBeInTheDocument();
    expect(callsTo("/api/me").length).toBeGreaterThan(0);
  });
});

describe("App", () => {
  it("asks the server who the person is with their session token, and signs out from the header", async () => {
    signIn();
    serve({
      me: meIn("org_1"),
      findings: () => json(200, { team: "org_1", findings: [] }),
    });
    render(<App />);

    expect(await header().findByText("Admin")).toBeInTheDocument();
    expect(callsTo("/api/me")[0]?.[1]).toEqual({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });

    await userEvent.click(header().getByRole("button", { name: "Sign out" }));
    expect(clerk.auth.signOut).toHaveBeenCalled();
  });

  it("on a 401, signs the person out, then shows the session-ended message above the signed-out overview's cards", async () => {
    signIn();
    serve({ me: () => json(401, { error: "Not signed in" }) });
    const { rerender } = render(<App />);

    // While Clerk still holds the session, the signed-out pages don't mount.
    expect(await screen.findByText("Signing you out…")).toBeInTheDocument();
    expect(discordButton()).not.toBeInTheDocument();
    expect(clerk.auth.signOut).toHaveBeenCalled();

    signOut();
    rerender(<App />);

    const notice = screen.getByText("Your session has ended: sign in again");
    expect(cardNames()).toEqual(CARD_NAMES);
    const firstCard = screen.getAllByRole("region")[0]!;
    expect(
      notice.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(clerk.signInProps).toEqual([]);
  });

  it("forgets the ended session once a new one signs in", async () => {
    signIn();
    serve({ me: () => json(401, { error: "Not signed in" }) });
    const { rerender } = render(<App />);
    await screen.findByText("Signing you out…");
    signOut();
    rerender(<App />);

    serve({
      me: () => json(200, { userId: "user_again", ...NO_TEAM_ME }),
    });
    signIn("sess_2", null);
    rerender(<App />);
    expect(
      await screen.findByRole("heading", { name: "Or create your own Team" }),
    ).toBeInTheDocument();

    signOut();
    rerender(<App />);
    expect(landingHeadline()).toBeInTheDocument();
    expect(screen.queryByText("Your session has ended: sign in again")).not.toBeInTheDocument();
  });

  it("shows the not-answering message when Clerk can't give a token", async () => {
    signIn();
    clerk.auth.getToken = () => Promise.reject(new Error("offline"));
    render(<App />);

    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the not-answering message and retries when the server can't be reached", async () => {
    signIn();
    let answered = 0;
    serve({
      me: () => {
        answered += 1;
        if (answered === 1) throw new TypeError("Failed to fetch");
        return meIn("org_1", "member")();
      },
      findings: () => json(200, { team: "org_1", findings: [] }),
    });
    render(<App />);

    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await header().findByText("Member")).toBeInTheDocument();
    expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
  });

  it("on a 409 team_not_opened, says the Team wasn't created on Warden, and keeps the person signed in", async () => {
    signIn();
    serve({ me: () => json(409, TEAM_NOT_CREATED) });
    render(<App />);

    expect(
      await screen.findByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Try again/)).not.toBeInTheDocument();
    expect(clerk.auth.signOut).not.toHaveBeenCalled();
    expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
  });

  // The frame's check answers before a callback page mounts, so the callback sent nothing (#709).
  describe("the frame's Team check on a GitHub callback page", () => {
    afterEach(() => window.history.replaceState(null, "", "/"));

    const CALLBACK_PATHS = ["/setup/github/callback", "/setup/github/write/callback"];
    const openCallback = (path: string) => {
      window.history.replaceState(null, "", `${path}?code=the-code&state=the-state`);
      render(<App />);
    };
    const backToSetup = () => screen.getByRole("link", { name: "Back to Setup" });

    // Its 409's line sends the person back to Setup in the callback's own words, never to try this page again (#788).
    describe("on a 409 on a GitHub callback page (#788)", () => {
      it.each([
        [
          "/setup/github/callback",
          "This Team wasn't set up on Warden, so nothing was linked. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
        ],
        [
          "/setup/github/write/callback",
          "This Team wasn't set up on Warden, so nothing was granted. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
        ],
      ])(
        "at %s, says the callback's line with Back to Setup, and no Try again",
        async (path, line) => {
          signIn();
          serve({ me: () => json(409, TEAM_NOT_CREATED) });
          openCallback(path);

          expect((await screen.findByRole("alert")).textContent).toBe(line);
          expect(backToSetup()).toHaveAttribute("href", "/setup");
          expect(screen.queryByText(/Try again/)).not.toBeInTheDocument();
          expect(clerk.auth.signOut).not.toHaveBeenCalled();
        },
      );
    });

    // Its 429, 503 and no answer: GitHub's code is still unspent, so they keep their wait or Retry and add a way back to
    // Setup beside it (#793).
    describe("on the frame's other Team check refusals on a GitHub callback page (#793)", () => {
      it.each(CALLBACK_PATHS)(
        "at %s, a 429 says its wait line with Back to Setup",
        async (path) => {
          signIn();
          serve({
            me: () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "120" }),
          });
          openCallback(path);

          expect((await screen.findByRole("alert")).textContent).toBe(
            "Too many sign-in attempts. Try again in 2 minutes.",
          );
          expect(backToSetup()).toHaveAttribute("href", "/setup");
        },
      );

      it.each(CALLBACK_PATHS)(
        "at %s, a 503 keeps its line and Retry, with Back to Setup",
        async (path) => {
          signIn();
          serve({ me: () => json(503, { error: "Clerk couldn't be reached; try again" }) });
          openCallback(path);

          expect((await screen.findByRole("alert")).textContent).toBe(
            "Clerk couldn't be reached, so your Team couldn't be opened.",
          );
          expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
          expect(backToSetup()).toHaveAttribute("href", "/setup");
        },
      );

      it.each(CALLBACK_PATHS)(
        "at %s, no answer keeps its line and Retry, with Back to Setup",
        async (path) => {
          signIn();
          serve({
            me: () => {
              throw new TypeError("Failed to fetch");
            },
          });
          openCallback(path);

          expect((await screen.findByRole("alert")).textContent).toBe(
            "Warden's server isn't answering",
          );
          expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
          expect(backToSetup()).toHaveAttribute("href", "/setup");
        },
      );

      it.each([
        [429, "Too many sign-in attempts. Try again in 2 minutes."],
        [503, "Clerk couldn't be reached, so your Team couldn't be opened."],
      ])("elsewhere, a %i keeps the frame's line with no Back to Setup", async (status, line) => {
        signIn();
        serve({ me: () => json(status, { error: "refused" }, { "Retry-After": "120" }) });
        window.history.replaceState(null, "", "/setup");
        render(<App />);

        expect((await screen.findByRole("alert")).textContent).toBe(line);
        expect(screen.queryByRole("link", { name: "Back to Setup" })).not.toBeInTheDocument();
      });
    });
  });

  it("on a 409 not_a_team_creator, says Warden is invite-only, and keeps the person signed in (#723)", async () => {
    signIn();
    serve({
      me: () =>
        json(409, {
          error: "Warden is invite-only: ask your Admin for an invitation",
          code: "not_a_team_creator",
        }),
    });
    render(<App />);

    expect(
      await screen.findByText("Warden is invite-only. Ask your Admin for an invitation."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).not.toBeInTheDocument();
    expect(clerk.auth.signOut).not.toHaveBeenCalled();
  });

  it("on a 429, says how long to wait from Retry-After, and keeps the person signed in", async () => {
    signIn();
    serve({
      me: () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "37" }),
    });
    render(<App />);

    expect(
      await screen.findByText("Too many sign-in attempts. Try again in 37 seconds."),
    ).toBeInTheDocument();
    expect(clerk.auth.signOut).not.toHaveBeenCalled();
  });

  it("on a 429 without Retry-After, says to try again in a minute", async () => {
    signIn();
    serve({ me: () => json(429, { error: "Too many sign-in attempts" }) });
    render(<App />);

    expect(
      await screen.findByText("Too many sign-in attempts. Try again in a minute."),
    ).toBeInTheDocument();
  });

  it("at /device, shows the device approval page under Me's header link, with the header's six page links", async () => {
    window.history.replaceState(null, "", "/device");
    try {
      signIn();
      serve({ me: meIn("org_1", "member") });
      render(<App />);

      expect(
        await screen.findByRole("heading", { level: 1, name: "Approve a laptop" }),
      ).toBeInTheDocument();
      expect(location.pathname).toBe("/device");
      expect(header().getByRole("link", { name: "Me" })).toHaveAttribute("aria-current", "page");
      // The page links only: "New Team" sits beside the switcher, outside them (#845).
      expect(
        within(header().getByRole("navigation", { name: "Pages" }))
          .getAllByRole("link")
          .map((link) => link.textContent),
      ).toEqual(["Findings", "Overview", "Products", "People", "Setup", "Me"]);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  // A laptop prints `/device`: signing in (or up) there comes back to it, with its query, not to `/` (#797 review). On
  // main's signed-out page (#892) that is the return path: the email link and the email form both keep it.
  it("signed out at /device, Clerk's sign-in comes back to /device with its query once signed in or up", () => {
    window.history.replaceState(null, "", "/device?from=laptop");
    try {
      render(<App />);
      expect(screen.getByRole("link", { name: "Sign in with email" })).toHaveAttribute(
        "href",
        "/device?from=laptop&sign-in=email",
      );
      cleanup();

      window.history.replaceState(null, "", "/device?from=laptop&sign-in=email");
      render(<App />);
      expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
      expect(clerk.signInProps.at(-1)).toEqual({
        withSignUp: true,
        forceRedirectUrl: "/device?from=laptop",
        signUpForceRedirectUrl: "/device?from=laptop",
      });
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  // A new invitee choosing their Team on `/device` is on their first visit, which moves a person to Me elsewhere.
  it("at /device, a first visit to the Team just chosen keeps the device approval page, not Me", async () => {
    window.history.replaceState(null, "", "/device");
    try {
      signIn("sess_1", null);
      serve({
        me: () => json(200, { userId: "user_1", ...NO_TEAM_ME }),
      });
      const { rerender } = render(<App />);
      await screen.findByRole("heading", { name: "Or create your own Team" });

      clerk.auth.orgId = "org_1";
      serve({
        me: () =>
          json(200, {
            userId: "user_1",
            team: "org_1",
            role: "member",
            level: "quick",
            firstVisit: true,
            firstDayShown: true,
          }),
      });
      rerender(<App />);

      expect(
        await screen.findByRole("heading", { level: 1, name: "Approve a laptop" }),
      ).toBeInTheDocument();
      expect(location.pathname).toBe("/device");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("at /device, the Ask Warden panel talks about the device approval page, not Me", async () => {
    window.history.replaceState(null, "", "/device");
    try {
      signIn();
      serve({ me: meIn("org_1", "member") });
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Approve a laptop" });

      await userEvent.click(screen.getByRole("button", { name: "Ask Warden" }));

      const panel = within(screen.getByRole("complementary", { name: "Ask Warden" }));
      expect(panel.getByText(/^Talking about:/)).toHaveTextContent(
        /^Talking about: view: Approve a laptop$/,
      );
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});
