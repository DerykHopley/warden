// The dashboard's sign-in states, with Clerk's React hooks stubbed and Warden's server faked.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { callsTo, fetchMock, json, meIn, serve } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

beforeEach(() => {
  resetClerk();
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
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe("App", () => {
  // An invitation's link brings a new person back with `__clerk_status=sign_up` (#636): Clerk's sign-in-or-up flow
  // signs them up on this page, on Warden's origin, instead of sending them to the Account Portal's sign-up.
  it("shows Clerk's sign-in, with its sign-in-or-up flow, when signed out", () => {
    render(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(clerk.signInProps.at(-1)).toEqual({ withSignUp: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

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

  it("on a 401, signs the person out, then shows the session-ended message with the sign-in", async () => {
    signIn();
    serve({ me: () => json(401, { error: "Not signed in" }) });
    const { rerender } = render(<App />);

    // While Clerk still holds the session, the sign-in doesn't mount.
    expect(await screen.findByText("Signing you out…")).toBeInTheDocument();
    expect(screen.queryByText("Clerk sign-in")).not.toBeInTheDocument();
    expect(clerk.auth.signOut).toHaveBeenCalled();

    signOut();
    rerender(<App />);

    expect(screen.getByText("Your session has ended: sign in again")).toBeInTheDocument();
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
    expect(clerk.signInProps.at(-1)).toEqual({ withSignUp: true });
  });

  it("forgets the ended session once a new one signs in", async () => {
    signIn();
    serve({ me: () => json(401, { error: "Not signed in" }) });
    const { rerender } = render(<App />);
    await screen.findByText("Signing you out…");
    signOut();
    rerender(<App />);

    serve({
      me: () =>
        json(200, { userId: "user_again", team: null, role: null, level: null, firstVisit: false }),
    });
    signIn("sess_2", null);
    rerender(<App />);
    expect(
      await screen.findByText("Create a Team, or choose one you've been invited to"),
    ).toBeInTheDocument();

    signOut();
    rerender(<App />);
    expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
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

  it("on a 409, says the Team's Admin must open Warden first, and keeps the person signed in", async () => {
    signIn();
    serve({ me: () => json(409, { error: "Your Team's Admin must open Warden first" }) });
    render(<App />);

    expect(
      await screen.findByText(
        "Your Team's Admin must open Warden first. Try again once they have.",
      ),
    ).toBeInTheDocument();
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
          "Your Team's Admin must open Warden first, so nothing was linked. Connect again from Setup once they have.",
        ],
        [
          "/setup/github/write/callback",
          "Your Team's Admin must open Warden first, so nothing was granted. Grant write access again from Setup once they have.",
        ],
      ])(
        "at %s, says the callback's line with Back to Setup, and no Try again",
        async (path, line) => {
          signIn();
          serve({ me: () => json(409, { error: "Your Team's Admin must open Warden first" }) });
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
      screen.queryByText("Your Team's Admin must open Warden first. Try again once they have."),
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
      expect(
        header()
          .getAllByRole("link")
          .map((link) => link.textContent),
      ).toEqual(["Findings", "Overview", "Products", "People", "Setup", "Me"]);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  // A laptop prints `/device`: signing in (or up) there comes back to it, with its query, not to `/` (#797 review).
  it("signed out at /device, Clerk's sign-in comes back to /device with its query once signed in or up", () => {
    window.history.replaceState(null, "", "/device?from=laptop");
    try {
      render(<App />);

      expect(screen.getByText("Clerk sign-in")).toBeInTheDocument();
      expect(clerk.signInProps.at(-1)).toEqual({
        withSignUp: true,
        fallbackRedirectUrl: "/device?from=laptop",
        signUpFallbackRedirectUrl: "/device?from=laptop",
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
        me: () =>
          json(200, { userId: "user_1", team: null, role: null, level: null, firstVisit: false }),
      });
      const { rerender } = render(<App />);
      await screen.findByText("Create a Team, or choose one you've been invited to");

      clerk.auth.orgId = "org_1";
      serve({
        me: () =>
          json(200, {
            userId: "user_1",
            team: "org_1",
            role: "member",
            level: "quick",
            firstVisit: true,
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
