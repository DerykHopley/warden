// The signed-out overview (spec #845, stories 1 and 2): the four install cards from INSTALL_CARDS, each linking to
// docs/data.md's "What leaves the machine", and "Sign in with Discord", which starts Clerk's Discord sign-in. The page
// is rendered alone; App.test.tsx covers where the app shows it.
import { ClerkAPIResponseError } from "@clerk/react/errors";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { INSTALL_CARDS } from "../src/install-cards.ts";
import { goTo } from "../src/navigate.ts";
import {
  DISCORD_FAILED,
  EMAIL_SIGN_IN,
  SignedOutOverview,
  SSO_CALLBACK_PATH,
} from "../src/SignedOutOverview.tsx";
import { deferred } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));
vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  resetClerk();
  sessionStorage.clear();
  vi.mocked(goTo).mockReset();
});

const DATA_DOC =
  "https://github.com/DerykHopley/warden/blob/main/docs/data.md#what-leaves-the-machine";
const discordButton = () => screen.getByRole("button", { name: "Sign in with Discord" });
/** The browser's `pageshow`; `persisted` is true when the page comes back from the back/forward cache. */
const pageShow = (persisted: boolean) =>
  Object.assign(new Event("pageshow"), { persisted }) as PageTransitionEvent;

describe("the signed-out overview's cards", () => {
  it("shows the four cards in order: read-only app, write app, agent hook, sign-in", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    expect(screen.getAllByRole("region")).toHaveLength(4);
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual([
      "Read-only GitHub App",
      "Write GitHub App",
      "Agent hook",
      "Sign-in through Clerk and Discord",
    ]);
  });

  // Each card renders the same way from INSTALL_CARDS, so the first stands for them all.
  it.each(INSTALL_CARDS.slice(0, 1).map((card) => [card.name, card] as const))(
    "%s: its name, its Sees, Changes and Leaves for lines, and the docs/data.md link",
    (name, card) => {
      render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
      const region = within(screen.getByRole("region", { name }));
      expect(region.getByRole("heading", { level: 2, name })).toBeInTheDocument();
      expect(region.getAllByRole("term").map((term) => term.textContent)).toEqual([
        "Sees",
        "Changes",
        "Leaves for",
      ]);
      expect(region.getAllByRole("definition").map((line) => line.textContent)).toEqual([
        card.sees,
        card.changes,
        card.leavesLine,
      ]);
      expect(region.getByRole("link", { name: "What leaves the machine" })).toHaveAttribute(
        "href",
        DATA_DOC,
      );
    },
  );

  it("shows the session-ended notice above the cards when the server ended the session", () => {
    render(<SignedOutOverview sessionEnded returnPath="/" />);
    const notice = screen.getByText("Your session has ended: sign in again");
    const firstCard = screen.getAllByRole("region")[0]!;
    expect(
      notice.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("has no session-ended notice otherwise, and links Sign in with email to the email form", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    expect(screen.queryByText("Your session has ended: sign in again")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with email" })).toHaveAttribute(
      "href",
      EMAIL_SIGN_IN,
    );
    expect(EMAIL_SIGN_IN).toBe("/?sign-in=email");
  });
});

describe("Sign in with Discord", () => {
  it("calls Clerk's sso once with Discord and Warden's own URLs, busy while it runs, so a second press calls nothing", async () => {
    const first = deferred<{ error: unknown }>();
    clerk.sso = () => first.promise;
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

    await user.click(discordButton());
    expect(clerk.ssoCalls).toEqual([
      { strategy: "oauth_discord", redirectUrl: "/", redirectCallbackUrl: SSO_CALLBACK_PATH },
    ]);
    expect(SSO_CALLBACK_PATH).toBe("/sso-callback");
    expect(discordButton()).toHaveAttribute("aria-busy", "true");
    expect(discordButton()).toHaveAttribute("aria-disabled", "true");
    expect(discordButton()).not.toBeDisabled();

    await user.click(discordButton());
    expect(clerk.ssoCalls).toHaveLength(1);
  });

  // The return path (#892): a deep link opened signed out comes back after Discord's sign-in, kept in this tab for the
  // `/sso-callback` page, which Clerk comes back to when it needs more steps.
  it.each([["/setup/github?installation_id=1", "/setup/github?installation_id=1"]])(
    "at %s, calls sso once with redirectUrl %s and the callback path, and keeps that path under warden.returnPath",
    async (_address, returnPath) => {
      const user = userEvent.setup();
      render(<SignedOutOverview sessionEnded={false} returnPath={returnPath} />);

      await user.click(discordButton());
      expect(clerk.ssoCalls).toEqual([
        {
          strategy: "oauth_discord",
          redirectUrl: returnPath,
          redirectCallbackUrl: "/sso-callback",
        },
      ]);
      expect(sessionStorage.getItem("warden.returnPath")).toBe(returnPath);
    },
  );

  it("when sessionStorage refuses the return path, still starts the sign-in with it, and shows no alert line", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/setup/github?installation_id=1" />);

    await user.click(discordButton());
    expect(setItem).toHaveBeenCalled();
    expect(clerk.ssoCalls).toEqual([
      {
        strategy: "oauth_discord",
        redirectUrl: "/setup/github?installation_id=1",
        redirectCallbackUrl: "/sso-callback",
      },
    ]);
    // sso has answered by now: a failure would have set the line.
    await act(async () => {});
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
    expect(discordButton()).toHaveAttribute("aria-busy", "true");
    setItem.mockRestore();
  });

  // Back from Discord, the browser may restore the page from its back/forward cache, as it was when it left: busy.
  it("is pressable again when Back restores the page from the back/forward cache after leaving for Discord", async () => {
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    await user.click(discordButton());
    await vi.waitFor(() => expect(discordButton()).toHaveAttribute("aria-busy", "true"));

    // A page load that isn't from the cache changes nothing: the page is still leaving.
    act(() => window.dispatchEvent(pageShow(false)));
    expect(discordButton()).toHaveAttribute("aria-busy", "true");

    act(() => window.dispatchEvent(pageShow(true)));
    expect(discordButton()).not.toHaveAttribute("aria-busy");
    expect(discordButton()).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(DISCORD_FAILED)).not.toBeInTheDocument();

    await user.click(discordButton());
    expect(clerk.ssoCalls).toHaveLength(2);
  });

  it.each([
    ["answers with an error", async () => ({ error: new Error("Discord is not enabled") })],
    [
      "throws",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])(
    "when sso %s, says so under the button, and the button can be pressed again",
    async (_how, answer) => {
      clerk.sso = answer;
      const user = userEvent.setup();
      render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

      await user.click(discordButton());
      expect(await screen.findByText(DISCORD_FAILED)).toHaveAttribute("role", "alert");
      expect(DISCORD_FAILED).toBe(
        "Discord sign-in couldn't start. Try again, or sign in with email.",
      );
      expect(discordButton()).not.toHaveAttribute("aria-busy");
      expect(discordButton()).not.toHaveAttribute("aria-disabled");

      await user.click(discordButton());
      expect(clerk.ssoCalls).toHaveLength(2);
    },
  );
});

/** Clerk's answer to a new sign-in while its client already holds a session: a 400 with `session_exists`. */
const sessionExists = () =>
  new ClerkAPIResponseError("Session already exists", {
    data: [
      {
        code: "session_exists",
        message: "Session already exists",
        long_message: "You're already signed in.",
      },
    ],
    status: 400,
  });

// A first Discord sign-up can leave its session pending on a task while the page still counts the person signed out;
// a second press then makes Clerk refuse the sign-in with `session_exists` (#937). That session is the person's, so
// the button takes them on with it rather than saying the sign-in couldn't start.
describe("Sign in with Discord, when Clerk already holds a session (#937)", () => {
  it.each([
    ["answers", async () => ({ error: sessionExists() })],
    [
      "throws",
      async () => {
        throw sessionExists();
      },
    ],
  ])(
    "when sso %s session_exists for a session waiting on choose-organization, sets it active (Clerk loads its task address) and says nothing failed",
    async (_how, answer) => {
      clerk.sso = answer;
      clerk.clientSessions = [{ id: "sess_new", currentTask: { key: "choose-organization" } }];
      const user = userEvent.setup();
      render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

      await user.click(discordButton());
      await vi.waitFor(() =>
        expect(clerk.setActiveCalls).toEqual([
          { session: "sess_new", navigate: expect.any(Function) },
        ]),
      );
      await act(async () => {});
      expect(screen.queryByText(DISCORD_FAILED)).not.toBeInTheDocument();
      // The page is leaving for the task address, as it does for Discord.
      expect(discordButton()).toHaveAttribute("aria-busy", "true");
    },
  );

  it.each([
    ["an active session", undefined, "https://clerk.example/refresh?to=/findings"],
    ["one waiting on setup-mfa", { key: "setup-mfa" as const }, "/findings?sign-in=email"],
    // Clerk loads its `taskUrls` address itself for this task; were it to call `navigate`, it goes to that same address.
    ["one waiting on choose-organization", { key: "choose-organization" as const }, "/me"],
  ])(
    "for %s, goes where Clerk's navigate says: the return path, the choose-organization task's address, or the email form, where Clerk's sign-in shows any other task",
    async (_which, currentTask, expected) => {
      clerk.sso = async () => ({ error: sessionExists() });
      clerk.clientSessions = [{ id: "sess_1", currentTask }];
      clerk.setActive = async (params) => {
        const navigate = params.navigate as (p: {
          session: unknown;
          decorateUrl: (url: string) => string;
        }) => Promise<void> | void;
        await navigate({
          session: { id: "sess_1", currentTask },
          decorateUrl: (url) => `https://clerk.example/refresh?to=${url}`,
        });
      };
      const user = userEvent.setup();
      render(<SignedOutOverview sessionEnded={false} returnPath="/findings" />);

      await user.click(discordButton());
      await vi.waitFor(() => expect(goTo).toHaveBeenCalledWith(expected));
      expect(screen.queryByText(DISCORD_FAILED)).not.toBeInTheDocument();
    },
  );

  it("with no session in Clerk's client to set active, loads the return path again, so Clerk reads its client afresh", async () => {
    clerk.sso = async () => ({ error: sessionExists() });
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/findings" />);

    await user.click(discordButton());
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledWith("/findings"));
    expect(clerk.setActiveCalls).toEqual([]);
    expect(screen.queryByText(DISCORD_FAILED)).not.toBeInTheDocument();
  });

  it("when setting the session active fails, says the sign-in couldn't start, and the button can be pressed again", async () => {
    clerk.sso = async () => ({ error: sessionExists() });
    clerk.clientSessions = [{ id: "sess_new", currentTask: { key: "choose-organization" } }];
    clerk.setActive = async () => {
      throw new TypeError("Failed to fetch");
    };
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

    await user.click(discordButton());
    expect(await screen.findByText(DISCORD_FAILED)).toBeInTheDocument();
    expect(discordButton()).not.toHaveAttribute("aria-busy");
  });
});
