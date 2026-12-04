// The Name your Team page (spec #845, slice 3): Create sends the typed name to `POST /api/teams`, and on its 201
// Clerk's own switch makes the new Team the active Organization and the page goes to Me (#945). Every other answer is
// one line under the form, with the name kept. The page is rendered alone, with spy props; AppShell.test.tsx covers
// where the shell shows it.
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_ANSWERING } from "../src/api.ts";
import { NameYourTeamPage, SWITCH_FAILED, SWITCH_WAIT_MS } from "../src/NameYourTeam.tsx";
import { goTo } from "../src/navigate.ts";
import { callsTo, deferred, fetchMock, json, serve } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));
vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  resetClerk();
  vi.mocked(goTo).mockReset();
  clerk.auth.isSignedIn = true;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/teams/new");
});
afterEach(() => vi.unstubAllGlobals());

function renderPage() {
  const props = {
    getToken: async () => "session-token" as string | null,
    onSessionEnded: vi.fn(),
    onCreated: vi.fn(),
  };
  render(<NameYourTeamPage {...props} invitations={null} />);
  return props;
}

const createButton = () => screen.getByRole("button", { name: "Create" });
const nameField = () => screen.getByRole("textbox", { name: "Team name" });

async function createTeamNamed(name: string) {
  const user = userEvent.setup();
  await user.type(nameField(), name);
  await user.click(createButton());
  return user;
}

describe("NameYourTeamPage", () => {
  it("shows a required Team name field of at most 64 characters, and a primary Create button", () => {
    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Name your Team" })).toBeVisible();
    expect(nameField()).toBeRequired();
    expect(nameField()).toHaveAttribute("maxLength", "64");
    expect(createButton()).toHaveClass("primary");
  });

  it("sends the typed name, switches the active Organization to the answered Team, and goes to Me (#945)", async () => {
    serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
    const props = renderPage();

    await createTeamNamed("Night Owls");

    await vi.waitFor(() => expect(location.pathname).toBe("/me"));
    const [[, init]] = callsTo("/api/teams") as [[unknown, RequestInit]];
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ name: "Night Owls" });
    expect(clerk.setActiveCalls).toEqual([{ organization: "org_new" }]);
    expect(props.onCreated).toHaveBeenCalledOnce();
  });

  it("from a session waiting on Clerk's choose-organization task, loads Me itself once the switch has finished, and stays busy until the page goes (#937)", async () => {
    // Clerk's switch finishes the task and renders nothing new before the page goes, so the page loads Me afresh
    // (as clerk-js's own load of its task address does), rather than render the stale session there.
    serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
    clerk.sessionTask = "choose-organization";
    const switched = deferred<void>();
    clerk.setActive = () => switched.promise;
    const props = renderPage();

    await createTeamNamed("Night Owls");
    await vi.waitFor(() => expect(clerk.setActiveCalls).toEqual([{ organization: "org_new" }]));
    expect(goTo).not.toHaveBeenCalled();
    switched.resolve();

    await vi.waitFor(() => expect(goTo).toHaveBeenCalledWith("/me"));
    expect(goTo).toHaveBeenCalledOnce();
    expect(location.pathname).toBe("/teams/new");
    expect(props.onCreated).not.toHaveBeenCalled();
    expect(createButton()).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
  });

  for (const { session, task } of [
    { session: "an active session", task: null },
    { session: "a session waiting on the choose-organization task", task: "choose-organization" },
  ] as const) {
    it(`from ${session}, moves nowhere when the person's address has moved on before Clerk's switch settles, however long after (#937)`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
        clerk.sessionTask = task;
        const switched = deferred<void>();
        clerk.setActive = () => switched.promise;
        const props = renderPage();
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        await user.type(nameField(), "Night Owls");
        await user.click(createButton());
        await vi.waitFor(() => expect(clerk.setActiveCalls).toHaveLength(1));

        window.history.pushState(null, "", "/findings");
        cleanup();
        switched.resolve();
        await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS * 2);

        expect(location.pathname).toBe("/findings");
        expect(goTo).not.toHaveBeenCalled();
        expect(props.onCreated).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("still goes to Me when Clerk's switch unmounts the page before it settles, the address unchanged (#937)", async () => {
    // The switch's new session puts the shell in the Team's view, which unmounts this page, before `setActive` settles.
    serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
    const switched = deferred<void>();
    clerk.setActive = () => switched.promise;
    const props = renderPage();
    await createTeamNamed("Night Owls");
    await vi.waitFor(() => expect(clerk.setActiveCalls).toHaveLength(1));

    cleanup();
    switched.resolve();

    await vi.waitFor(() => expect(location.pathname).toBe("/me"));
    expect(props.onCreated).toHaveBeenCalledOnce();
  });

  it("while a create runs, Create is busy and a second press or Enter sends nothing", async () => {
    const answer = deferred<Response>();
    serve({ createTeam: () => answer.promise });
    renderPage();

    const user = await createTeamNamed("Night Owls");
    expect(createButton()).toHaveAttribute("aria-busy", "true");
    expect(createButton()).toHaveAttribute("aria-disabled", "true");
    // Busy, not disabled: focus stays on Create.
    expect(createButton()).not.toBeDisabled();
    expect(createButton()).toHaveFocus();

    await user.click(createButton());
    await user.type(nameField(), "{Enter}");
    expect(callsTo("/api/teams")).toHaveLength(1);

    answer.resolve(json(201, { team: "org_new", name: "Night Owls" }));
    await vi.waitFor(() => expect(location.pathname).toBe("/me"));
    expect(callsTo("/api/teams")).toHaveLength(1);
    expect(clerk.setActiveCalls).toHaveLength(1);
  });

  it.each([
    {
      answer: "403 team_creation_refused, not_on_team_creators_list",
      res: () =>
        json(403, {
          error: "Creating a Team isn't open to you yet; you can still join a Team by Invitation",
          code: "team_creation_refused",
          reason: "not_on_team_creators_list",
        }),
      line: "Creating a Team isn't open to you yet; you can still join a Team by Invitation.",
    },
    {
      answer: "403 team_creation_refused, not_in_discord_server",
      res: () =>
        json(403, {
          error:
            "Creating a Team is open to the Discord server's members; you can still join a Team by Invitation",
          code: "team_creation_refused",
          reason: "not_in_discord_server",
        }),
      line: "Creating a Team is open to the Discord server's members; you can still join a Team by Invitation.",
    },
    {
      answer: "403 team_creation_refused, not_signed_in_with_discord",
      res: () =>
        json(403, {
          error: "Sign in with Discord to create a Team; you can still join a Team by Invitation",
          code: "team_creation_refused",
          reason: "not_signed_in_with_discord",
        }),
      line: "Sign in with Discord to create a Team; you can still join a Team by Invitation.",
    },
    {
      answer: "403 discord_sign_in_again",
      res: () =>
        json(403, {
          error: "Sign in with Discord again, so Warden can see your servers",
          code: "discord_sign_in_again",
        }),
      line: "Sign in with Discord again, so Warden can see your servers.",
    },
    {
      answer: "503 discord_unreachable",
      res: () =>
        json(503, { error: "Discord didn't answer; try again", code: "discord_unreachable" }),
      line: "Discord didn't answer; try again.",
    },
    {
      answer: "503 clerk_unreachable",
      res: () =>
        json(503, {
          error: "Clerk didn't answer; nothing was created, try again",
          code: "clerk_unreachable",
        }),
      line: "Clerk didn't answer; nothing was created, try again.",
    },
    {
      // #1008: Clerk refused the session lookup, so the try counted.
      answer: "503 clerk_unreachable, the lookup refused",
      res: () =>
        json(503, {
          error:
            "Clerk refused to answer; nothing was created, and this try counted toward your 5 an hour. Wait a few minutes before you try again",
          code: "clerk_unreachable",
        }),
      line: "Clerk refused to answer; nothing was created, and this try counted toward your 5 an hour. Wait a few minutes before you try again.",
    },
    {
      answer: "400 with the server's words",
      res: () => json(400, { error: "Clerk refused that name" }),
      line: "Clerk refused that name.",
    },
    {
      answer: "400 with no words",
      res: () => json(400, {}),
      line: "Warden refused that name.",
    },
    {
      answer: "500 with the server's words",
      res: () => json(500, { error: "The Team couldn't be created; try again" }),
      line: "The Team couldn't be created; try again.",
    },
    {
      answer: "500 with no words",
      res: () => new Response("Internal Server Error", { status: 500 }),
      line: "The Team couldn't be created. Try again.",
    },
    {
      answer: "429 with a wait",
      res: () => json(429, { error: "Too many requests" }, { "Retry-After": "120" }),
      line: "Too many tries to create a Team. Try again in 2 minutes.",
    },
    {
      // The route counts tries, refusals included, so its line speaks of tries (#889).
      answer: "429 from the route's own limit",
      res: () =>
        json(
          429,
          { error: "A person may try to create a Team at most 5 times an hour" },
          { "Retry-After": "30" },
        ),
      line: "Too many tries to create a Team. Try again in 30 seconds.",
    },
    {
      // The sign-in check's 429 comes before the route answers: it's sign-in attempts, not tries to create a Team.
      answer: "429 from the sign-in check",
      res: () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "30" }),
      line: "Too many sign-in attempts. Try again in 30 seconds.",
    },
    {
      answer: "no answer",
      res: () => Promise.reject(new TypeError("Failed to fetch")),
      line: NOT_ANSWERING,
    },
  ])(
    "on a $answer, shows its line, keeps the typed name, and Create sends again",
    async ({ res, line }) => {
      serve({ createTeam: res });
      const props = renderPage();

      const user = await createTeamNamed("Night Owls");

      const shown = await screen.findByText(line);
      expect(shown).toHaveAttribute("role", "alert");
      expect(shown).toHaveClass("row-message");
      expect(nameField()).toHaveValue("Night Owls");
      expect(createButton()).not.toHaveAttribute("aria-busy");
      expect(clerk.setActiveCalls).toHaveLength(0);
      expect(location.pathname).toBe("/teams/new");
      expect(props.onCreated).not.toHaveBeenCalled();

      await user.click(createButton());
      await vi.waitFor(() => expect(callsTo("/api/teams")).toHaveLength(2));
    },
  );

  it("on a 401, ends the session as every page does", async () => {
    serve({ createTeam: () => json(401, { error: "Unauthorized" }) });
    const props = renderPage();

    await createTeamNamed("Night Owls");

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
    expect(clerk.setActiveCalls).toHaveLength(0);
  });

  it("when Clerk's switch rejects after a 201, says the Team was created and to choose it from the switcher", async () => {
    serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
    clerk.setActive = async () => {
      throw new Error("Clerk couldn't switch");
    };
    const props = renderPage();

    await createTeamNamed("Night Owls");

    expect(
      await screen.findByText("Your Team was created. Choose it from the switcher above."),
    ).toHaveAttribute("role", "alert");
    expect(createButton()).not.toHaveAttribute("aria-busy");
    expect(createButton()).toHaveAttribute("aria-disabled", "true");
    expect(clerk.setActiveCalls).toEqual([{ organization: "org_new" }]);
    expect(location.pathname).toBe("/teams/new");
    expect(props.onCreated).not.toHaveBeenCalled();
    // The Team exists, so Create isn't the way on: a press sends nothing more.
    await userEvent.click(createButton());
    expect(callsTo("/api/teams")).toHaveLength(1);
  });

  it("when Clerk's switch never settles, gives up after a wait and says to choose the Team from the switcher", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve({ createTeam: () => json(201, { team: "org_new", name: "Night Owls" }) });
      clerk.setActive = () => new Promise<void>(() => {});
      const props = renderPage();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.type(nameField(), "Night Owls");
      await user.click(createButton());
      await vi.waitFor(() => expect(clerk.setActiveCalls).toHaveLength(1));
      expect(createButton()).toHaveAttribute("aria-busy", "true");

      await vi.advanceTimersByTimeAsync(SWITCH_WAIT_MS);

      expect(await screen.findByText(SWITCH_FAILED)).toHaveAttribute("role", "alert");
      expect(createButton()).not.toHaveAttribute("aria-busy");
      expect(createButton()).toHaveAttribute("aria-disabled", "true");
      expect(location.pathname).toBe("/teams/new");
      expect(props.onCreated).not.toHaveBeenCalled();
      await user.click(createButton());
      expect(callsTo("/api/teams")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("on a 2xx whose body doesn't read as the new Team, keeps Create off and says to choose it from the switcher", async () => {
    serve({ createTeam: () => json(201, { created: true }) });
    const props = renderPage();

    await createTeamNamed("Night Owls");

    expect(await screen.findByText(SWITCH_FAILED)).toHaveAttribute("role", "alert");
    expect(createButton()).not.toHaveAttribute("aria-busy");
    expect(createButton()).toHaveAttribute("aria-disabled", "true");
    expect(clerk.setActiveCalls).toHaveLength(0);
    expect(props.onCreated).not.toHaveBeenCalled();
    // A Team was made, so a second Create, which would make a second one, sends nothing.
    await userEvent.click(createButton());
    expect(callsTo("/api/teams")).toHaveLength(1);
  });
});
