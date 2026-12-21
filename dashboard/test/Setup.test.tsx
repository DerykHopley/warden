// The Setup page and GitHub's Setup URL (`/setup/github`), story 1: an Admin's install link, the Team's Repo Assets,
// and the sign-in button for the installation GitHub names. Each page renders alone with spy props over the fake API.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  HOOK_TOKEN_PLACEHOLDER,
  MAX_SCAN_ASSETS,
  type PrivacyTier,
  type Role,
  type ScanBody,
  type ScanState,
} from "@warden/contracts";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_ANSWERING, TEAM_NOT_OPENED, tryAgainIn } from "../src/api.ts";
import { dayAndTimeWords } from "../src/date-words.ts";
import { ATTEMPT_KEY, WRITE_ATTEMPT_KEY } from "../src/github-setup.ts";
import { goTo } from "../src/navigate.ts";
import { GitHubSetupPage, SetupPage, WriteAppSetupPage } from "../src/Setup.tsx";
import { cataloguesChanged } from "../src/vouch.ts";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));
vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

const INSTALL_URL = "https://github.com/apps/warden-reader/installations/new";
const app = () => json(200, { slug: "warden-reader", client_id: "Iv23li-client" });
const ENDED = "2026-11-25T09:14:00.000Z";
const scan = (state: ScanState, fields: Partial<ScanBody> = {}): ScanBody => ({
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state,
  assets: [{ kind: "repo", ref: "https://github.com/acme/web" }],
  rules: ["guard/secret-in-repo"],
  queued_at: "2026-11-25T09:00:00.000Z",
  started_at: state === "queued" ? null : "2026-11-25T09:00:20.000Z",
  ended_at: state === "done" || state === "failed" ? ENDED : null,
  progress: { current: null, done: [] },
  ...fields,
});
/** A failed Scan's row for `role` (#1538): when it ended, that Warden couldn't finish it, and what that Role does next. */
const failedWords = (role: Role) =>
  `Failed, ${dayAndTimeWords(ENDED)}. Warden couldn't finish this Scan. ${
    {
      admin: "Scan now to try again.",
      lead: "Scan now to try again.",
      member: "A Lead or an Admin can scan again.",
    }[role]
  }`;
/** A listed repo whose last Scan is none, `scan(state)`, or the Scan given. */
const repo = (name: string, lastScan: ScanState | ScanBody | null = null) => ({
  asset: { kind: "repo", ref: `https://github.com/acme/${name}` },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
  last_scan: lastScan === null || typeof lastScan === "object" ? lastScan : scan(lastScan),
});
const reposOf =
  (...listed: ReturnType<typeof repo>[]) =>
  () =>
    json(200, { repos: listed });

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.orgId = "org_a";
  clerk.orgNames = { org_a: "Acme" };
  fetchMock.mockReset();
  vi.mocked(goTo).mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

function props(role: Role) {
  return {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a", role, level: "quick" as const, firstVisit: false },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    refreshStart: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
}

/** The write app's routes Setup calls (#224, story 5), with no grant. */
const WRITE_INSTALL_URL = "https://github.com/apps/warden-writer/installations/new";
const writeApp = () => json(200, { slug: "warden-writer", client_id: "Iv23li-writer" });
const noGrants = () => json(200, { installations: [] });
const writeRoutes: Routes = { writeApp, writeGrant: noGrants };

/** VDA ISA 2027.1 as `GET /api/vouch/catalogues` answers it (spec #341, slice 5): off, as no Admin ever set it. */
const SET_AT = "2026-11-26T09:14:00.000Z";
const SET_BY = "user_admin_secret_id";
const CATALOGUE = {
  id: "vda-isa-2027.1",
  name: "VDA ISA 2027.1",
  date: "2026-09-30",
  credit: "© 2026 ENX Association, registered in France.",
  licence: "CC BY-ND 4.0",
  licence_url: "https://creativecommons.org/licenses/by-nd/4.0/",
  on: false,
  set_by: null as string | null,
  set_at: null as string | null,
  controls: ["1.3.3", "1.3.4", "4.1.3", "5.2.4"].map((ref) => ({
    ref,
    question: `Question ${ref}?`,
    iso_27001: "A.5.1",
  })),
};
const catalogueSet = (on: boolean) => ({ ...CATALOGUE, on, set_by: SET_BY, set_at: SET_AT });
const cataloguesOf =
  (...listed: (typeof CATALOGUE)[]) =>
  () =>
    json(200, { catalogues: listed });

/** The managed-settings block as the server builds it (story 7): every tier's events, and Content's prompts. */
const hookBlock = (tier: PrivacyTier, token: string = HOOK_TOKEN_PLACEHOLDER) => {
  const hook = {
    type: "http",
    url: "https://warden.example/api/hook/events",
    headers: { Authorization: `Bearer ${token}`, "X-Warden-Developer": "$USER" },
    allowedEnvVars: ["USER"],
    timeout: 5,
  };
  const events = ["PostToolUse", "PostToolUseFailure", "SessionEnd"];
  if (tier === "content") events.push("UserPromptSubmit");
  return { hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [hook] }]])) };
};
const ISSUED_AT = "2026-11-26T09:14:00.000Z";
const PREVIOUS_UNTIL = "2026-11-27T09:14:00.000Z";
/** `GET /api/hook`'s body: no token yet, at Details, unless a test says otherwise. */
const hookSettings = ({
  issuedAt = null as string | null,
  previousUntil = null as string | null,
  tier = "details" as PrivacyTier,
} = {}) => ({
  token: issuedAt === null ? null : { issued_at: issuedAt },
  previous_valid_until: previousUntil,
  privacy_tier: tier,
  managed_settings: hookBlock(tier),
});
const noHookToken = () => json(200, hookSettings());

/** What Setup's sections ask for when it opens, as `renderSetup` answers each unless a test says otherwise. */
const SETUP_ROUTES = {
  githubApp: app,
  installations: () => json(200, { installations: [] }),
  repos: () => json(200, { repos: [] }),
  writeApp,
  writeGrant: noGrants,
  catalogues: cataloguesOf(CATALOGUE),
  hook: noHookToken,
  laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
} satisfies Routes;

function renderSetup(role: Role, routes: Routes = {}) {
  serve({
    // The Team check Scan now and a Catalogue switch ask before they send: the session is in Acme, as `props` says.
    me: meIn("org_a", role),
    ...SETUP_ROUTES,
    ...routes,
  });
  const given = props(role);
  const { rerender, unmount } = render(<SetupPage {...given} />);
  return { ...given, rerender, unmount };
}

/**
 * /api/me in Acme while Setup's sections read (each asks it first, #820), then its 429 once `refuse` is called: a later
 * change's Team check is refused.
 */
function meUntilRefused(role: Role) {
  let refused = false;
  const inAcme = meIn("org_a", role);
  return {
    me: () => (refused ? json(429, { error: "too many" }, { "Retry-After": "30" }) : inAcme()),
    refuse: () => {
      refused = true;
    },
  };
}

const github = () => within(screen.getByRole("region", { name: "GitHub" }));
const repos = () => within(screen.getByRole("region", { name: "Repos" }));
const grantWrite = () => within(screen.getByRole("region", { name: "Grant write access" }));

/** An app's how-to in its Setup section, found by its summary: the disclosure, its numbered steps, and step `n`. */
function howToIn(region: () => ReturnType<typeof within>, summaryWords: string) {
  const summary = () => region().getByText(summaryWords);
  const howTo = () => summary().closest("details")!;
  const steps = () => within(howTo()).getAllByRole("heading", { level: 3 });
  const step = (n: number) => steps()[n - 1]!.closest("li")!;
  return { summary, howTo, steps, step };
}
/** An app's 503: this Warden has no settings for it. */
const notSetUp = () => json(503, { error: "This app isn't set up here" });

/**
 * What each asking section but the Catalogues shows once its call has answered, as `SETUP_ROUTES` answers it: the
 * landing tests wait on each but the one they hold.
 */
const ANSWERED_BY = {
  githubApp: () => github().findByRole("link", { name: "Install the GitHub app" }),
  installations: () =>
    vi.waitFor(() => expect(github().queryByText("Loading the Team's GitHub link…")).toBeNull()),
  writeApp: () => grantWrite().findByRole("link", { name: "Install the write app" }),
  writeGrant: () => grantWrite().findByText("No write access granted."),
  repos: () => repos().findByText("No repos linked yet."),
  hook: () =>
    within(screen.getByRole("region", { name: "Agent hook" })).findByText("No hook token yet."),
  laptopProfiles: () =>
    within(screen.getByRole("region", { name: "Laptop profiles" })).findByText(
      "No Laptop profiles yet. Guard Local stays off on your Team's laptops until you add one.",
    ),
};

describe("SetupPage", () => {
  it("asks none of its sections' reads while /api/me names another Team, the one just left (#820)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSetup("admin", { me: meIn("org_left", "admin") });
    await act(() => vi.runAllTimersAsync());

    const READ_PATHS = [
      "/api/github/app",
      "/api/github/installations",
      "/api/github/write-app",
      "/api/github/write-grant",
      "/api/repos",
      "/api/vouch/catalogues",
      "/api/hook",
      "/api/team/laptop-profiles",
    ];
    // That each section then reads as not answering is useTeamRead's (warden-call.test.tsx).
    expect(READ_PATHS.filter((path) => callsTo(path).length > 0)).toEqual([]);
  });

  it("shows an Admin the install link to the App's page on GitHub", async () => {
    renderSetup("admin");

    expect(screen.getByRole("heading", { level: 1, name: "Setup" })).toBeInTheDocument();
    expect(await github().findByRole("link", { name: "Install the GitHub app" })).toHaveAttribute(
      "href",
      INSTALL_URL,
    );
  });

  it("lists the Team's Repo Assets by ref, each with its last Scan in words", async () => {
    renderSetup("member", {
      repos: reposOf(
        repo("web"),
        repo("api", "queued"),
        repo("cli", "running"),
        repo("docs", "done"),
        repo("lib", "failed"),
      ),
    });

    const list = await repos().findByRole("list");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => [...item.children].map((part) => part.textContent)),
    ).toEqual([
      ["https://github.com/acme/web", "Never scanned"],
      ["https://github.com/acme/api", "Queued"],
      ["https://github.com/acme/cli", "Running"],
      ["https://github.com/acme/docs", `Done, ${dayAndTimeWords(ENDED)}`],
      ["https://github.com/acme/lib", failedWords("member")],
    ]);
  });

  it.each<Role>(["admin", "lead", "member"])(
    "as %s, says a failed row's Scan ended, that Warden couldn't finish it, and that Role's next step, with nothing else in the row (#1538)",
    async (role) => {
      renderSetup(role, { repos: reposOf(repo("lib", "failed")) });

      const row = within(await repos().findByRole("list")).getByRole("listitem");
      expect([...row.children].map((part) => part.textContent)).toEqual([
        "https://github.com/acme/lib",
        failedWords(role),
      ]);
    },
  );

  it("says no repos are linked yet when the Team has none", async () => {
    renderSetup("admin");

    expect(await repos().findByText("No repos linked yet.")).toBeInTheDocument();
  });

  it("shows the repos' waiting line, then their refusals as on People", async () => {
    renderSetup("admin", { repos: () => json(409, { error: "not opened" }) });

    expect(repos().getByText("Loading the Team's repos…")).toBeInTheDocument();
    expect(
      await repos().findByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).toBeInTheDocument();
  });

  it.each<Role>(["lead", "member"])(
    "tells a %s an Admin connects GitHub, with no install link and no call for the App",
    async (role) => {
      renderSetup(role);

      expect(github().getByText("An Admin connects GitHub.")).toBeInTheDocument();
      await repos().findByText("No repos linked yet.");
      expect(screen.queryByRole("link", { name: "Install the GitHub app" })).toBeNull();
      expect(callsTo("/api/github/app")).toEqual([]);
    },
  );

  it("tells an Admin GitHub isn't set up on this Warden when the App call answers 503, with no link", async () => {
    renderSetup("admin", {
      githubApp: () => json(503, { error: "GitHub isn't set up here" }),
    });

    expect(await github().findByText("GitHub isn't set up on this Warden.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Install the GitHub app" })).toBeNull();
  });

  it("when the App call answers 403, tells the Admin an Admin connects GitHub, and asks the shell for /api/me again once, after rendering", async () => {
    const errors = vi.spyOn(console, "error");
    serve({
      me: meIn("org_a", "admin"),
      githubApp: () => json(403, { error: "Only an Admin can do this" }),
      installations: () => json(200, { installations: [] }),
      repos: () => json(200, { repos: [] }),
      ...writeRoutes,
    });
    const refreshMe = vi.fn();
    // The shell's refreshMe changes the shell's state, as AppShell's does; its other props stay the same objects
    // across renders, as AppShell's do (a new getToken each render would ask the server again each render).
    function Shell() {
      const [given] = useState(() => props("admin"));
      const [, setAsked] = useState(0);
      const refresh = useCallback(() => {
        refreshMe();
        setAsked((n) => n + 1);
      }, []);
      return <SetupPage {...given} refreshMe={refresh} />;
    }
    render(<Shell />);

    expect(await github().findByText("An Admin connects GitHub.")).toBeInTheDocument();
    // refreshMe runs in an effect after the render that shows the text, so a busy runner can see the text first.
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledOnce());
    // Still once a moment later: the shell's new render doesn't ask again.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(refreshMe).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("SetupPage: the linked read-only installation (#413)", () => {
  const LINKED_AT = "2026-11-27T09:14:00.000Z";
  const linkedOf =
    (...ids: number[]) =>
    () =>
      json(200, {
        installations: ids.map((id) => ({ installation_id: id, linked_at: LINKED_AT })),
      });

  /** Each "GitHub is linked" line in the GitHub section: its words run across the bold part, so it's found as a whole. */
  const linkedLines = () =>
    github().queryAllByText(
      (_, element) =>
        element?.tagName === "P" && /^GitHub is linked: /.test(element.textContent ?? ""),
    );
  const NEXT_STEP =
    "Warden scans the linked repos (see Repos below). What it finds shows on Findings.";
  /** The GitHub section's lines, in order, once nothing in it is still waiting. */
  const sectionLines = () =>
    [...screen.getByRole("region", { name: "GitHub" }).querySelectorAll(":scope > p")].map(
      (line) => line.textContent,
    );

  it.each<[Role, string]>([
    ["admin", "Install the GitHub app on another account"],
    ["lead", "An Admin connects GitHub."],
    ["member", "An Admin connects GitHub."],
  ])(
    "leads the %s's GitHub section with which installation is linked, and since when, then its next step, then %j (#969)",
    async (role, then) => {
      renderSetup(role, { installations: linkedOf(42) });

      await vi.waitFor(() => expect(linkedLines()).toHaveLength(1));
      if (role === "admin") {
        await github().findByRole("link", { name: then });
        // The linked lines moving above it don't make the install link ask for the App again.
        expect(callsTo("/api/github/app")).toHaveLength(1);
      }
      expect(sectionLines()).toEqual([
        `GitHub is linked: installation 42, since ${dayAndTimeWords(LINKED_AT)}.`,
        NEXT_STEP,
        then,
      ]);
      expect(within(linkedLines()[0]!).getByText("GitHub is linked").tagName).toBe("STRONG");
    },
  );

  it.each<Role>(["admin", "member"])(
    "shows the %s the next step once, under both linked installations, its Findings a link to /findings (#969)",
    async (role) => {
      renderSetup(role, { installations: linkedOf(42, 77) });

      await vi.waitFor(() => expect(linkedLines()).toHaveLength(2));
      expect(sectionLines().slice(0, 3)).toEqual([
        `GitHub is linked: installation 42, since ${dayAndTimeWords(LINKED_AT)}.`,
        `GitHub is linked: installation 77, since ${dayAndTimeWords(LINKED_AT)}.`,
        NEXT_STEP,
      ]);
      expect(sectionLines().filter((line) => line === NEXT_STEP)).toHaveLength(1);
      const findings = await github().findByRole("link", { name: "Findings" });
      expect(findings).toHaveAttribute("href", "/findings");
      expect(findings.closest("p")).toHaveTextContent(NEXT_STEP);
      expect(github().getAllByRole("link", { name: "Findings" })).toHaveLength(1);
    },
  );

  it.each<[string, string, Routes, string]>([
    [
      "a linked installation",
      "Install the GitHub app on another account",
      { installations: linkedOf(42) },
      "Install the GitHub app",
    ],
    [
      "no linked installation",
      "Install the GitHub app",
      {},
      "Install the GitHub app on another account",
    ],
  ])("with %s, names an Admin's install link %j (#969)", async (_, name, routes, notName) => {
    renderSetup("admin", routes);
    await vi.waitFor(() =>
      expect(github().queryByText("Loading the Team's GitHub link…")).toBeNull(),
    );

    expect(await github().findByRole("link", { name })).toHaveAttribute("href", INSTALL_URL);
    expect(github().queryByRole("link", { name: notName })).toBeNull();
  });

  it.each<Role>(["admin", "member"])(
    "shows the %s no GitHub is linked line and no next step for a Team with no installation",
    async (role) => {
      renderSetup(role);
      expect(github().getByText("Loading the Team's GitHub link…")).toBeInTheDocument();

      await vi.waitFor(() =>
        expect(github().queryByText("Loading the Team's GitHub link…")).toBeNull(),
      );
      expect(screen.queryByText(/GitHub is linked/)).toBeNull();
      expect(github().queryByText(/What it finds shows on/)).toBeNull();
      expect(github().queryByRole("link", { name: "Findings" })).toBeNull();
    },
  );

  describe("with the read app answering 503 (#1538)", () => {
    const LOST =
      "This Warden has lost its GitHub app settings, so another account can't be added. Whoever runs this Warden adds them again, with the steps below.";
    const NOT_SET_UP = "GitHub isn't set up on this Warden.";
    const { summary, howTo } = howToIn(github, "How to set up the read-only app");

    it("tells an Admin under the linked line that this Warden lost its GitHub app settings, not that GitHub isn't set up, with the how-to closed, which they can open", async () => {
      renderSetup("admin", { githubApp: notSetUp, installations: linkedOf(42) });

      const line = await github().findByText(LOST);
      expect(line).toHaveClass("muted");
      expect(sectionLines()).toEqual([
        `GitHub is linked: installation 42, since ${dayAndTimeWords(LINKED_AT)}.`,
        NEXT_STEP,
        LOST,
      ]);
      expect(screen.queryByText(NOT_SET_UP)).toBeNull();
      expect(howTo()).not.toHaveAttribute("open");

      await userEvent.click(summary());
      expect(howTo()).toHaveAttribute("open");
    });

    it("keeps the how-to closed when the 503 answers before the linked installation does", async () => {
      const installations = deferred<Response>();
      renderSetup("admin", { githubApp: notSetUp, installations: () => installations.promise });
      // The write app's answer comes in as the read app's does, so the read app's 503 is in by now.
      await ANSWERED_BY.writeApp();
      expect(callsTo("/api/github/installations")).toHaveLength(1);
      // Until the installations answer, the 503 can't say which line it is: the section still asks.
      expect(github().getByText("Asking Warden's server about GitHub…")).toBeInTheDocument();
      expect(howTo()).not.toHaveAttribute("open");

      await act(async () => installations.resolve(linkedOf(42)()));

      expect(await github().findByText(LOST)).toBeInTheDocument();
      expect(howTo()).not.toHaveAttribute("open");
    });

    // A refused installations read means Warden doesn't know whether the Team has one linked, so the 503 claims neither
    // line, and the how-to doesn't open by itself (#1577).
    describe("while the installations read is refused (#1577)", () => {
      /** The 503's line, either one, and the asking line it shows while the installations are still read. */
      const expectNoAppLine = () => {
        expect(github().queryByText(NOT_SET_UP)).toBeNull();
        expect(github().queryByText(LOST)).toBeNull();
        expect(github().queryByText("Asking Warden's server about GitHub…")).toBeNull();
      };
      const notAnswering = (): Response => {
        throw new TypeError("Failed to fetch");
      };

      it.each<[string, () => Response, string]>([
        ["no answer", notAnswering, "Warden's server isn't answering"],
        ["a 429", () => json(429, { error: "too many" }, { "Retry-After": "30" }), tryAgainIn(30)],
        ["a 500", () => json(500, { error: "Internal error" }), "Warden's server isn't answering"],
        ["the Team not opened", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED],
      ])(
        "on %s, shows an Admin the installations' refusal, neither 503 line, and the how-to closed",
        async (_case, answer, refusal) => {
          renderSetup("admin", { githubApp: notSetUp, installations: answer });

          expect(await github().findByText(refusal)).toBeInTheDocument();
          // The write app's answer comes in as the read app's does, so the read app's 503 is in by now.
          await ANSWERED_BY.writeApp();
          expectNoAppLine();
          expect(howTo()).not.toHaveAttribute("open");
        },
      );

      /** An Admin's Setup with the read app's 503 in and the installations unanswered, then a Retry `then` answers. */
      const retryAnswering = async (then: () => Response) => {
        let answer: () => Response = notAnswering;
        renderSetup("admin", { githubApp: notSetUp, installations: () => answer() });
        await github().findByText("Warden's server isn't answering");
        await ANSWERED_BY.writeApp();

        answer = then;
        await userEvent.click(github().getByRole("button", { name: "Retry" }));
      };

      it("after a Retry that answers with a linked installation, shows the linked line and the lost-settings line, the how-to still closed", async () => {
        await retryAnswering(linkedOf(42));

        await vi.waitFor(() => expect(linkedLines()).toHaveLength(1));
        expect(await github().findByText(LOST)).toBeInTheDocument();
        expect(github().queryByText(NOT_SET_UP)).toBeNull();
        expect(howTo()).not.toHaveAttribute("open");
      });

      it("after a Retry that answers with none linked, says GitHub isn't set up and opens the how-to", async () => {
        await retryAnswering(() => json(200, { installations: [] }));

        expect(await github().findByText(NOT_SET_UP)).toBeInTheDocument();
        expect(github().queryByText(LOST)).toBeNull();
        expect(howTo()).toHaveAttribute("open");
      });
    });
  });

  it("shows the not-answering line with Retry when the installations can't be read, and the line after Retry", async () => {
    let answer = (): Response => {
      throw new TypeError("Failed to fetch");
    };
    renderSetup("member", { installations: () => answer() });

    expect(await github().findByText("Warden's server isn't answering")).toBeInTheDocument();
    answer = linkedOf(42);
    await userEvent.click(github().getByRole("button", { name: "Retry" }));

    await vi.waitFor(() => expect(linkedLines()).toHaveLength(1));
    expect(linkedLines()[0]).toHaveTextContent(/^GitHub is linked: installation 42, since /);
  });
});

describe("SetupPage: the read-only app's how-to (#407)", () => {
  const HOW_TO = "How to set up the read-only app";
  const { howTo, steps, step } = howToIn(github, HOW_TO);

  it("on the read app's 503, shows an Admin the how-to open under the not-set-up line, on this Warden's own URLs", async () => {
    renderSetup("admin", { githubApp: notSetUp });

    const line = await github().findByText("GitHub isn't set up on this Warden.");
    expect(howTo()).toHaveAttribute("open");
    expect(line.compareDocumentPosition(howTo())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The steps' list is named by its summary, so a screen reader tells this app's steps from the write app's.
    expect(github().getByRole("list", { name: HOW_TO })).toBe(howTo().querySelector("ol"));
    expect(steps().map((h) => h.textContent)).toEqual([
      "Register the app on GitHub",
      "Give Warden the keys",
      "Install and link it",
    ]);
    for (const n of [1, 2, 3]) expect(step(n)).toBeVisible();
    const origin = location.origin;
    const register = within(step(1));
    for (const [label, url] of [
      ["Homepage URL", origin],
      ["Callback URL", `${origin}/setup/github/callback`],
      ["Setup URL", `${origin}/setup/github`],
    ] as const) {
      expect(register.getByText(url, { selector: "code" }).parentElement).toHaveTextContent(
        `${label}: ${url}`,
      );
    }
    // The server's read-only check (`READ_ONLY` in Guard's routes): contents and metadata, each read, nothing else.
    expect(
      within(step(1))
        .getAllByRole("strong")
        .map((permission) => permission.textContent),
    ).toEqual(["Contents: Read-only", "Metadata: Read-only"]);
  });

  it("with the read app answering, shows the install link and the how-to closed", async () => {
    renderSetup("admin");

    const link = await github().findByRole("link", { name: "Install the GitHub app" });
    expect(howTo()).not.toHaveAttribute("open");
    expect(step(1)).not.toBeVisible();
    expect(link.compareDocumentPosition(howTo())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each<Role>(["lead", "member"])("shows a %s no how-to", async (role) => {
    renderSetup(role, { githubApp: notSetUp });

    await repos().findByText("No repos linked yet.");
    expect(screen.queryByText(HOW_TO)).toBeNull();
  });
});

describe("SetupPage: Grant write access (#224, story 5)", () => {
  const write = () => within(screen.getByRole("region", { name: "Grant write access" }));
  const GRANTED_AT = "2026-11-26T09:14:00.000Z";
  const grant = (installationId: number) => ({
    installation_id: installationId,
    granted_by: "user_admin_secret_id",
    granted_at: GRANTED_AT,
  });

  it("sits between GitHub and Repos, and shows an Admin the write app's install link", async () => {
    renderSetup("admin");

    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "GitHub",
      "Grant write access",
      "Repos",
      "Catalogues",
      "Agent hook",
      "Laptop profiles",
      "Delete Team",
    ]);
    expect(write().getByText("Asking Warden's server about the write app…")).toBeInTheDocument();
    expect(await write().findByRole("link", { name: "Install the write app" })).toHaveAttribute(
      "href",
      WRITE_INSTALL_URL,
    );
  });

  it("tells an Admin Fix PRs aren't set up on this Warden when the write app answers 503, with no link", async () => {
    renderSetup("admin", {
      writeApp: () => json(503, { error: "Fix PRs aren't set up on this Warden" }),
    });

    expect(await write().findByText("Fix PRs aren't set up on this Warden.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Install the write app" })).toBeNull();
  });

  it("when the write app answers 403, tells the Admin an Admin grants write access, and asks for /api/me again", async () => {
    const { refreshMe } = renderSetup("admin", {
      writeApp: () => json(403, { error: "Only an Admin can do this" }),
    });

    expect(await write().findByText("An Admin grants write access.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Install the write app" })).toBeNull();
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledOnce());
  });

  it("when both apps answer 403, asks for /api/me again once, for both sections (#325)", async () => {
    const forbidden = () => json(403, { error: "Only an Admin can do this" });
    const { refreshMe } = renderSetup("admin", { githubApp: forbidden, writeApp: forbidden });

    expect(await github().findByText("An Admin connects GitHub.")).toBeInTheDocument();
    expect(await write().findByText("An Admin grants write access.")).toBeInTheDocument();
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalled());
    // Both sections' effects have run once both lines show and React has settled.
    await act(async () => {});
    expect(refreshMe).toHaveBeenCalledOnce();
  });

  it("shows the not-answering line with Retry when the write app answers 502, and the link after Retry, with focus (#1029)", async () => {
    let answer = () => json(502, { error: "GitHub didn't answer" });
    renderSetup("admin", { writeApp: () => answer() });

    expect(await write().findByText("Warden's server isn't answering")).toBeInTheDocument();
    answer = writeApp;
    await userEvent.click(write().getByRole("button", { name: "Retry" }));

    expect(await write().findByRole("link", { name: "Install the write app" })).toHaveFocus();
  });

  it.each<Role>(["lead", "member"])(
    "tells a %s an Admin grants write access, with no link, no how-to (story 16) and no call for the write app",
    async (role) => {
      renderSetup(role);

      expect(write().getByText("An Admin grants write access.")).toBeInTheDocument();
      await write().findByText("No write access granted.");
      expect(screen.queryByRole("link", { name: "Install the write app" })).toBeNull();
      expect(screen.queryByText("How to set up the write app")).toBeNull();
      expect(callsTo("/api/github/write-app")).toEqual([]);
    },
  );

  it.each<Role>(["admin", "member"])(
    "shows a %s the Team's grant: none, then one line per installation, without who granted it",
    async (role) => {
      renderSetup(role);
      expect(write().getByText("Loading the Team's write access…")).toBeInTheDocument();
      expect(await write().findByText("No write access granted.")).toBeInTheDocument();
      cleanup();

      renderSetup(role, { writeGrant: () => json(200, { installations: [grant(42), grant(77)] }) });

      expect(
        await write().findByText(
          `Write access granted: installation 42, ${dayAndTimeWords(GRANTED_AT)}`,
        ),
      ).toBeInTheDocument();
      expect(
        write().getByText(`Write access granted: installation 77, ${dayAndTimeWords(GRANTED_AT)}`),
      ).toBeInTheDocument();
      expect(write().queryByText("No write access granted.")).toBeNull();
      expect(screen.queryByText(/user_admin_secret_id/)).toBeNull();
    },
  );

  it.each([
    ["Team not opened", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED],
    [
      "no Team",
      () => json(403, { error: "no team" }),
      "Choose a Team first, from the switcher above.",
    ],
  ])("shows the grant's refusal when it can't be read: %s", async (_name, answer, words) => {
    renderSetup("member", { writeGrant: answer });

    expect(await write().findByText(words)).toBeInTheDocument();
  });

  it("shows the grant's not-answering line with Retry, and the grant after Retry", async () => {
    let answer = (): Response => {
      throw new TypeError("Failed to fetch");
    };
    renderSetup("member", { writeGrant: () => answer() });

    expect(await write().findByText("Warden's server isn't answering")).toBeInTheDocument();
    answer = noGrants;
    await userEvent.click(write().getByRole("button", { name: "Retry" }));

    expect(await write().findByText("No write access granted.")).toBeInTheDocument();
  });
});

describe("SetupPage: the write app's how-to (#224, story 16)", () => {
  const write = grantWrite;
  const HOW_TO = "How to set up the write app";
  const { summary, howTo, steps, step } = howToIn(write, HOW_TO);
  const STEPS = ["Register the app on GitHub", "Give Warden the keys", "Install and link it"];

  it("on the write app's 503, shows the how-to open under the not-set-up line and above the grant, with its three steps in order", async () => {
    renderSetup("admin", { writeApp: notSetUp });

    const line = await write().findByText("Fix PRs aren't set up on this Warden.");
    expect(howTo()).toHaveAttribute("open");
    expect(write().getByRole("list", { name: HOW_TO })).toBe(howTo().querySelector("ol"));
    expect(steps().map((h) => h.textContent)).toEqual(STEPS);
    for (const n of [1, 2, 3]) expect(step(n)).toBeVisible();
    expect(line.compareDocumentPosition(howTo())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const grantLine = await write().findByText("No write access granted.");
    expect(howTo().compareDocumentPosition(grantLine)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("with the write app answering, shows the install link and the how-to closed; opening it shows the same steps", async () => {
    renderSetup("admin");

    const link = await write().findByRole("link", { name: "Install the write app" });
    expect(howTo()).not.toHaveAttribute("open");
    expect(step(1)).not.toBeVisible();
    expect(link.compareDocumentPosition(howTo())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await userEvent.click(summary());

    expect(howTo()).toHaveAttribute("open");
    expect(steps().map((h) => h.textContent)).toEqual(STEPS);
    for (const n of [1, 2, 3]) expect(step(n)).toBeVisible();
  });

  it.each([
    [
      "while the write app's call waits",
      () => deferred<Response>().promise,
      "Asking Warden's server about the write app…",
    ],
    [
      "on its 403",
      () => json(403, { error: "Only an Admin can do this" }),
      "An Admin grants write access.",
    ],
    [
      "when it doesn't answer",
      () => json(502, { error: "GitHub didn't answer" }),
      "Warden's server isn't answering",
    ],
  ])("shows an Admin the how-to closed %s", async (_name, answer, words) => {
    renderSetup("admin", { writeApp: answer });

    expect(await write().findByText(words)).toBeInTheDocument();
    expect(summary()).toBeInTheDocument();
    expect(howTo()).not.toHaveAttribute("open");
  });

  it("stays as the person left it when the write app is asked again and the grant is read again", async () => {
    const { rerender, ...given } = renderSetup("admin", { writeApp: notSetUp });
    await write().findByText("Fix PRs aren't set up on this Warden.");
    expect(howTo()).toHaveAttribute("open");

    await userEvent.click(summary());
    expect(howTo()).not.toHaveAttribute("open");
    // A new getToken asks both routes again: the write app's answer comes in again, 503 as before.
    rerender(
      <SetupPage {...given} getToken={vi.fn(async () => "session-token" as string | null)} />,
    );

    await vi.waitFor(() => expect(callsTo("/api/github/write-app")).toHaveLength(2));
    await vi.waitFor(() => expect(callsTo("/api/github/write-grant")).toHaveLength(2));
    await write().findByText("Fix PRs aren't set up on this Warden.");
    expect(howTo()).not.toHaveAttribute("open");
  });

  // The write app's 503 reads the Team's write grants, as the read app's reads its linked installations (#1577): with a
  // grant it says this Warden lost the write app's settings; while the grants read is refused it claims neither (#1585).
  describe("with the write app answering 503, by what's known of the Team's write grants (#1585)", () => {
    const NOT_SET_UP = "Fix PRs aren't set up on this Warden.";
    const LOST =
      "This Warden has lost its write app settings, so write access can't be granted to another account. Whoever runs this Warden adds them again, with the steps below.";
    const ASKING = "Asking Warden's server about the write app…";
    const GRANTED_AT = "2026-11-26T09:14:00.000Z";
    const GRANT_LINE = `Write access granted: installation 42, ${dayAndTimeWords(GRANTED_AT)}`;
    const oneGrant = () =>
      json(200, {
        installations: [
          { installation_id: 42, granted_by: "user_admin_secret_id", granted_at: GRANTED_AT },
        ],
      });
    const notAnswering = (): Response => {
      throw new TypeError("Failed to fetch");
    };
    /** The write app's call has answered: its asking line has gone (it shows while either read still waits). */
    const writeAppAnswered = () => vi.waitFor(() => expect(write().queryByText(ASKING)).toBeNull());

    it.each<[string, () => Response, string]>([
      ["no answer", notAnswering, "Warden's server isn't answering"],
      ["a 429", () => json(429, { error: "too many" }, { "Retry-After": "30" }), tryAgainIn(30)],
      ["a 500", () => json(500, { error: "Internal error" }), "Warden's server isn't answering"],
      ["the Team not opened", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED],
    ])(
      "with the grants read refused (%s), shows an Admin the grants' refusal, neither 503 line, and the how-to closed",
      async (_case, answer, refusal) => {
        renderSetup("admin", { writeApp: notSetUp, writeGrant: answer });

        expect(await write().findByText(refusal)).toBeInTheDocument();
        await writeAppAnswered();
        expect(write().queryByText(NOT_SET_UP)).toBeNull();
        expect(write().queryByText(LOST)).toBeNull();
        expect(howTo()).not.toHaveAttribute("open");
      },
    );

    it("with one write grant, shows the grant line and the lost-settings line, the how-to closed, which they can open", async () => {
      renderSetup("admin", { writeApp: notSetUp, writeGrant: oneGrant });

      const line = await write().findByText(LOST);
      expect(line).toHaveClass("muted");
      expect(write().getByText(GRANT_LINE)).toBeInTheDocument();
      expect(write().queryByText(NOT_SET_UP)).toBeNull();
      expect(howTo()).not.toHaveAttribute("open");

      await userEvent.click(summary());
      expect(howTo()).toHaveAttribute("open");
    });

    it("shows the asking line, the how-to closed, while the grants are still read after the 503", async () => {
      const grants = deferred<Response>();
      renderSetup("admin", { writeApp: notSetUp, writeGrant: () => grants.promise });
      // The read app's answer comes in as the write app's does, so the write app's 503 is in by now.
      await ANSWERED_BY.githubApp();
      expect(callsTo("/api/github/write-grant")).toHaveLength(1);
      expect(write().getByText(ASKING)).toBeInTheDocument();
      expect(howTo()).not.toHaveAttribute("open");

      await act(async () => grants.resolve(oneGrant()));

      expect(await write().findByText(LOST)).toBeInTheDocument();
      expect(howTo()).not.toHaveAttribute("open");
    });

    it("after a Retry of the refused grants read that answers one grant, shows the lost-settings line, the how-to still closed", async () => {
      let answer: () => Response = notAnswering;
      renderSetup("admin", { writeApp: notSetUp, writeGrant: () => answer() });
      await write().findByText("Warden's server isn't answering");
      await writeAppAnswered();

      answer = oneGrant;
      await userEvent.click(write().getByRole("button", { name: "Retry" }));

      expect(await write().findByText(LOST)).toBeInTheDocument();
      expect(write().getByText(GRANT_LINE)).toBeInTheDocument();
      expect(write().queryByText(NOT_SET_UP)).toBeNull();
      expect(howTo()).not.toHaveAttribute("open");
    });

    it("asks for the Team's write grants once per Setup load: the list and the 503's line share the read", async () => {
      renderSetup("admin", { writeApp: notSetUp, writeGrant: oneGrant });

      await write().findByText(LOST);
      await act(async () => {});
      const gets = callsTo("/api/github/write-grant").filter(
        ([, init]) => (init?.method ?? "GET") === "GET",
      );
      expect(gets).toHaveLength(1);
    });
  });
});

describe("SetupPage: Scan now (story 2)", () => {
  const scanNow = () => repos().getByRole("button", { name: "Scan now" });
  /** The Scan progress panel's first line (spec #1275, story 8), which took the place of "A Scan is under way.". */
  const STARTING = "Starting the Scan…";
  const OLD_UNDER_WAY = "A Scan is under way.";
  /**
   * The panel's first line, or null with no panel. With none, its status region waits on the page empty, so a screen
   * reader announces the first line (#1321); `statusRegion` gives the region itself.
   */
  const statusRegion = () => repos().queryByRole("status");
  const panelLine = () => {
    const region = statusRegion();
    return region?.textContent ? region : null;
  };
  const bar = () => repos().queryByRole("progressbar", { name: "Scan progress" });
  /** Scan now is ready again: neither disabled nor `aria-disabled`, as it is while busy or a Scan is under way. */
  const expectReady = () => {
    expect(scanNow()).toBeEnabled();
    expect(scanNow()).not.toHaveAttribute("aria-disabled");
  };
  /** Scan now waits: `aria-disabled`, not `disabled`, so it keeps focus (#695). */
  const expectWaiting = () => {
    expect(scanNow()).toBeEnabled();
    expect(scanNow()).toHaveAttribute("aria-disabled", "true");
  };

  it.each<Role>(["lead", "admin"])("gives a %s Scan now above the repo list", async (role) => {
    renderSetup(role, { repos: reposOf(repo("web", "done")) });

    const button = await repos().findByRole("button", { name: "Scan now" });
    expect(button).toBeEnabled();
    expect(button.compareDocumentPosition(repos().getByRole("list"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  describe("opened at #setup-repos, Findings' Scan now link (#342)", () => {
    // jsdom lays nothing out, so it has no scrollIntoView: each test gives Element one, and records what it was called on.
    const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
    beforeEach(() => {
      scrolled.mockReset();
      Element.prototype.scrollIntoView = scrolled;
    });
    afterEach(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });

    it("brings the Repos heading into view once the list answers, and not again when the list is read again", async () => {
      window.history.replaceState(null, "", "/setup#setup-repos");
      const list = deferred<Response>();
      let reads = 0;
      renderSetup("lead", {
        repos: () => (reads++ === 0 ? list.promise : reposOf(repo("web", "queued"))()),
        startScan: () => json(202, scan("queued")),
      });

      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(1));
      expect(scrolled).not.toHaveBeenCalled();
      list.resolve(reposOf(repo("web", "done"))());

      await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
      await repos().findByText(STARTING);

      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]).toBe(
        screen.getByRole("heading", { level: 2, name: "Repos" }),
      );
    });

    it("scrolls nothing when the address has no #setup-repos", async () => {
      window.history.replaceState(null, "", "/setup");
      renderSetup("lead", { repos: reposOf(repo("web", "done")) });

      await repos().findByRole("button", { name: "Scan now" });
      expect(scrolled).not.toHaveBeenCalled();
    });
  });

  describe("the Scan progress panel (spec #1275, story 8)", () => {
    const acme = (name: string) => ({
      kind: "repo" as const,
      ref: `https://github.com/acme/${name}`,
    });
    const THREE = [acme("robot-arm"), acme("planner"), acme("docs-site")];
    /** The panel's lines, each its mark, ref and words as one string. */
    const panelLines = () =>
      [...panelLine()!.parentElement!.querySelectorAll(".scan-progress-repos li")].map(
        (line) => line.textContent,
      );
    /** A Scan of the three Repos, running, the second being read and the first done with one Finding. */
    const secondOfThree = scan("running", {
      assets: THREE,
      progress: {
        current: acme("planner"),
        done: [{ asset: acme("robot-arm"), outcome: "read", found: 1 }],
      },
    });

    it("shows a Lead the Scan running when Setup opens: its first line, the bar, a line per Repo and what it checks for", async () => {
      renderSetup("lead", {
        repos: reposOf(
          repo("robot-arm", secondOfThree),
          repo("planner", secondOfThree),
          repo("docs-site", secondOfThree),
        ),
      });

      expect(await repos().findByRole("status")).toHaveTextContent(
        "Checking https://github.com/acme/planner · 2 of 3 Repos",
      );
      expect(bar()).toHaveAttribute("aria-valuemin", "0");
      expect(bar()).toHaveAttribute("aria-valuemax", "3");
      expect(bar()).toHaveAttribute("aria-valuenow", "1");
      expect(bar()).toHaveAttribute("aria-valuetext", "1 of 3 Repos");
      expect(panelLines()).toEqual([
        "✓https://github.com/acme/robot-arm 1 Finding",
        "…https://github.com/acme/planner checking",
        "·https://github.com/acme/docs-site",
      ]);
      // Each mark is hidden from a screen reader: the words say it.
      for (const mark of panelLine()!.parentElement!.querySelectorAll(".scan-progress-mark")) {
        expect(mark).toHaveAttribute("aria-hidden", "true");
      }
      expect(
        repos().getByText("Checking for: secrets, agent permissions and agent tools."),
      ).toBeInTheDocument();
      expect(repos().getAllByText("Running")).toHaveLength(3);
    });

    it.each(["done", "failed"] as const)(
      "shows no panel when Setup opens after the Scan ended %s",
      async (state) => {
        renderSetup("admin", { repos: reposOf(repo("web", state), repo("api", state)) });

        await repos().findByRole("button", { name: "Scan now" });
        expect(panelLine()).toBeNull();
        expect(bar()).toBeNull();
        expect(repos().queryByText(/^Checking for: /)).toBeNull();
        expect(repos().getAllByText(/^(Done|Failed), /)).toHaveLength(2);
      },
    );

    it("of two Scans under way across the list, shows the newest by queued_at", async () => {
      const running = (id: string, queuedAt: string, name: string) =>
        scan("running", {
          id,
          queued_at: queuedAt,
          assets: [acme(name)],
          progress: { current: acme(name), done: [] },
        });
      renderSetup("admin", {
        repos: reposOf(
          repo(
            "web",
            running("0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a51", "2026-11-25T09:00:00.000Z", "web"),
          ),
          repo(
            "api",
            running("0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a52", "2026-11-25T09:05:00.000Z", "api"),
          ),
          repo(
            "docs",
            running("0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a53", "2026-11-25T08:00:00.000Z", "docs"),
          ),
        ),
      });

      expect(await repos().findByRole("status")).toHaveTextContent(
        "Checking https://github.com/acme/api · 1 of 1 Repo",
      );
      expect(repos().getAllByRole("status")).toHaveLength(1);
    });

    it("gives a Member no panel while a Scan runs, and the rows say Running", async () => {
      renderSetup("member", {
        repos: reposOf(repo("robot-arm", secondOfThree), repo("planner", secondOfThree)),
      });

      expect(await repos().findAllByText("Running")).toHaveLength(2);
      expect(panelLine()).toBeNull();
      expect(bar()).toBeNull();
      expect(repos().queryByText(/^Checking /)).toBeNull();
    });
  });

  it("gives a Member each repo's last Scan and no Scan now", async () => {
    renderSetup("member", { repos: reposOf(repo("web", "done")) });

    await repos().findByRole("list");
    expect(repos().queryByRole("button", { name: "Scan now" })).toBeNull();
  });

  it("shows no Scan now while the list loads, or with no repos", async () => {
    renderSetup("admin");

    expect(repos().getByText("Loading the Team's repos…")).toBeInTheDocument();
    expect(repos().queryByRole("button", { name: "Scan now" })).toBeNull();
    await repos().findByText("No repos linked yet.");
    expect(repos().queryByRole("button", { name: "Scan now" })).toBeNull();
  });

  it("shows no Scan now when the list can't be read", async () => {
    renderSetup("admin", { repos: () => json(409, { error: "not opened" }) });

    expect(await repos().findByText(TEAM_NOT_OPENED)).toBeInTheDocument();
    expect(repos().queryByRole("button", { name: "Scan now" })).toBeNull();
  });

  it("starts one Guard Scan of the first MAX_SCAN_ASSETS repos in the list's order, busy until it answers, then reads the list again", async () => {
    const listed = Array.from({ length: MAX_SCAN_ASSETS + 1 }, (_, i) =>
      repo(`r${String(i).padStart(3, "0")}`, "done"),
    );
    let answer = reposOf(...listed);
    const started = deferred<Response>();
    renderSetup("lead", { repos: () => answer(), startScan: () => started.promise });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    expectWaiting();
    expect(scanNow()).toHaveAttribute("aria-busy", "true");
    expect(callsTo("/api/scans")).toHaveLength(1);
    expect(JSON.parse(String(callsTo("/api/scans")[0]![1]?.body))).toEqual({
      module: "guard",
      assets: listed.slice(0, MAX_SCAN_ASSETS).map((listedRepo) => listedRepo.asset),
    });

    answer = reposOf(...listed.map((listedRepo) => ({ ...listedRepo, last_scan: scan("queued") })));
    started.resolve(json(202, scan("queued")));

    expect(await repos().findByText(STARTING)).toBeInTheDocument();
    expect(callsTo("/api/repos")).toHaveLength(2);
    expectWaiting();
    expect(scanNow()).not.toHaveAttribute("aria-busy", "true");
  });

  it("has the panel's status region on the page, empty, before the press, and says 'Starting the Scan…' in it, so a screen reader announces the start (#1321)", async () => {
    const started = deferred<Response>();
    // The list isn't read again before the test ends, so the started Scan stays queued.
    const reread = deferred<Response>();
    let reads = 0;
    renderSetup("lead", {
      repos: () => (reads++ === 0 ? reposOf(repo("web", "done"))() : reread.promise),
      startScan: () => started.promise,
    });

    await repos().findByRole("button", { name: "Scan now" });
    const region = statusRegion()!;
    expect(region).toBeEmptyDOMElement();
    expect(bar()).toBeNull();
    await userEvent.click(scanNow());
    started.resolve(json(202, scan("queued")));

    await vi.waitFor(() => expect(region).toHaveTextContent(STARTING));
    expect(statusRegion()).toBe(region);
    expect(repos().getAllByRole("status")).toHaveLength(1);
  });

  it("reads the started repos as queued from the 202 at once, with the progress panel's 'Starting the Scan…' in place of 'A Scan is under way.', so a click before the list answers again sends nothing (#1321)", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSetup("admin", {
      repos: () =>
        reads++ === 0 ? reposOf(repo("web", "done"), repo("api", "done"))() : reread.promise,
      startScan: () => json(202, scan("queued")),
    });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    // The status region is on the page before the press (#1321), so wait for its words, not for it.
    await vi.waitFor(() => expect(panelLine()).toHaveTextContent(STARTING));
    expect(repos().queryByText(OLD_UNDER_WAY)).toBeNull();
    expect(bar()).toHaveAttribute("aria-valuenow", "0");
    expect(bar()).toHaveAttribute("aria-valuemax", "1");
    expect(bar()).toHaveAttribute("aria-valuetext", "0 of 1 Repo");
    expect(
      repos().getByText("Checking for: secrets, agent permissions and agent tools."),
    ).toBeInTheDocument();
    // The panel sits under Scan now, above the repo list.
    const panel = panelLine()!.parentElement!;
    expect(scanNow().compareDocumentPosition(panel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const repoList = screen.getByRole("region", { name: "Repos" }).querySelector(".repo-list")!;
    expect(panel.compareDocumentPosition(repoList)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The rows keep their own words.
    expect(repos().getByText("Queued")).toBeInTheDocument();
    expect(repos().getByText(`Done, ${dayAndTimeWords(ENDED)}`)).toBeInTheDocument();
    expectWaiting();
    await userEvent.click(scanNow());
    expect(callsTo("/api/scans")).toHaveLength(1);
    expect(callsTo("/api/repos")).toHaveLength(2);
  });

  it("keeps focus on Scan now while the first start runs and once it's under way, and a second Enter or click sends nothing", async () => {
    const started = deferred<Response>();
    let reads = 0;
    renderSetup("admin", {
      // The read after the start finds the Scan queued, so the list stays under way.
      repos: () =>
        reads++ === 0 ? reposOf(repo("web", "done"))() : reposOf(repo("web", "queued"))(),
      startScan: () => started.promise,
    });
    const button = await repos().findByRole("button", { name: "Scan now" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    expectWaiting();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(button);

    expect(callsTo("/api/scans")).toHaveLength(1);
    started.resolve(json(202, scan("queued")));
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
    expect(await repos().findByText("Queued")).toBeInTheDocument();
    expect(panelLine()).toHaveTextContent(STARTING);
    expectWaiting();
    expect(scanNow()).toHaveFocus();
  });

  it("waits (aria-disabled) with the progress panel while a listed repo's last Scan is queued or running, and a click sends nothing", async () => {
    renderSetup("lead", { repos: reposOf(repo("web", "done"), repo("api", "running")) });

    expect(await repos().findByRole("status")).toHaveTextContent(STARTING);
    expectWaiting();
    expect(scanNow()).not.toHaveAttribute("aria-busy", "true");
    await userEvent.click(scanNow());
    expect(callsTo("/api/scans")).toHaveLength(0);
  });

  // A 400 may answer a list gone stale (a repo the Team no longer holds), so the list is read again after it.
  it.each([
    [
      "a 400, in the server's words",
      () => json(400, { error: "assets: not the Team's" }),
      "assets: not the Team's",
      2,
    ],
    [
      "a 503, in the server's words",
      () => json(503, { error: "Scans aren't set up here" }),
      "Scans aren't set up here",
      1,
    ],
    ["a 409", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED, 1],
    [
      "a 429 with Retry-After: 120",
      () => json(429, { error: "too many" }, { "Retry-After": "120" }),
      "Too many tries: try again in 2 min",
      1,
    ],
    [
      "no answer",
      (): Response => {
        throw new TypeError("Failed to fetch");
      },
      NOT_ANSWERING,
      1,
    ],
  ])(
    "shows %s in the refusal line under the button, and gives the button back",
    async (_name, refusal, words, reads) => {
      renderSetup("lead", { repos: reposOf(repo("web", "done")), startScan: refusal });

      await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

      expect(await repos().findByRole("alert")).toHaveTextContent(words);
      expectReady();
      expect(scanNow()).not.toHaveAttribute("aria-busy", "true");
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(reads));
    },
  );

  // The server may have stored the Scan before it failed, so the list is read again, as after a 502. A 400 with no
  // words takes the same "couldn't start" line, and any 5xx in its words the 502's below.
  it("shows a 500 with no words and reads the list again", async () => {
    renderSetup("lead", {
      repos: reposOf(repo("web", "done")),
      startScan: () => new Response("Internal Server Error", { status: 500 }),
    });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    expect(await repos().findByRole("alert")).toHaveTextContent("Warden couldn't start the Scan.");
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
    expectReady();
  });

  it("shows a 502's words and reads the list again", async () => {
    let answer = reposOf(repo("web", "done"));
    renderSetup("lead", {
      repos: () => answer(),
      startScan: () => {
        answer = reposOf(repo("web", "failed"));
        return json(502, { error: "The Scan couldn't be started" });
      },
    });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    expect(await repos().findByRole("alert")).toHaveTextContent("The Scan couldn't be started");
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
    expect(await repos().findByText(failedWords("lead"))).toBeInTheDocument();
    expectReady();
  });

  it("on a 403, says only a Lead or an Admin starts a Scan and asks /api/me again", async () => {
    const { refreshMe } = renderSetup("lead", {
      repos: reposOf(repo("web", "done")),
      startScan: () => json(403, { error: "Only a lead can do this" }),
    });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    expect(await repos().findByRole("alert")).toHaveTextContent(
      "Only a Lead or an Admin starts a Scan.",
    );
    expect(refreshMe).toHaveBeenCalledOnce();
    expectReady();
  });

  it("on a 403 that lowers the Role to Member, moves focus from Scan now to the refusal line as the button goes (#740)", async () => {
    const { rerender, ...given } = renderSetup("lead", {
      repos: reposOf(repo("web", "done")),
      startScan: () => json(403, { error: "Only a lead can do this" }),
    });
    const button = await repos().findByRole("button", { name: "Scan now" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    const refusal = await repos().findByRole("alert");
    expect(button).toHaveFocus();
    // The shell's /api/me answers with the lowered Role.
    rerender(<SetupPage {...given} me={{ ...given.me, role: "member" }} />);

    expect(repos().queryByRole("button", { name: "Scan now" })).toBeNull();
    expect(screen.getByRole("region", { name: "Repos" })).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(refusal).toHaveFocus();
  });

  it("ends the session when the start answers 401", async () => {
    const { onSessionEnded } = renderSetup("lead", {
      repos: reposOf(repo("web", "done")),
      startScan: () => json(401, { error: "signed out" }),
    });

    await userEvent.click(await repos().findByRole("button", { name: "Scan now" }));

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });

  // That no POST goes while /api/me names another Team is github-setup.test.ts's (scanReposInTeam); here, what it says.
  it("on the Team check's 429, says so as an alert and gives the button back (#381)", async () => {
    const { me, refuse } = meUntilRefused("lead");
    renderSetup("lead", {
      me,
      repos: reposOf(repo("web", "done")),
      startScan: () => json(202, scan("queued")),
    });

    const button = await repos().findByRole("button", { name: "Scan now" });
    refuse();
    await userEvent.click(button);

    expect(await repos().findByRole("alert")).toHaveTextContent(
      "Too many sign-in attempts. Try again in 30 seconds.",
    );
    expectReady();
    expect(scanNow()).not.toHaveAttribute("aria-busy", "true");
  });

  describe("reading the list again while a Scan is under way", () => {
    // Only the timeouts are fake: vi.waitFor moves them on 50 ms for each check it makes.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    it("reads GET /api/repos every 5 s while a listed Scan is queued or running, and stops once all are done or failed", async () => {
      const states: ScanState[] = ["queued", "running", "failed"];
      let reads = 0;
      renderSetup("member", {
        repos: () => reposOf(repo("web", states[Math.min(reads++, states.length - 1)]!))(),
      });
      await vi.waitFor(() => expect(repos().getByText("Queued")).toBeInTheDocument());

      await act(() => vi.advanceTimersByTimeAsync(4_800));
      expect(callsTo("/api/repos")).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(300));
      await vi.waitFor(() => expect(repos().getByText("Running")).toBeInTheDocument());
      expect(callsTo("/api/repos")).toHaveLength(2);

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(repos().getByText(failedWords("member"))).toBeInTheDocument());
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(callsTo("/api/repos")).toHaveLength(3);
    });

    it.each([
      [
        "done",
        "Scan done.",
        ["✓https://github.com/acme/web clean", "–https://github.com/acme/api not read"],
      ],
      [
        "failed",
        "The Scan failed after 1 of 2 Repos.",
        ["✓https://github.com/acme/web clean", "·https://github.com/acme/api"],
      ],
    ] as const)(
      "keeps the panel once the Scan under way ends %s, saying so with each Repo's outcome, and stops reading the list (#1321)",
      async (state, headline, lines) => {
        const web = { kind: "repo" as const, ref: "https://github.com/acme/web" };
        const api = { kind: "repo" as const, ref: "https://github.com/acme/api" };
        const webDone = { asset: web, outcome: "read" as const, found: 0 };
        const scans: ScanBody[] = [
          scan("running", { assets: [web, api], progress: { current: web, done: [] } }),
          scan(state, {
            assets: [web, api],
            progress: {
              current: null,
              done:
                state === "done"
                  ? [webDone, { asset: api, outcome: "skipped", found: 0 }]
                  : [webDone],
            },
          }),
        ];
        let reads = 0;
        renderSetup("admin", {
          repos: () => {
            const last = scans[Math.min(reads++, scans.length - 1)]!;
            return reposOf(repo("web", last), repo("api", last))();
          },
        });
        await vi.waitFor(() =>
          expect(panelLine()).toHaveTextContent(
            "Checking https://github.com/acme/web · 1 of 2 Repos",
          ),
        );

        await act(() => vi.advanceTimersByTimeAsync(5_100));
        await vi.waitFor(() => expect(panelLine()).toHaveTextContent(headline));
        expect(
          [...panelLine()!.parentElement!.querySelectorAll(".scan-progress-repos li")].map(
            (line) => line.textContent,
          ),
        ).toEqual(lines);
        expect(bar()).toHaveAttribute("aria-valuenow", String(state === "done" ? 2 : 1));
        expect(repos().getAllByText(state === "done" ? /^Done, / : /^Failed, /)).toHaveLength(2);
        expectReady();

        await act(() => vi.advanceTimersByTimeAsync(20_000));
        expect(callsTo("/api/repos")).toHaveLength(2);
        expect(panelLine()).toHaveTextContent(headline);
      },
    );

    it("keeps the ended Scan it showed while an older Scan still runs, until a Scan queued after it starts (#1321)", async () => {
      const web = { kind: "repo" as const, ref: "https://github.com/acme/web" };
      const api = { kind: "repo" as const, ref: "https://github.com/acme/api" };
      const older = scan("running", {
        id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a51",
        queued_at: "2026-11-25T09:00:00.000Z",
        assets: [web],
        progress: { current: web, done: [] },
      });
      const shownRunning = scan("running", {
        id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a52",
        queued_at: "2026-11-25T09:05:00.000Z",
        assets: [api],
        progress: { current: api, done: [] },
      });
      const shownDone = scan("done", {
        ...shownRunning,
        state: "done",
        ended_at: ENDED,
        progress: { current: null, done: [{ asset: api, outcome: "read", found: 0 }] },
      });
      const later = scan("queued", {
        id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a53",
        queued_at: "2026-11-25T09:20:00.000Z",
        assets: [api],
      });
      const answers = [
        reposOf(repo("web", older), repo("api", shownRunning)),
        reposOf(repo("web", older), repo("api", shownDone)),
        reposOf(repo("web", older), repo("api", shownDone)),
        reposOf(repo("web", older), repo("api", later)),
      ];
      let reads = 0;
      renderSetup("admin", { repos: () => answers[Math.min(reads++, answers.length - 1)]!() });
      await vi.waitFor(() =>
        expect(panelLine()).toHaveTextContent("Checking https://github.com/acme/api · 1 of 1 Repo"),
      );

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
      await vi.waitFor(() => expect(panelLine()).toHaveTextContent("Scan done."));
      // The older Scan still runs, so the list is read again, and the ended Scan stays.
      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(3));
      expect(panelLine()).toHaveTextContent("Scan done.");

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(4));
      await vi.waitFor(() => expect(panelLine()).toHaveTextContent("Starting the Scan…"));
    });

    it("asks the header's first-day start again once, when the Scan under way ends (#945)", async () => {
      const states: ScanState[] = ["running", "failed"];
      let reads = 0;
      const given = renderSetup("admin", {
        repos: () => reposOf(repo("web", states[Math.min(reads++, states.length - 1)]!))(),
      });
      await vi.waitFor(() => expect(repos().getByText("Running")).toBeInTheDocument());
      expect(given.refreshStart).not.toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(repos().getByText(failedWords("admin"))).toBeInTheDocument());
      expect(given.refreshStart).toHaveBeenCalledTimes(1);
    });

    it("keeps the last list on screen, and reading every 5 s, when one read while a Scan is under way fails", async () => {
      const answers = [
        reposOf(repo("web", "queued")),
        () => json(502, { error: "Bad gateway" }),
        reposOf(repo("web", "failed")),
      ];
      let reads = 0;
      renderSetup("member", { repos: () => answers[Math.min(reads++, answers.length - 1)]!() });
      await vi.waitFor(() => expect(repos().getByText("Queued")).toBeInTheDocument());

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
      expect(repos().getByText("Queued")).toBeInTheDocument();
      expect(repos().queryByRole("alert")).toBeNull();

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(repos().getByText(failedWords("member"))).toBeInTheDocument());
      expect(callsTo("/api/repos")).toHaveLength(3);
    });

    it("stops reading once the page is gone", async () => {
      const { unmount } = renderSetup("member", { repos: reposOf(repo("web", "running")) });
      await vi.waitFor(() => expect(repos().getByText("Running")).toBeInTheDocument());

      unmount();
      await act(() => vi.advanceTimersByTimeAsync(20_000));

      expect(callsTo("/api/repos")).toHaveLength(1);
    });
  });
});

describe("SetupPage: Catalogues (spec #341, slice 5)", () => {
  const catalogues = () => within(screen.getByRole("region", { name: "Catalogues" }));
  const entry = () => within(catalogues().getByRole("listitem"));
  /** The entry, once the list has answered. */
  const shown = async () => within(await catalogues().findByRole("listitem"));
  const PATH = "/api/vouch/catalogues/vda-isa-2027.1";
  const ON_WORDS = "On: Vouch checks 4 Controls: 1.3.3, 1.3.4, 4.1.3, 5.2.4.";
  const ADMIN_DOES = "An Admin turns a Catalogue on or off.";
  const sent = () =>
    callsTo(PATH).map(([, init]) => [init?.method, JSON.parse(String(init?.body))]);
  /** A switch route that answers the Catalogue as the body set it. */
  const switched = (_id: string, body: unknown) =>
    json(200, catalogueSet((body as { on: boolean }).on));
  /**
   * The list and the switch over one stored Catalogue, as the server keeps it: each switch sets it (once `answer`
   * settles, when given) and answers it, and the list reads it back.
   */
  const storing = (answer?: Promise<void>): Routes => {
    let stored = CATALOGUE;
    return {
      catalogues: () => json(200, { catalogues: [stored] }),
      switchCatalogue: async (_id, body) => {
        await answer;
        stored = catalogueSet((body as { on: boolean }).on);
        return json(200, stored);
      },
    };
  };

  it("shows an Admin the Catalogue by name and date, off, with Turn on", async () => {
    renderSetup("admin");

    expect(catalogues().getByText("Loading the Team's Catalogues…")).toBeInTheDocument();
    expect(
      await (await shown()).findByText("VDA ISA 2027.1, published Sep 30, 2026"),
    ).toBeInTheDocument();
    expect(entry().getByText("Off.")).toBeInTheDocument();
    expect(entry().queryByText(/^Turned/)).toBeNull();
    expect(entry().getByRole("button", { name: "Turn on" })).toHaveClass("primary");
  });

  it("turns it on with { on: true }, then off with { on: false }, showing each answer, and reading the list again after each", async () => {
    renderSetup("admin", storing());

    await userEvent.click(await (await shown()).findByRole("button", { name: "Turn on" }));

    expect(await (await shown()).findByText(ON_WORDS)).toBeInTheDocument();
    expect(entry().getByText(`Turned on ${dayAndTimeWords(SET_AT)}`)).toHaveClass("muted");
    const turnOff = entry().getByRole("button", { name: "Turn off" });
    expect(turnOff).toHaveClass("secondary");

    await userEvent.click(turnOff);

    expect(await (await shown()).findByText("Off.")).toBeInTheDocument();
    expect(entry().getByText(`Turned off ${dayAndTimeWords(SET_AT)}`)).toBeInTheDocument();
    expect(entry().getByRole("button", { name: "Turn on" })).toBeInTheDocument();
    expect(sent()).toEqual([
      ["PUT", { on: true }],
      ["PUT", { on: false }],
    ]);
    await vi.waitFor(() => expect(callsTo("/api/vouch/catalogues")).toHaveLength(3));
  });

  it("shows the switch's answer, not an older read a dropped switch started that answers after it", async () => {
    const older = deferred<Response>();
    let reads = 0;
    renderSetup("admin", {
      catalogues: () => {
        reads++;
        if (reads === 2) return older.promise;
        return json(200, { catalogues: [reads === 1 ? CATALOGUE : catalogueSet(true)] });
      },
      switchCatalogue: switched,
    });
    const turnOn = await (await shown()).findByRole("button", { name: "Turn on" });

    // A switch sent from a Setup a Team switch replaced lands: this page reads the list again, and that read is slow.
    act(() => cataloguesChanged("org_a"));
    await vi.waitFor(() => expect(reads).toBe(2));
    await userEvent.click(turnOn);
    expect(await (await shown()).findByText(ON_WORDS)).toBeInTheDocument();
    await act(async () => older.resolve(json(200, { catalogues: [CATALOGUE] })));

    expect(entry().getByText(ON_WORDS)).toBeInTheDocument();
    expect(entry().queryByText("Off.")).toBeNull();
    expect(reads).toBe(3);
  });

  it("is busy (aria-disabled) and keeps focus from the press until the answer, and a second Enter or click sends no second PUT", async () => {
    const answer = deferred<void>();
    renderSetup("admin", storing(answer.promise));
    const button = await (await shown()).findByRole("button", { name: "Turn on" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{Enter}");
    await userEvent.click(button);

    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeEnabled();
    expect(button).toHaveFocus();
    expect(callsTo(PATH)).toHaveLength(1);
    await act(async () => answer.resolve());
    const turnOff = await (await shown()).findByRole("button", { name: "Turn off" });
    expect(turnOff).not.toHaveAttribute("aria-disabled");
    expect(turnOff).not.toHaveAttribute("aria-busy", "true");
    expect(turnOff).toHaveFocus();
  });

  it("asks the shell for /api/me again once after a switched answer", async () => {
    const { refreshMe } = renderSetup("admin", storing());

    await userEvent.click(await (await shown()).findByRole("button", { name: "Turn on" }));

    await (await shown()).findByText(ON_WORDS);
    expect(refreshMe).toHaveBeenCalledOnce();
  });

  it("on a 403, says only an Admin turns it on or off, asks /api/me again, and keeps the entry's state", async () => {
    const { refreshMe } = renderSetup("admin", {
      switchCatalogue: () => json(403, { error: "Only an Admin can do this" }),
    });

    await userEvent.click(await (await shown()).findByRole("button", { name: "Turn on" }));

    expect(await (await shown()).findByRole("alert")).toHaveTextContent(
      "Only an Admin turns a Catalogue on or off.",
    );
    expect(refreshMe).toHaveBeenCalledOnce();
    expect(entry().getByText("Off.")).toBeInTheDocument();
  });

  it("on a 403 that lowers the Role to Lead, moves focus from Turn on to the refusal line as the button goes (#740)", async () => {
    const { rerender, ...given } = renderSetup("admin", {
      switchCatalogue: () => json(403, { error: "Only an Admin can do this" }),
    });
    const button = await (await shown()).findByRole("button", { name: "Turn on" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    const refusal = await (await shown()).findByRole("alert");
    expect(button).toHaveFocus();
    // The shell's /api/me answers with the lowered Role.
    rerender(<SetupPage {...given} me={{ ...given.me, role: "lead" }} />);

    expect(entry().queryByRole("button")).toBeNull();
    expect(entry().getByText(ADMIN_DOES)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Catalogues" })).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(refusal).toHaveFocus();
  });

  it("leaves focus where the person moved it when a 403's lowered Role takes Turn on away (#740)", async () => {
    const { rerender, ...given } = renderSetup("admin", {
      switchCatalogue: () => json(403, { error: "Only an Admin can do this" }),
    });
    const button = await (await shown()).findByRole("button", { name: "Turn on" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    await (await shown()).findByRole("alert");
    const licence = entry().getByRole("link", { name: CATALOGUE.licence });
    act(() => licence.focus());
    rerender(<SetupPage {...given} me={{ ...given.me, role: "lead" }} />);

    expect(licence).toHaveFocus();
  });

  it.each([
    [
      "a 400, in the server's words",
      () => json(400, { error: "on: Expected boolean" }),
      "on: Expected boolean",
    ],
    ["a 400 with no words", () => json(400, {}), "Nothing was changed."],
    [
      "a 404, in the server's words",
      () => json(404, { error: "No such Catalogue" }),
      "No such Catalogue",
    ],
    [
      "a 404 with no words",
      () => new Response("Not Found", { status: 404 }),
      "Nothing was changed.",
    ],
    ["a 409", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED],
    [
      "a 429 with Retry-After: 120",
      () => json(429, { error: "too many" }, { "Retry-After": "120" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
    [
      "no answer",
      (): Response => {
        throw new TypeError("Failed to fetch");
      },
      NOT_ANSWERING,
    ],
    ["a 200 that isn't a Catalogue", () => json(200, { on: true }), NOT_ANSWERING],
  ])(
    "shows %s as an alert, keeps the entry, gives the button back, and clears it at the next click",
    async (_name, refusal, words) => {
      const next = deferred<Response>();
      let answers = 0;
      const { refreshMe } = renderSetup("admin", {
        switchCatalogue: () => (answers++ === 0 ? refusal() : next.promise),
      });

      await userEvent.click(await (await shown()).findByRole("button", { name: "Turn on" }));

      expect(await (await shown()).findByRole("alert")).toHaveTextContent(words);
      expect(entry().getByText("Off.")).toBeInTheDocument();
      const button = entry().getByRole("button", { name: "Turn on" });
      expect(button).toBeEnabled();
      expect(button).not.toHaveAttribute("aria-disabled");
      expect(button).not.toHaveAttribute("aria-busy", "true");
      expect(refreshMe).not.toHaveBeenCalled();

      await userEvent.click(button);

      expect(entry().queryByRole("alert")).toBeNull();
      await act(async () => next.resolve(json(200, catalogueSet(true))));
    },
  );

  // That no PUT goes while /api/me names another Team is vouch.test.ts's (switchCatalogueInTeam); here, what it says.
  it("asks /api/me before the PUT, and on its 429 says so as an alert and sends no PUT", async () => {
    const { me, refuse } = meUntilRefused("admin");
    renderSetup("admin", { me, switchCatalogue: switched });
    const button = await (await shown()).findByRole("button", { name: "Turn on" });
    // Every section has read (each asked /api/me first), so the next /api/me is the switch's own.
    await Promise.all(Object.values(ANSWERED_BY).map((answered) => answered()));
    const asked = callsTo("/api/me").length;
    refuse();

    await userEvent.click(button);

    expect(await (await shown()).findByRole("alert")).toHaveTextContent(
      "Too many sign-in attempts. Try again in 30 seconds.",
    );
    expect(callsTo("/api/me")).toHaveLength(asked + 1);
    expect(callsTo(PATH)).toEqual([]);
    expect(entry().getByRole("button", { name: "Turn on" })).not.toHaveAttribute("aria-disabled");
  });

  it("ends the session when the switch answers 401", async () => {
    const { onSessionEnded } = renderSetup("admin", {
      switchCatalogue: () => json(401, { error: "signed out" }),
    });

    await userEvent.click(await (await shown()).findByRole("button", { name: "Turn on" }));

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });

  it.each<Role>(["lead", "member"])(
    "shows a %s the entry and its state, that an Admin turns it on or off, and no button, and sends no PUT",
    async (role) => {
      renderSetup(role, { catalogues: cataloguesOf(catalogueSet(true)) });

      expect(await (await shown()).findByText(ON_WORDS)).toBeInTheDocument();
      expect(entry().getByText("VDA ISA 2027.1, published Sep 30, 2026")).toBeInTheDocument();
      expect(entry().getByText(`Turned on ${dayAndTimeWords(SET_AT)}`)).toBeInTheDocument();
      expect(entry().getByText(ADMIN_DOES)).toHaveClass("muted");
      expect(catalogues().queryByRole("button")).toBeNull();
      expect(callsTo(PATH)).toEqual([]);
    },
  );

  it("shows the credit line and the licence as a link to its page, in a new tab", async () => {
    renderSetup("member");

    const licence = await (await shown()).findByRole("link", { name: "CC BY-ND 4.0" });
    expect(licence).toHaveAttribute("href", "https://creativecommons.org/licenses/by-nd/4.0/");
    expect(licence).toHaveAttribute("target", "_blank");
    expect(licence).toHaveAttribute("rel", "noreferrer");
    expect(entry().getByText(CATALOGUE.credit, { exact: false })).toHaveClass("muted");
  });

  it("never shows who set the Catalogue", async () => {
    renderSetup("admin", { catalogues: cataloguesOf(catalogueSet(true)) });

    await (await shown()).findByText(ON_WORDS);
    expect(document.body.innerHTML).not.toContain(SET_BY);
  });

  /** The other three sections show whatever the Catalogues answer. */
  const othersShow = async () => {
    expect(await repos().findByText("No repos linked yet.")).toBeInTheDocument();
    expect(
      await github().findByRole("link", { name: "Install the GitHub app" }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Grant write access" })).getByText(
        "No write access granted.",
      ),
    ).toBeInTheDocument();
  };

  it("shows its waiting line while the other sections answer", async () => {
    renderSetup("admin", { catalogues: () => deferred<Response>().promise });

    await othersShow();
    expect(catalogues().getByText("Loading the Team's Catalogues…")).toHaveClass("muted");
  });

  it.each([
    ["Team not opened", () => json(409, { error: "not opened" }), TEAM_NOT_OPENED],
    [
      "no Team",
      () => json(403, { error: "no team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "too many attempts",
      () => json(429, { error: "too many" }, { "Retry-After": "120" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
  ])(
    "shows the list's refusal, with the other sections there: %s",
    async (_name, answer, words) => {
      renderSetup("admin", { catalogues: answer });

      expect(await catalogues().findByText(words)).toBeInTheDocument();
      await othersShow();
    },
  );

  it("shows the list's not-answering line with Retry, the other sections there, and the Catalogue after Retry", async () => {
    let answer = (): Response => {
      throw new TypeError("Failed to fetch");
    };
    renderSetup("admin", { catalogues: () => answer() });

    expect(await catalogues().findByText("Warden's server isn't answering")).toBeInTheDocument();
    await othersShow();
    answer = cataloguesOf(CATALOGUE);
    await userEvent.click(catalogues().getByRole("button", { name: "Retry" }));

    expect(await (await shown()).findByText("Off.")).toBeInTheDocument();
  });

  it("says there are no Catalogues on this Warden for an empty list", async () => {
    renderSetup("admin", { catalogues: cataloguesOf() });

    expect(await catalogues().findByText("No Catalogues on this Warden.")).toHaveClass("muted");
    await othersShow();
  });

  describe("opened at #setup-catalogues, the Overview's Setup pointer (#383)", () => {
    // jsdom lays nothing out, so it has no scrollIntoView: each test gives Element one, and records what it was called on.
    const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
    beforeEach(() => {
      scrolled.mockReset();
      Element.prototype.scrollIntoView = scrolled;
    });
    afterEach(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });

    it("brings the Catalogues heading into view once the list answers, and only it", async () => {
      window.history.replaceState(null, "", "/setup#setup-catalogues");
      const list = deferred<Response>();
      renderSetup("admin", { catalogues: () => list.promise });

      await vi.waitFor(() => expect(callsTo("/api/vouch/catalogues")).toHaveLength(1));
      expect(scrolled).not.toHaveBeenCalled();
      list.resolve(cataloguesOf(CATALOGUE)());

      await shown();
      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled.mock.contexts[0]).toBe(
        screen.getByRole("heading", { level: 2, name: "Catalogues" }),
      );
    });

    it.each([
      ["the GitHub app", "githubApp", "/api/github/app"],
      ["the linked installations", "installations", "/api/github/installations"],
      ["the write app", "writeApp", "/api/github/write-app"],
      ["the write grants", "writeGrant", "/api/github/write-grant"],
      ["the Repos", "repos", "/api/repos"],
      ["the agent hook", "hook", "/api/hook"],
      ["the Laptop profiles", "laptopProfiles", "/api/team/laptop-profiles"],
    ] as const)(
      "waits for %s, answering after the list, so the heading isn't pushed away",
      async (_section, route, path) => {
        window.history.replaceState(null, "", "/setup#setup-catalogues");
        const late = deferred<Response>();
        renderSetup("admin", { [route]: () => late.promise });

        await shown();
        for (const [other, answered] of Object.entries(ANSWERED_BY)) {
          if (other !== route) await answered();
        }
        expect(callsTo(path)).toHaveLength(1);
        expect(scrolled).not.toHaveBeenCalled();
        late.resolve(SETUP_ROUTES[route]());

        await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
        expect(scrolled.mock.contexts[0]).toBe(
          screen.getByRole("heading", { level: 2, name: "Catalogues" }),
        );
      },
    );
  });
});

describe("SetupPage: the Judge's model, hidden (spec #1072, Q16)", () => {
  it("shows an Admin no Judge's model section, and never asks for the Judge's model", async () => {
    renderSetup("admin");

    for (const answered of Object.values(ANSWERED_BY)) await answered();
    expect(screen.queryByRole("region", { name: "Judge's model" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Judge's model" })).toBeNull();
    expect(document.getElementById("setup-judge-model")).toBeNull();
    expect(callsTo("/api/judge/model")).toHaveLength(0);
  });
});

describe("SetupPage: landing on a section's anchor (#423, #464)", () => {
  // jsdom lays nothing out, so it has no scrollIntoView: each test gives Element one, and records what it was called on.
  const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
  beforeEach(() => {
    scrolled.mockReset();
    Element.prototype.scrollIntoView = scrolled;
  });
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it.each([
    ["#setup-repos", "Repos"],
    // Every section's anchor lands, not only the Repos and the Catalogues (#423).
    ["#setup-github", "GitHub"],
    ["#setup-write", "Grant write access"],
    ["#setup-hook", "Agent hook"],
    ["#setup-laptop-profiles", "Laptop profiles"],
  ] as const)(
    "opened at %s, brings the %s heading into view only once Laptop profiles, the last section, has answered too",
    async (anchor, heading) => {
      window.history.replaceState(null, "", `/setup${anchor}`);
      const late = deferred<Response>();
      renderSetup("admin", { laptopProfiles: () => late.promise });

      await within(screen.getByRole("region", { name: "Catalogues" })).findByRole("listitem");
      for (const [other, answered] of Object.entries(ANSWERED_BY)) {
        if (other !== "laptopProfiles") await answered();
      }
      expect(callsTo("/api/team/laptop-profiles")).toHaveLength(1);
      expect(scrolled).not.toHaveBeenCalled();
      late.resolve(SETUP_ROUTES.laptopProfiles());

      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled.mock.contexts[0]).toBe(
        screen.getByRole("heading", { level: 2, name: heading }),
      );
      // A keyboard or screen-reader user starts where the page landed (#1330).
      expect(screen.getByRole("heading", { level: 2, name: heading })).toHaveFocus();
    },
  );

  /** Waits for every section that asks to answer, so Setup has landed if it's going to. */
  async function allAnswered() {
    await within(screen.getByRole("region", { name: "Catalogues" })).findByRole("listitem");
    for (const answered of Object.values(ANSWERED_BY)) await answered();
  }

  /** Changes only the address's anchor, as editing it in the address bar does, and waits for its `hashchange`. */
  async function changeAnchor(hash: string) {
    await act(async () => {
      const changed = new Promise((resolve) =>
        window.addEventListener("hashchange", resolve, { once: true }),
      );
      location.hash = hash;
      await changed;
    });
  }

  it("gives every section's heading an id and tabIndex -1, so a landing on any of them can focus it (#1330)", async () => {
    window.history.replaceState(null, "", "/setup");
    renderSetup("admin");
    await allAnswered();

    const headings = [...document.querySelectorAll<HTMLElement>(".setup-section > h2")];
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "GitHub",
      "Grant write access",
      "Repos",
      "Catalogues",
      "Agent hook",
      "Laptop profiles",
      "Delete Team",
    ]);
    for (const heading of headings) {
      expect(heading.id).not.toBe("");
      expect(heading).toHaveAttribute("tabindex", "-1");
    }
  });

  it("moves focus to another section's heading when only the address's anchor changes to it (#1330)", async () => {
    window.history.replaceState(null, "", "/setup#setup-write");
    renderSetup("admin");
    await allAnswered();
    await vi.waitFor(() =>
      expect(screen.getByRole("heading", { level: 2, name: "Grant write access" })).toHaveFocus(),
    );

    await changeAnchor("#setup-repos");
    expect(screen.getByRole("heading", { level: 2, name: "Repos" })).toHaveFocus();
    expect(scrolled).toHaveBeenCalledTimes(2);
    expect(scrolled.mock.contexts[1]).toBe(
      screen.getByRole("heading", { level: 2, name: "Repos" }),
    );
  });

  it("leaves focus on the heading it landed on when the anchor changes to one Setup doesn't have, or to none (#1330)", async () => {
    window.history.replaceState(null, "", "/setup#setup-write");
    renderSetup("admin");
    await allAnswered();
    const write = screen.getByRole("heading", { level: 2, name: "Grant write access" });
    await vi.waitFor(() => expect(write).toHaveFocus());

    await changeAnchor("#nope");
    expect(write).toHaveFocus();
    await changeAnchor("");
    expect(write).toHaveFocus();
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an anchor Setup doesn't have", "/setup#nope"],
    ["no anchor", "/setup"],
  ])(
    "opened at %s, leaves focus where it was once every section has answered (#1330)",
    async (_case, address) => {
      window.history.replaceState(null, "", address);
      const late = deferred<Response>();
      renderSetup("admin", { laptopProfiles: () => late.promise });
      const install = await github().findByRole("link", { name: "Install the GitHub app" });
      install.focus();
      expect(install).toHaveFocus();

      late.resolve(SETUP_ROUTES.laptopProfiles());
      await allAnswered();
      expect(install).toHaveFocus();
      expect(scrolled).not.toHaveBeenCalled();
    },
  );
});

describe("SetupPage: Agent hook (story 7)", () => {
  const hook = () => within(screen.getByRole("region", { name: "Agent hook" }));
  const TOKEN = "org_a.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const ONCE = "Shown this once. Copy it now: Warden keeps only its hash.";
  const COPIED = "Copied.";
  const CANT_COPY = "Couldn't copy. Select the text and copy it.";
  const ADMIN_DOES = "An Admin turns on the agent hook.";
  /** `POST /api/hook/token`'s 201: the token, in the block too. */
  const issued = (previousUntil: string | null = null, token = TOKEN) =>
    json(201, {
      token,
      issued_at: ISSUED_AT,
      previous_valid_until: previousUntil,
      managed_settings: hookBlock("details", token),
    });
  /** `PUT /api/hook/privacy-tier`'s answer for the body's tier, the block with the placeholder as every read has. */
  const tierSet = (issuedAt: string | null) => (body: unknown) =>
    json(
      200,
      hookSettings({ issuedAt, tier: (body as { privacy_tier: PrivacyTier }).privacy_tier }),
    );
  const block = () =>
    JSON.parse(hook().getByLabelText("Managed-settings block").textContent) as ReturnType<
      typeof hookBlock
    >;
  /** The Authorization header each hook in the shown block sends: never a request's. */
  const blockAuthorizations = () =>
    Object.values(block().hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.map((one) => one.headers.Authorization)),
    );
  const picker = () => hook().getByRole("combobox", { name: "Privacy tier" });
  const tokenPosts = () => callsTo("/api/hook/token");

  let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  beforeEach(() => {
    writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });
  afterEach(() => {
    delete (navigator as Partial<Navigator> & { clipboard?: unknown }).clipboard;
  });

  /** `GET /api/hook`'s 200 with a token issued at ISSUED_AT: the block shows. */
  const withToken = () => json(200, hookSettings({ issuedAt: ISSUED_AT }));
  /** Whether the managed-settings block's heading, the block and Copy block show: all three or none (#1538). */
  const blockParts = () =>
    [
      hook().queryByRole("heading", { name: "Managed-settings block" }),
      hook().queryByLabelText("Managed-settings block"),
      hook().queryByRole("button", { name: "Copy block" }),
    ].map((part) => part !== null);

  it("shows an Admin the waiting line, then no token yet, Issue and the tier picker at Details, and no block (#1538)", async () => {
    const answer = deferred<Response>();
    renderSetup("admin", { hook: () => answer.promise });

    expect(hook().getByText("Asking Warden's server about the agent hook…")).toBeInTheDocument();
    answer.resolve(noHookToken());

    expect(await hook().findByText("No hook token yet.")).toBeInTheDocument();
    expect(hook().getByRole("button", { name: "Issue a hook token" })).toHaveClass("primary");
    expect(picker()).toHaveValue("details");
    // The options are the tiers' names, short enough for a phone's closed picker (#422); what each sends is listed
    // under it, and describes the picker.
    expect(
      within(picker())
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Metadata", "Details", "Content"]);
    const tierWords = [
      "Metadata: tool names and outcomes",
      "Details: adds commands, file paths and URLs",
      "Content: adds tool output and prompts",
    ];
    expect(
      within(hook().getByRole("list", { name: "What each Privacy tier sends" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(tierWords);
    expect(picker()).toHaveAccessibleDescription(tierWords.join(" "));
    expect(
      hook().getByText("Moving to or from Content changes the block: paste it again."),
    ).toBeInTheDocument();
    // With no token, a block could only hold the placeholder, which can't work: it shows once a token is issued.
    expect(blockParts()).toEqual([false, false, false]);
  });

  it("with a token, says when it was issued, until when the one before works, and offers Rotate and the block", async () => {
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT, previousUntil: PREVIOUS_UNTIL })),
    });

    expect(
      await hook().findByText(`Hook token issued ${dayAndTimeWords(ISSUED_AT)}`),
    ).toBeInTheDocument();
    expect(
      hook().getByText(`The token before it works until ${dayAndTimeWords(PREVIOUS_UNTIL)}.`),
    ).toBeInTheDocument();
    expect(hook().getByRole("button", { name: "Rotate the hook token" })).toBeInTheDocument();
    expect(hook().queryByText("No hook token yet.")).toBeNull();
    // This page doesn't hold the token, so the block holds the placeholder, which says to rotate.
    expect(blockParts()).toEqual([true, true, true]);
    expect(hook().getByLabelText("Managed-settings block").textContent).toBe(
      JSON.stringify(hookBlock("details"), null, 2),
    );
  });

  it("shows the block's heading, the block holding the token, and Copy block once Issue answers (#1538)", async () => {
    renderSetup("admin", { issueHookToken: () => issued() });
    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));

    await hook().findByText(TOKEN);
    expect(blockParts()).toEqual([true, true, true]);
    expect(hook().getByLabelText("Managed-settings block").textContent).toBe(
      JSON.stringify(hookBlock("details", TOKEN), null, 2),
    );
  });

  it("issues once per click, busy until the answer, then shows the token once in mono with the block holding it", async () => {
    const answer = deferred<Response>();
    renderSetup("admin", { issueHookToken: () => answer.promise });
    const issue = await hook().findByRole("button", { name: "Issue a hook token" });

    await userEvent.dblClick(issue);

    await vi.waitFor(() => expect(tokenPosts()).toHaveLength(1));
    // #585: busy is aria-disabled, not disabled, so focus stays on it (a real browser drops it from a disabled button
    // to <body>; jsdom doesn't), and a further press sends nothing.
    expect(issue).toHaveAttribute("aria-disabled", "true");
    expect(issue).toBeEnabled();
    expect(issue).toHaveAttribute("aria-busy", "true");
    expect(issue).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(tokenPosts()).toHaveLength(1);
    await act(async () => answer.resolve(issued()));

    const shownToken = await hook().findByText(TOKEN);
    expect(shownToken.tagName).toBe("CODE");
    expect(hook().getByText(ONCE)).toBeInTheDocument();
    expect(hook().getByRole("button", { name: "Copy token" })).toHaveFocus();
    expect(hook().getByText(`Hook token issued ${dayAndTimeWords(ISSUED_AT)}`)).toBeInTheDocument();
    expect(hook().getByRole("button", { name: "Rotate the hook token" })).toBeEnabled();
    expect(blockAuthorizations().every((header) => header === `Bearer ${TOKEN}`)).toBe(true);
    expect(tokenPosts()).toHaveLength(1);
  });

  it("asks before a second rotation while the token before still works: Cancel sends nothing, Rotate again one POST", async () => {
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT, previousUntil: PREVIOUS_UNTIL })),
      issueHookToken: () => issued(PREVIOUS_UNTIL),
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });

    await userEvent.click(rotate);
    const confirm = hook().getByRole("group", {
      name: `The token before the current one still works until ${dayAndTimeWords(PREVIOUS_UNTIL)}. Rotating again stops it at once: laptops that haven't got the current token stop sending.`,
    });
    expect(within(confirm).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    expect(hook().queryByRole("group")).toBeNull();
    expect(rotate).toHaveFocus();
    expect(tokenPosts()).toHaveLength(0);

    await userEvent.click(rotate);
    await userEvent.keyboard("{Escape}");
    expect(hook().queryByRole("group")).toBeNull();
    expect(tokenPosts()).toHaveLength(0);

    await userEvent.click(rotate);
    const again = within(hook().getByRole("group")).getByRole("button", { name: "Rotate again" });
    expect(again).toHaveClass("primary");
    await userEvent.dblClick(again);

    expect(await hook().findByText(TOKEN)).toBeInTheDocument();
    expect(tokenPosts()).toHaveLength(1);
    expect(hook().queryByRole("group")).toBeNull();
  });

  // #585: Rotate again goes with the confirm as its POST starts, so focus moves to Rotate, busy (aria-disabled), rather
  // than fall to <body>.
  it("on Rotate again, puts focus on Rotate, busy, while its POST runs, and a second press sends nothing", async () => {
    const answer = deferred<Response>();
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT, previousUntil: PREVIOUS_UNTIL })),
      issueHookToken: () => answer.promise,
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });
    await userEvent.click(rotate);
    act(() => hook().getByRole("button", { name: "Rotate again" }).focus());

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(rotate).toHaveFocus());
    expect(rotate).toHaveAttribute("aria-busy", "true");
    expect(rotate).toHaveAttribute("aria-disabled", "true");
    expect(rotate).toBeEnabled();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(rotate);
    expect(tokenPosts()).toHaveLength(1);
    expect(hook().queryByRole("group")).toBeNull();

    await act(async () => answer.resolve(issued(PREVIOUS_UNTIL)));
    expect(await hook().findByRole("button", { name: "Copy token" })).toHaveFocus();
    expect(tokenPosts()).toHaveLength(1);
  });

  it("rotates with no confirm while no token before the current one works", async () => {
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT })),
      issueHookToken: () => issued(PREVIOUS_UNTIL),
    });

    await userEvent.click(await hook().findByRole("button", { name: "Rotate the hook token" }));

    expect(await hook().findByText(TOKEN)).toBeInTheDocument();
    expect(hook().queryByRole("group")).toBeNull();
    expect(tokenPosts()).toHaveLength(1);
    expect(
      hook().getByText(`The token before it works until ${dayAndTimeWords(PREVIOUS_UNTIL)}.`),
    ).toBeInTheDocument();
  });

  it("copies the token and the block through the clipboard, saying Copied.", async () => {
    renderSetup("admin", { issueHookToken: () => issued() });
    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));

    await userEvent.click(await hook().findByRole("button", { name: "Copy token" }));
    expect(writeText).toHaveBeenLastCalledWith(TOKEN);
    expect(await hook().findByText(COPIED)).toBeInTheDocument();

    await userEvent.click(hook().getByRole("button", { name: "Copy block" }));
    expect(writeText).toHaveBeenLastCalledWith(
      JSON.stringify(hookBlock("details", TOKEN), null, 2),
    );
    expect(await hook().findAllByText(COPIED)).toHaveLength(1);
  });

  it("says it couldn't copy when the clipboard refuses, or there is none", async () => {
    writeText.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    renderSetup("admin", { hook: withToken });

    await userEvent.click(await hook().findByRole("button", { name: "Copy block" }));
    expect(await hook().findByText(CANT_COPY)).toBeInTheDocument();

    delete (navigator as Partial<Navigator> & { clipboard?: unknown }).clipboard;
    await userEvent.click(hook().getByRole("button", { name: "Copy block" }));
    expect(await hook().findByText(CANT_COPY)).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledOnce();
  });

  it("sends Content's tier, busy (aria-disabled) and focused until the answer, a second pick sending nothing, and the block then has UserPromptSubmit", async () => {
    const answer = deferred<void>();
    renderSetup("admin", {
      hook: withToken,
      setPrivacyTier: async (body) => {
        await answer.promise;
        return tierSet(ISSUED_AT)(body);
      },
    });
    await hook().findByText(`Hook token issued ${dayAndTimeWords(ISSUED_AT)}`);

    await userEvent.selectOptions(picker(), "content");

    await vi.waitFor(() => expect(callsTo("/api/hook/privacy-tier")).toHaveLength(1));
    // #585: busy is aria-disabled, not disabled, so focus stays on the picker; a pick while it runs is dropped.
    expect(picker()).toHaveAttribute("aria-disabled", "true");
    expect(picker()).toBeEnabled();
    expect(picker()).toHaveAttribute("aria-busy", "true");
    expect(picker()).toHaveFocus();
    await userEvent.selectOptions(picker(), "metadata");
    expect(callsTo("/api/hook/privacy-tier")).toHaveLength(1);
    expect(picker()).toHaveValue("content");
    expect(JSON.parse(String(callsTo("/api/hook/privacy-tier")[0]?.[1]?.body))).toEqual({
      privacy_tier: "content",
    });
    await act(async () => answer.resolve());

    await vi.waitFor(() => expect(picker()).toBeEnabled());
    expect(picker()).toHaveValue("content");
    expect(block().hooks).toHaveProperty("UserPromptSubmit");
  });

  it("keeps the token it just issued in the block's Authorization header after a tier change", async () => {
    renderSetup("admin", { issueHookToken: () => issued(), setPrivacyTier: tierSet(ISSUED_AT) });
    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));
    await hook().findByText(TOKEN);

    await userEvent.selectOptions(picker(), "content");

    await vi.waitFor(() => expect(block().hooks).toHaveProperty("UserPromptSubmit"));
    expect(blockAuthorizations()).toHaveLength(4);
    expect(blockAuthorizations().every((header) => header === `Bearer ${TOKEN}`)).toBe(true);
  });

  it.each([
    ["a 400", () => json(400, { error: "privacy_tier must be one of metadata, details, content" })],
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("on %s for the tier, puts the picker back and says so", async (_case, answer) => {
    renderSetup("admin", { hook: withToken, setPrivacyTier: answer });
    await hook().findByText(`Hook token issued ${dayAndTimeWords(ISSUED_AT)}`);

    await userEvent.selectOptions(picker(), "content");

    expect(await hook().findByRole("alert")).toBeInTheDocument();
    expect(picker()).toHaveValue("details");
    expect(picker()).toBeEnabled();
    expect(block()).toEqual(hookBlock("details"));
  });

  // #1232: the hook has no typed field, so a 400's parts, field-shaped or not, are only its line, never its words.
  it.each([
    ["naming a field", 'privacy_tier: isn\'t "metadata", "details" or "content"'],
    ["with no <path>: shape", "Something went wrong"],
  ])(
    "on a 400 for the tier %s, says Warden refused it, never in the server's words",
    async (_case, words) => {
      renderSetup("admin", { setPrivacyTier: () => json(400, { error: words }) });
      await hook().findByText("No hook token yet.");

      await userEvent.selectOptions(picker(), "content");

      expect((await hook().findByRole("alert")).textContent).toBe(
        "Warden refused this Privacy tier. Reload the page and try again.",
      );
      expect(hook().queryByText(words)).toBeNull();
      expect(screen.queryByText(/privacy_tier/)).toBeNull();
      expect(picker()).toHaveValue("details");
    },
  );

  it.each([
    ["issuing", { issueHookToken: () => json(429, {}, { "Retry-After": "30" }) }],
    ["the tier", { setPrivacyTier: () => json(429, {}, { "Retry-After": "30" }) }],
  ] as const)("on a 429 for %s, says when to try again", async (what, routes) => {
    renderSetup("admin", routes);
    await hook().findByText("No hook token yet.");

    if (what === "issuing") {
      await userEvent.click(hook().getByRole("button", { name: "Issue a hook token" }));
    } else {
      await userEvent.selectOptions(picker(), "metadata");
    }

    expect((await hook().findByRole("alert")).textContent).toBe(tryAgainIn(30));
  });

  it("on a 400 for issuing, says Warden refused it under Rotate, never in the server's words", async () => {
    renderSetup("admin", {
      issueHookToken: () => json(400, { error: "body: isn't a JSON object" }),
    });

    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));

    expect((await hook().findByRole("alert")).textContent).toBe(
      "Warden refused to issue a hook token. Reload the page and try again.",
    );
    expect(screen.queryByText(/isn't a JSON object/)).toBeNull();
    expect(hook().queryByText(ONCE)).toBeNull();
  });

  it("on a refused POST, shows no token and an alert, leaves the settings, and issues again on the next click", async () => {
    let posts = 0;
    renderSetup("admin", {
      issueHookToken: () => (++posts === 1 ? json(500, { error: "Internal error" }) : issued()),
    });
    const issue = await hook().findByRole("button", { name: "Issue a hook token" });

    await userEvent.click(issue);

    expect(await hook().findByRole("alert")).toBeInTheDocument();
    expect(hook().queryByText(ONCE)).toBeNull();
    expect(hook().getByText("No hook token yet.")).toBeInTheDocument();
    expect(blockParts()).toEqual([false, false, false]);
    expect(issue).toBeEnabled();

    await userEvent.click(issue);
    expect(await hook().findByText(TOKEN)).toBeInTheDocument();
    expect(hook().queryByRole("alert")).toBeNull();
    expect(tokenPosts()).toHaveLength(2);
  });

  it("on a 403 for the settings, says an Admin turns it on and asks /api/me again once", async () => {
    const { refreshMe } = renderSetup("admin", {
      hook: () => json(403, { error: "Only an Admin can do this" }),
    });

    expect(await hook().findByText(ADMIN_DOES)).toHaveClass("muted");
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledOnce());
    expect(hook().queryByRole("button")).toBeNull();
  });

  it.each([
    ["issuing", { issueHookToken: () => json(403, { error: "Only an Admin can do this" }) }],
    ["the tier", { setPrivacyTier: () => json(403, { error: "Only an Admin can do this" }) }],
  ] as const)("on a 403 for %s, says so and asks /api/me again", async (what, routes) => {
    const { refreshMe } = renderSetup("admin", routes);
    await hook().findByText("No hook token yet.");

    if (what === "issuing") {
      await userEvent.click(hook().getByRole("button", { name: "Issue a hook token" }));
    } else {
      await userEvent.selectOptions(picker(), "metadata");
    }

    expect(await hook().findByRole("alert")).toHaveTextContent("Only an Admin");
    expect(refreshMe).toHaveBeenCalledOnce();
  });

  it("on no answer for the settings, offers Retry, and on a 409 says the Team isn't opened", async () => {
    let reads = 0;
    renderSetup("admin", {
      hook: () =>
        ++reads === 1 ? Promise.reject(new TypeError("Failed to fetch")) : json(409, {}),
    });

    await userEvent.click(await hook().findByRole("button", { name: "Retry" }));

    expect(await hook().findByText(TEAM_NOT_OPENED)).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it.each(["lead", "member"] as const)(
    "tells a %s an Admin turns it on, and asks nothing about the hook",
    async (role) => {
      renderSetup(role);

      expect(hook().getByText(ADMIN_DOES)).toHaveClass("muted");
      await repos().findByText("No repos linked yet.");
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/api/hook")),
      ).toEqual([]);
    },
  );

  it("holds the token only on the page: never in storage or the address", async () => {
    renderSetup("admin", { issueHookToken: () => issued() });
    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));
    await hook().findByText(TOKEN);

    const stored = (storage: Storage) =>
      Array.from({ length: storage.length }, (_, i) => {
        const key = storage.key(i) ?? "";
        return `${key}=${storage.getItem(key) ?? ""}`;
      }).join("\n");
    expect(stored(localStorage)).not.toContain(TOKEN);
    expect(stored(sessionStorage)).not.toContain(TOKEN);
    expect(location.href).not.toContain(TOKEN);
  });

  it("asks /api/me again on each later 403, after a section's 403 has already asked once", async () => {
    const { refreshMe } = renderSetup("admin", {
      githubApp: () => json(403, { error: "Only an Admin can do this" }),
      issueHookToken: () => json(403, { error: "Only an Admin can do this" }),
    });
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledOnce());
    const issue = await hook().findByRole("button", { name: "Issue a hook token" });

    await userEvent.click(issue);
    await hook().findByRole("alert");
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledTimes(2));
    await userEvent.click(issue);
    await vi.waitFor(() => expect(refreshMe).toHaveBeenCalledTimes(3));
  });

  it("keeps the tier picker still while the confirm is open, so Rotate is never left disabled with no Cancel", async () => {
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT, previousUntil: PREVIOUS_UNTIL })),
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });

    await userEvent.click(rotate);
    expect(picker()).toBeDisabled();
    await userEvent.click(hook().getByRole("button", { name: "Cancel" }));

    expect(picker()).toBeEnabled();
    expect(rotate).toBeEnabled();
  });

  it("reads the settings again after a failed rotation, so a second rotation still asks first", async () => {
    let reads = 0;
    renderSetup("admin", {
      // Another Admin rotated while this page was open: the second read has a token before the current one.
      hook: () =>
        json(
          200,
          hookSettings({
            issuedAt: ISSUED_AT,
            previousUntil: ++reads === 1 ? null : PREVIOUS_UNTIL,
          }),
        ),
      issueHookToken: () => json(500, { error: "Internal error" }),
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });

    await userEvent.click(rotate);
    await hook().findByRole("alert");
    await vi.waitFor(() => expect(callsTo("/api/hook")).toHaveLength(2));
    await hook().findByText(`The token before it works until ${dayAndTimeWords(PREVIOUS_UNTIL)}.`);
    await userEvent.click(rotate);

    expect(hook().getByRole("group")).toBeInTheDocument();
    expect(tokenPosts()).toHaveLength(1);
  });

  it("puts the held token in the block only while the settings describe that token", async () => {
    const NEWER = "2026-11-26T11:00:00.000Z";
    renderSetup("admin", { issueHookToken: () => issued(), setPrivacyTier: tierSet(NEWER) });
    await userEvent.click(await hook().findByRole("button", { name: "Issue a hook token" }));
    await hook().findByText(TOKEN);

    // The PUT's answer describes a token another Admin issued since.
    await userEvent.selectOptions(picker(), "content");

    await vi.waitFor(() => expect(block().hooks).toHaveProperty("UserPromptSubmit"));
    expect(
      blockAuthorizations().every((header) => header === `Bearer ${HOOK_TOKEN_PLACEHOLDER}`),
    ).toBe(true);
  });

  it("keeps Rotate and the tier picker from running at once", async () => {
    const post = deferred<Response>();
    const put = deferred<Response>();
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT })),
      issueHookToken: () => post.promise,
      setPrivacyTier: () => put.promise,
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });

    await userEvent.click(rotate);
    await vi.waitFor(() => expect(tokenPosts()).toHaveLength(1));
    expect(picker()).toBeDisabled();
    await act(async () => post.resolve(issued()));
    await hook().findByText(TOKEN);

    await userEvent.selectOptions(picker(), "content");
    await vi.waitFor(() => expect(callsTo("/api/hook/privacy-tier")).toHaveLength(1));
    expect(rotate).toBeDisabled();
    await act(async () => put.resolve(tierSet(ISSUED_AT)({ privacy_tier: "content" })));
    await vi.waitFor(() => expect(rotate).toBeEnabled());
  });

  it("drops Copied. once a tier change changes the block", async () => {
    renderSetup("admin", { hook: withToken, setPrivacyTier: tierSet(ISSUED_AT) });
    await userEvent.click(await hook().findByRole("button", { name: "Copy block" }));
    expect(await hook().findByText(COPIED)).toBeInTheDocument();

    await userEvent.selectOptions(picker(), "content");

    await vi.waitFor(() => expect(block().hooks).toHaveProperty("UserPromptSubmit"));
    expect(hook().queryByText(COPIED)).toBeNull();
  });

  it("on a refused Rotate again, puts focus on Rotate", async () => {
    renderSetup("admin", {
      hook: () => json(200, hookSettings({ issuedAt: ISSUED_AT, previousUntil: PREVIOUS_UNTIL })),
      issueHookToken: () => json(500, { error: "Internal error" }),
    });
    const rotate = await hook().findByRole("button", { name: "Rotate the hook token" });
    await userEvent.click(rotate);

    await userEvent.click(hook().getByRole("button", { name: "Rotate again" }));

    await hook().findByRole("alert");
    await vi.waitFor(() => expect(rotate).toHaveFocus());
  });
});

function renderGitHubSetup(search: string, role: Role = "admin", routes: Routes = {}) {
  window.history.replaceState(null, "", `/setup/github${search}`);
  // The app's settings are read in the Team the page was opened in (#820): the session is in Acme, as `props` says.
  serve({ me: meIn("org_a", role), githubApp: app, ...routes });
  render(<GitHubSetupPage {...props(role)} />);
}

describe("GitHubSetupPage", () => {
  // What GitHub's sign-in URL holds is `signInUrl`'s, tested in github-setup.test.ts.
  it("tells an Admin the install is done and signing in is the last step to link it to the Team, and leaves for GitHub's sign-in with an attempt for it (#967)", async () => {
    renderGitHubSetup("?installation_id=42&setup_action=install");

    expect(
      await screen.findByText(
        "GitHub installed the app. Last step: sign in with GitHub so Warden can check you manage installation 42, and link it to Acme.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Link installation 42 to Acme")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));

    await vi.waitFor(() => expect(goTo).toHaveBeenCalledOnce());
    expect(vi.mocked(goTo).mock.calls[0]![0]).toMatch(
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/,
    );
    const kept = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY)!) as Record<string, unknown>;
    expect(kept.installationId).toBe(42);
  });

  it("keeps Sign in with GitHub busy (aria-disabled) and focused while the sign-in starts, and a second Enter or click starts nothing", async () => {
    const digest = deferred<ArrayBuffer>();
    const digests = vi.spyOn(crypto.subtle, "digest").mockReturnValue(digest.promise);
    renderGitHubSetup("?installation_id=42&setup_action=install");
    const button = await screen.findByRole("button", { name: "Sign in with GitHub" });

    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toBeEnabled();
    expect(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(button);
    expect(digests).toHaveBeenCalledOnce();

    digest.resolve(new ArrayBuffer(32));
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledOnce());
    // Still busy as the page leaves for GitHub: a press now starts nothing either.
    await userEvent.click(button);
    expect(digests).toHaveBeenCalledOnce();
    expect(goTo).toHaveBeenCalledOnce();
  });

  it("gives Sign in with GitHub back when Back from GitHub restores the page from the back/forward cache (#741)", async () => {
    renderGitHubSetup("?installation_id=42&setup_action=install");
    const button = await screen.findByRole("button", { name: "Sign in with GitHub" });
    await userEvent.click(button);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledOnce());

    // A pageshow that isn't from the cache (the first load) leaves the button busy.
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    });
    expect(button).toHaveAttribute("aria-disabled", "true");

    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveAttribute("aria-busy", "false");

    await userEvent.click(button);
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledTimes(2));
  });

  it("when this browser can't keep the attempt, says so in an alert and gives the button back", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The storage is blocked", "SecurityError");
    });
    renderGitHubSetup("?installation_id=42&setup_action=install");

    const button = await screen.findByRole("button", { name: "Sign in with GitHub" });
    await userEvent.click(button);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This browser couldn't start the GitHub sign-in. Allow this site to store data for this tab, and open Warden over https.",
    );
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-busy", "true");
    expect(goTo).not.toHaveBeenCalled();
  });

  it.each([
    ["no installation_id", "?setup_action=install"],
    ["installation_id=abc", "?installation_id=abc&setup_action=install"],
  ])(
    "with %s, tells an Admin GitHub didn't say which installation, with the install link and no sign-in button",
    async (_name, search) => {
      renderGitHubSetup(search);

      expect(
        screen.getByText("GitHub didn't say which installation. Install the app again."),
      ).toBeInTheDocument();
      expect(await screen.findByRole("link", { name: "Install the GitHub app" })).toHaveAttribute(
        "href",
        INSTALL_URL,
      );
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
    },
  );

  it.each<Role>(["lead", "member"])(
    "tells a %s only an Admin links GitHub, with no button and no call",
    (role) => {
      renderGitHubSetup("?installation_id=42&setup_action=install", role);

      expect(screen.getByText("Only an Admin links GitHub to the Team.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
      expect(callsTo("/api/github/app")).toEqual([]);
    },
  );
});

function renderWriteSetup(search: string, role: Role = "admin", routes: Routes = {}) {
  window.history.replaceState(null, "", `/setup/github/write${search}`);
  serve({ me: meIn("org_a", role), writeApp, ...routes });
  const given = props(role);
  render(<WriteAppSetupPage {...given} />);
  return given;
}

describe("WriteAppSetupPage (#224, story 5)", () => {
  it("tells an Admin the write app is installed and signing in is the last step to grant write access, and leaves for the write app's sign-in (#967)", async () => {
    renderWriteSetup("?installation_id=42&setup_action=install");

    expect(
      screen.getByRole("heading", { level: 1, name: "Grant write access" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        "GitHub installed the write app. Last step: sign in with GitHub so Warden can check you manage installation 42, and grant Acme write access through it.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Grant write access through installation 42 to Acme")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));

    await vi.waitFor(() => expect(goTo).toHaveBeenCalledOnce());
    const url = new URL(vi.mocked(goTo).mock.calls[0]![0]);
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("Iv23li-writer");
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${window.location.origin}/setup/github/write/callback`,
    );
    const kept = JSON.parse(sessionStorage.getItem(WRITE_ATTEMPT_KEY)!) as Record<string, unknown>;
    expect(kept.installationId).toBe(42);
    expect(url.searchParams.get("state")).toBe(kept.state);
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
    expect(callsTo("/api/github/app")).toEqual([]);
  });

  it.each([
    ["no installation_id", "?setup_action=install"],
    ["installation_id=0", "?installation_id=0&setup_action=install"],
    ["installation_id=abc", "?installation_id=abc&setup_action=install"],
  ])(
    "with %s, tells an Admin GitHub didn't say which installation, with the write app's install link",
    async (_name, search) => {
      renderWriteSetup(search);

      expect(screen.getByRole("alert")).toHaveTextContent(
        "GitHub didn't say which installation. Install the write app again.",
      );
      expect(await screen.findByRole("link", { name: "Install the write app" })).toHaveAttribute(
        "href",
        WRITE_INSTALL_URL,
      );
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
    },
  );

  it.each<Role>(["lead", "member"])(
    "tells a %s only an Admin grants write access, with no button and no call",
    (role) => {
      renderWriteSetup("?installation_id=42&setup_action=install", role);

      expect(
        screen.getByText("Only an Admin grants write access to the Team."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
      expect(callsTo("/api/github/write-app")).toEqual([]);
    },
  );
});

type ConnectApp = "read" | "write";

/** A Connect page for installation 42, opened by an Admin, with the app call answered by `app`. */
function renderConnect(which: ConnectApp, app: Routes["githubApp"]) {
  const search = "?installation_id=42&setup_action=install";
  if (which === "read") renderGitHubSetup(search, "admin", { githubApp: app });
  else renderWriteSetup(search, "admin", { writeApp: app });
}

describe("LinkInstallation: Last step shows only with Sign in (#986)", () => {
  it.each<[ConnectApp, number, string]>([
    ["read", 503, "GitHub isn't set up on this Warden."],
    ["read", 403, "An Admin connects GitHub."],
    ["read", 500, "Warden's server isn't answering"],
    ["write", 503, "Fix PRs aren't set up on this Warden."],
    ["write", 403, "An Admin grants write access."],
    ["write", 500, "Warden's server isn't answering"],
  ])(
    "on the %s app's Connect page, when the app answers %i, shows only its line, with no Last step",
    async (which, status, words) => {
      renderConnect(which, () => json(status, { error: "Refused" }));

      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(screen.queryByText(/Last step/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
    },
  );

  it.each<[ConnectApp, string]>([
    ["read", "GitHub installed the app. Last step:"],
    ["write", "GitHub installed the write app. Last step:"],
  ])(
    "on the %s app's Connect page, with the app answered, shows Last step above Sign in",
    async (which, through) => {
      renderConnect(which, which === "read" ? app : writeApp);

      const signIn = await screen.findByRole("button", { name: "Sign in with GitHub" });
      const line = screen.getByText((text) => text.startsWith(through));
      expect(line.compareDocumentPosition(signIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    },
  );
});

describe("AppNotReady: Retry keeps focus (#1029)", () => {
  type Answer = Response | Promise<Response>;
  /** The app call's answers in turn: a 500 first, then each one a test sets before pressing Retry. */
  function appAnswers() {
    let next: () => Answer = () => json(500, { error: "Refused" });
    return {
      route: () => next(),
      answerNextWith: (answer: () => Answer) => {
        next = answer;
      },
    };
  }

  it.each<[ConnectApp, () => Response]>([
    ["read", app],
    ["write", writeApp],
  ])(
    "on the %s app's Connect page, a Retry answered 200 moves focus to Sign in with GitHub",
    async (which, answered) => {
      const answers = appAnswers();
      renderConnect(which, answers.route);
      const retry = await screen.findByRole("button", { name: "Retry" });

      answers.answerNextWith(answered);
      await userEvent.click(retry);

      expect(await screen.findByRole("button", { name: "Sign in with GitHub" })).toHaveFocus();
    },
  );

  // The Grant write access section's Retry is checked by its own test under "SetupPage: Grant write access".
  it("in Setup's GitHub section, a Retry answered 200 moves focus to the install link", async () => {
    const answers = appAnswers();
    renderSetup("admin", { githubApp: answers.route });
    const retry = await github().findByRole("button", { name: "Retry" });

    answers.answerNextWith(app);
    await userEvent.click(retry);

    expect(await github().findByRole("link", { name: "Install the GitHub app" })).toHaveFocus();
  });

  it.each<[string, (route: () => Answer) => void, () => ReturnType<typeof within>]>([
    ["the Connect page", (route) => renderConnect("read", route), () => within(document.body)],
    ["Setup's GitHub section", (route) => renderSetup("admin", { githubApp: route }), github],
  ])(
    "on %s, Retry is busy while it asks, and a Retry answered 500 again keeps focus on Retry",
    async (_page, renderWith, region) => {
      const answers = appAnswers();
      renderWith(answers.route);
      const retry = await region().findByRole("button", { name: "Retry" });
      const again = deferred<Response>();

      answers.answerNextWith(() => again.promise);
      await userEvent.click(retry);
      expect(retry).toHaveAttribute("aria-busy", "true");
      expect(retry).toHaveFocus();
      await act(async () => again.resolve(json(500, { error: "Refused" })));

      await vi.waitFor(() => expect(retry).not.toHaveAttribute("aria-busy"));
      expect(region().getByRole("button", { name: "Retry" })).toBe(retry);
      expect(retry).toHaveFocus();
      expect(screen.queryByRole("button", { name: "Sign in with GitHub" })).toBeNull();
    },
  );

  // #1041: an answer that shows only a line leaves nothing in Retry's place, so focus goes to the heading Retry sat under.
  type HeadingCase = {
    page: string;
    status: number;
    renderWith: (route: () => Answer) => void;
    /** Where Retry, the answer's line and the heading show: the whole page, or Setup's section. */
    region: () => ReturnType<typeof within>;
    line: string;
    heading: { level: 1 | 2; name: string };
  };
  const wholePage = () => within(document.body);
  it.each<HeadingCase>([
    {
      page: "the read app's Connect page",
      status: 503,
      renderWith: (route) => renderConnect("read", route),
      region: wholePage,
      line: "GitHub isn't set up on this Warden.",
      heading: { level: 1, name: "Connect GitHub" },
    },
    {
      page: "the read app's Connect page",
      status: 403,
      renderWith: (route) => renderConnect("read", route),
      region: wholePage,
      line: "An Admin connects GitHub.",
      heading: { level: 1, name: "Connect GitHub" },
    },
    {
      page: "the write app's Connect page",
      status: 503,
      renderWith: (route) => renderConnect("write", route),
      region: wholePage,
      line: "Fix PRs aren't set up on this Warden.",
      heading: { level: 1, name: "Grant write access" },
    },
    {
      page: "Setup's GitHub section",
      status: 503,
      renderWith: (route) => renderSetup("admin", { githubApp: route }),
      region: github,
      line: "GitHub isn't set up on this Warden.",
      heading: { level: 2, name: "GitHub" },
    },
    {
      page: "Setup's Grant write access section",
      status: 503,
      renderWith: (route) => renderSetup("admin", { writeApp: route }),
      region: grantWrite,
      line: "Fix PRs aren't set up on this Warden.",
      heading: { level: 2, name: "Grant write access" },
    },
  ])(
    "on $page, a Retry answered $status moves focus to the heading, out of the Tab order",
    async ({ status, renderWith, region, line, heading }) => {
      const answers = appAnswers();
      renderWith(answers.route);
      const retry = await region().findByRole("button", { name: "Retry" });

      answers.answerNextWith(() => json(status, { error: "Refused" }));
      await userEvent.click(retry);

      await region().findByText(line);
      const focused = region().getByRole("heading", heading);
      expect(focused).toHaveFocus();
      expect(focused).toHaveAttribute("tabindex", "-1");
    },
  );
});
