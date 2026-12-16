// The signed-out overview (spec #845, stories 1 and 2): the four install cards from INSTALL_CARDS, each linking to
// docs/data.md's "What leaves the machine", and "Sign in with Discord", which starts Clerk's Discord sign-in. The page
// is rendered alone; App.test.tsx covers where the app shows it, and e2e/signed-out.spec.ts each card's lines and link.
import { ClerkAPIResponseError } from "@clerk/react/errors";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { goTo } from "../src/navigate.ts";
import {
  DISCORD_FAILED,
  emailFormLinksHome,
  SignedOutOverview,
  signInFailed,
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

const discordButton = () => screen.getByRole("button", { name: "Sign in with Discord" });
/** The browser's `pageshow`; `persisted` is true when the page comes back from the back/forward cache. */
const pageShow = (persisted: boolean) =>
  Object.assign(new Event("pageshow"), { persisted }) as PageTransitionEvent;

// The email form's h1 links home only when no invitation opened it (#1338): following it from an invitation's link
// would drop the ticket, and with it the invitee's way to accept.
describe("whether the email form's h1 links home", () => {
  it.each([
    ["an invitation's link", "?__clerk_ticket=e2e-ticket&__clerk_status=sign_up", false],
    ["a ticket alone", "?__clerk_ticket=e2e-ticket", false],
    ["a ticket beside the form's own query", "?sign-in=email&__clerk_ticket=e2e-ticket", false],
    ["the form's own query", "?sign-in=email", true],
    ["a Clerk status alone", "?__clerk_status=sign_up", true],
    ["no query", "", true],
  ])("opened from %s (%j), links home: %s", (_name, search, linksHome) => {
    expect(emailFormLinksHome(search)).toBe(linksHome);
  });
});

// #1536: the landing's bar with only its mark, a link home (#1339), then the h1 and the two sign-ins, with the cards
// folded in a closed disclosure after them, and a line saying why a deep link asks for a sign-in.
describe("the signed-out overview's order", () => {
  const SUMMARY = "What each install sees, changes and sends";

  it("shows the bar's link home, the h1 'Sign in to Warden', then both sign-ins, then the cards' disclosure", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    const home = within(screen.getByRole("banner")).getByRole("link", { name: "Warden" });
    expect(home).toHaveAttribute("href", "/");
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent(/^Sign in to Warden$/);
    const email = screen.getByRole("link", { name: "Sign in with email" });
    const summary = screen.getByText(SUMMARY);
    const inOrder = [home, heading, discordButton(), email, summary];
    for (let i = 1; i < inOrder.length; i++) {
      expect(
        inOrder[i - 1]!.compareDocumentPosition(inOrder[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("folds the four cards in a disclosure that is closed on load", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    const summary = screen.getByText(SUMMARY);
    expect(summary.tagName).toBe("SUMMARY");
    const disclosure = summary.closest("details")!;
    expect(disclosure).not.toHaveAttribute("open");
    expect(within(disclosure).getAllByRole("region")).toHaveLength(4);
  });

  it.each([
    ["/setup/github?installation_id=1", "Sign in to finish linking GitHub."],
    ["/setup/github", "Sign in to finish linking GitHub."],
    ["/setup/github/more", "Sign in to finish linking GitHub."],
    ["/people", "Sign in to go on to the page you opened."],
    ["/setup", "Sign in to go on to the page you opened."],
    ["/setup/github-other", "Sign in to go on to the page you opened."],
  ])("at the return path %s, says %j under the lede", (returnPath, line) => {
    render(<SignedOutOverview sessionEnded={false} returnPath={returnPath} />);
    const shown = screen.getByText(line);
    expect(shown).toHaveClass("muted");
    const lede = screen.getByText(/^Warden keeps the software/);
    expect(lede.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("at the return path /, shows no return line", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    expect(screen.queryByText(/^Sign in to (finish|go on)/)).not.toBeInTheDocument();
  });
});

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

  it("shows the session-ended notice above the cards when the server ended the session, and none otherwise", () => {
    const { rerender } = render(<SignedOutOverview sessionEnded returnPath="/" />);
    const notice = screen.getByText("Your session has ended: sign in again");
    const firstCard = screen.getAllByRole("region")[0]!;
    expect(
      notice.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    rerender(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    expect(screen.queryByText("Your session has ended: sign in again")).not.toBeInTheDocument();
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

// #1721: Warden is open to anyone, so GitHub and Google sit beside Discord, each Warden's own button, in that order.
describe("Sign in with GitHub, Google or Discord (#1721)", () => {
  const PROVIDERS = [
    ["GitHub", "oauth_github"],
    ["Google", "oauth_google"],
    ["Discord", "oauth_discord"],
  ] as const;
  const button = (provider: string) =>
    screen.getByRole("button", { name: `Sign in with ${provider}` });

  it("shows GitHub, Google and Discord, then the email link, in that order, and no other sign-in button", () => {
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);
    const inOrder = [
      button("GitHub"),
      button("Google"),
      button("Discord"),
      screen.getByRole("link", { name: "Sign in with email" }),
    ];
    for (let i = 1; i < inOrder.length; i++) {
      expect(
        inOrder[i - 1]!.compareDocumentPosition(inOrder[i]!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(screen.getAllByRole("button", { name: /^Sign in with / })).toHaveLength(3);
    for (const [provider] of PROVIDERS) expect(button(provider)).toHaveClass("primary");
  });

  it.each(PROVIDERS)(
    "Sign in with %s calls Clerk's sso once with %s, the return path and the callback path, and keeps the return path",
    async (provider, strategy) => {
      const user = userEvent.setup();
      render(
        <SignedOutOverview sessionEnded={false} returnPath="/setup/github?installation_id=1" />,
      );

      await user.click(button(provider));
      expect(clerk.ssoCalls).toEqual([
        {
          strategy,
          redirectUrl: "/setup/github?installation_id=1",
          redirectCallbackUrl: "/sso-callback",
        },
      ]);
      expect(sessionStorage.getItem("warden.returnPath")).toBe("/setup/github?installation_id=1");
      expect(button(provider)).toHaveAttribute("aria-busy", "true");
    },
  );

  it.each(PROVIDERS)(
    "when %s's sso fails, says that provider's line, and every button is idle again, so the next press starts its sign-in",
    async (provider) => {
      clerk.sso = async () => ({ error: new Error(`${provider} is not enabled`) });
      const user = userEvent.setup();
      render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

      await user.click(button(provider));
      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent(
        `${provider} sign-in couldn't start. Try again, or sign in with email.`,
      );
      expect(signInFailed(provider)).toBe(
        `${provider} sign-in couldn't start. Try again, or sign in with email.`,
      );
      for (const [other] of PROVIDERS) {
        expect(button(other)).not.toHaveAttribute("aria-busy");
        expect(button(other)).not.toHaveAttribute("aria-disabled");
      }

      clerk.sso = async () => ({ error: null });
      for (const [other] of PROVIDERS) await user.click(button(other));
      expect(clerk.ssoCalls.map((call) => call.strategy)).toEqual([
        PROVIDERS.find(([name]) => name === provider)![1],
        "oauth_github",
      ]);
      // GitHub's start answered without an error, so the page is leaving: the line is cleared, and the rest wait.
      expect(line).toBeEmptyDOMElement();
    },
  );

  it("while one sign-in starts, the other buttons start nothing and say so (aria-disabled, not busy)", async () => {
    const first = deferred<{ error: unknown }>();
    clerk.sso = () => first.promise;
    const user = userEvent.setup();
    render(<SignedOutOverview sessionEnded={false} returnPath="/" />);

    await user.click(button("Google"));
    expect(button("Google")).toHaveAttribute("aria-busy", "true");
    for (const other of ["GitHub", "Discord"]) {
      expect(button(other)).toHaveAttribute("aria-disabled", "true");
      expect(button(other)).not.toHaveAttribute("aria-busy");
      await user.click(button(other));
    }
    expect(clerk.ssoCalls.map((call) => call.strategy)).toEqual(["oauth_google"]);

    await act(async () => first.resolve({ error: new Error("refused") }));
    expect(screen.getByRole("alert")).toHaveTextContent(signInFailed("Google"));
    for (const other of ["GitHub", "Discord"]) {
      expect(button(other)).not.toHaveAttribute("aria-disabled");
    }
  });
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
