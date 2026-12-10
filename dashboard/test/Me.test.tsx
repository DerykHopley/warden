// The Me page (People spec #561, stories 5 to 8): the first-day section with what Warden collects, the link step and
// where to go next, hidden and brought back; and Your sessions, each Finding on them opening the detail card. Each case
// renders MePage alone with spy props, as People's do; where a first visit lands is AppShell.test.tsx's, and the card
// itself in the panel is DetailCard.test.tsx's.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  CoverageSummaryBody,
  Finding,
  FirstDayStartBody,
  MeSession,
  MeSessionsBody,
  Role,
  RuleCoverage,
  RuleTopic,
  ScanBody,
  ScanState,
  SessionOutcome,
} from "@warden/contracts";
import { useCallback } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayAndTimeWords, dayWords } from "../src/date-words.ts";
import type { PageProps } from "../src/App.tsx";
import { READ_WAIT_MS } from "../src/bounded-wait.ts";
import { FINDING_GONE } from "../src/decisions.ts";
import { HEADER_NOTHING_STARTED, type HeaderStart } from "../src/first-day.ts";
import { useFirstDayStart } from "../src/first-day-start.ts";
import { MePage } from "../src/Me.tsx";
import { goTo } from "../src/navigate.ts";
import { NO_CATALOGUE, isaOn, overviewBody } from "./audit-fixture.ts";
import type { PanelContext } from "../src/panel.ts";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { answersRead } from "./fake-timeouts.ts";
import { finding } from "./findings-fixture.ts";

vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  vi.mocked(goTo).mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const PSEUDONYM = "ab12cd34".repeat(8);
const LINK = { pseudonym: PSEUDONYM, linkedAt: "2026-11-30T09:00:00.000Z", verified: false };
const NO_TEAM = { error: "Choose a Team first", code: "no_team" };

/** GET /api/me/sessions with no link: nothing of the person's to list. */
const NOT_LINKED: MeSessionsBody = { linked: false, sessions: [], more: false, findings: [] };

/** GET /api/team/laptop-profiles for a Team with none. */
const NO_LAPTOP_PROFILES = { profiles: [], assignments: [], standingAcceptances: [] };

/**
 * An Admin's reads for a Team that has started nothing: the Repos, for the path's Scan step (#1390); the Overview, with
 * the first-day start read below, for Your modules' facts (#1391).
 */
const NOTHING_STARTED_ROUTES: Routes = {
  repos: () => json(200, { repos: [] }),
  overview: () =>
    json(
      200,
      overviewBody("org_a", {
        audit: NO_CATALOGUE,
        last_scan_at: null,
        last_scan_at_by_module: { guard: null, patch: null, vouch: null },
      }),
    ),
  // Guard's laptop step (#1214): the Team's Laptop profiles for an Admin without one, the Team's Devices for one with.
  laptopProfiles: () => json(200, NO_LAPTOP_PROFILES),
  devices: () => json(200, { devices: [] }),
  // The first-day path's start (#1358): nothing started.
  firstDayStart: () =>
    json(200, {
      productAdded: false,
      scanRun: false,
      hasFinding: false,
      githubConnected: false,
      reposChosen: false,
      invited: false,
      findingsSeen: false,
      inviteSkipped: false,
    }),
};

/**
 * MePage as the shell gives it (#1358, #1378): the first-day start read once, by the shell's own hook
 * (`useFirstDayStart`), and handed to the page. The shell reads it only while /api/me says the first day shows; here,
 * for every Role always, as the page's own read says whether the path shows.
 */
function MeInShell(props: PageProps) {
  const { forPath, refresh, answers } = useFirstDayStart(
    props.getToken,
    props.me.team,
    true,
    props.onSessionEnded,
  );
  // The shell reads the start again when a page asks it to (a Scan seen under way on Me ends, #1390); the test's spy
  // counts each ask.
  const { refreshStart: spy } = props;
  const refreshStart = useCallback(() => {
    spy?.();
    refresh();
  }, [spy, refresh]);
  return (
    <MePage
      {...props}
      firstDayStart={forPath}
      firstDayStartAnswers={answers}
      refreshStart={refreshStart}
    />
  );
}

/**
 * A Team that has run a Scan and nothing else, whose person has opened its Findings (#1533): a Member's or a Lead's
 * path opens at step 2, Link your laptop.
 */
const SCANNED: FirstDayStartBody = {
  productAdded: false,
  scanRun: true,
  hasFinding: false,
  githubConnected: true,
  reposChosen: true,
  invited: true,
  findingsSeen: true,
  inviteSkipped: false,
};

/**
 * Renders MePage as `role` in org_a, with /api/me (in org_a), the first day (shown, at the Details tier), no link and
 * so no sessions answered unless `routes` says otherwise, the Team's first-day start read as the shell reads it
 * (`MeInShell`): for an Admin, nothing started; for a Lead or a Member, a Team that has run a Scan, so their path opens
 * at step 2, where the link step is.
 */
function renderMe(role: Role = "member", routes: Routes = {}) {
  serve({
    me: meIn("org_a", role),
    firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
    pseudonymLink: () => json(200, { link: null }),
    myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
    mySessions: () => json(200, NOT_LINKED),
    ...(role === "admin" ? NOTHING_STARTED_ROUTES : { firstDayStart: () => json(200, SCANNED) }),
    ...routes,
  });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a", role, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    refreshStart: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn(), setOwnChat: vi.fn() },
  };
  const { unmount } = render(<MeInShell {...props} />);
  return { ...props, unmount };
}

/**
 * Renders MePage alone as org_a's Admin, its first day hidden unless `shown`, with the first-day start given by the
 * test as the shell gives it: none until `giveStart`. `moveTo` moves the page to another Team (whose /api/me then
 * answers it), its start not given yet. The stored first day follows each hide and show.
 */
function renderAdminOnShell({ shown = false, routes = {} }: { shown?: boolean; routes?: Routes }) {
  const at = { team: "org_a" };
  let dismissed = !shown;
  serve({
    me: () => meIn(at.team, "admin")(),
    firstDay: () => json(200, { dismissed, privacyTier: "details", place: null }),
    setFirstDay: (body) => {
      dismissed = (body as { dismissed: boolean }).dismissed;
      return json(200, { dismissed, privacyTier: "details", place: null });
    },
    pseudonymLink: () => json(200, { link: null }),
    myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
    mySessions: () => json(200, NOT_LINKED),
    ...NOTHING_STARTED_ROUTES,
    ...routes,
  });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a", role: "admin" as const, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn(), setOwnChat: vi.fn() },
  };
  let given: Pick<PageProps, "me" | "firstDayStart"> = { me: props.me, firstDayStart: null };
  const { rerender } = render(<MePage {...props} {...given} />);
  const give = (next: Partial<typeof given>) => {
    given = { ...given, ...next };
    rerender(<MePage {...props} {...given} />);
  };
  return {
    ...props,
    giveStart: (start: Partial<HeaderStart> = {}) =>
      give({ firstDayStart: { ...HEADER_NOTHING_STARTED, ...start } }),
    moveTo: (team: string) => {
      at.team = team;
      give({ me: { ...props.me, team }, firstDayStart: null });
    },
  };
}

const firstDay = () => screen.findByRole("region", { name: "Your first day" });
/** Each step in the path's column: its words (a done step adds a hidden "(done)") and whether the card shows it. */
const column = () =>
  within(screen.getByRole("list", { name: "Your steps" }))
    .getAllByRole("button")
    .map((button) => [button.textContent, button.getAttribute("aria-current")]);
const columnStep = (title: string) =>
  within(screen.getByRole("list", { name: "Your steps" })).getByRole("button", {
    name: new RegExp(`^${title}`),
  });
/** The step card: the one region inside Your first day, named by its step's title. */
const stepCard = () =>
  within(screen.getByRole("region", { name: "Your first day" })).getAllByRole("region")[0]!;
const hidePath = () =>
  screen.getByRole("button", { name: "I know my way around: show every page" });
/** Whether `a` comes before `b` in the page. */
const before = (a: HTMLElement, b: HTMLElement) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
/** The start of a Team that has started nothing. */
const START: FirstDayStartBody = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
  findingsSeen: false,
  inviteSkipped: false,
};
const startOf =
  (more: Partial<FirstDayStartBody>): Routes["firstDayStart"] =>
  () =>
    json(200, { ...START, ...more });
const userNameField = () => screen.getByRole("textbox", { name: "Your laptop user name" });
const linkButton = () => screen.getByRole("button", { name: "Link" });
/** The link step's How do I find it? disclosure, and its list of ways, named by the summary. */
const findIt = () => screen.getByText("How do I find it?").closest("details")!;
const findItSteps = () => within(findIt()).getByRole("list", { name: "How do I find it?" });

/** As renderMe, then types "ada" into the link step's field and presses Link. */
async function linkAda(routes: Routes, role: Role = "member") {
  const props = renderMe(role, routes);
  await firstDay();
  await userEvent.type(
    await screen.findByRole("textbox", { name: "Your laptop user name" }),
    "ada",
  );
  await userEvent.click(linkButton());
  return props;
}

describe("MePage", () => {
  it("says it's loading, then shows Me and the first day", async () => {
    renderMe();

    expect(screen.getByRole("heading", { level: 1, name: "Me" })).toBeInTheDocument();
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();
    const section = within(await firstDay());

    expect(section.getByRole("heading", { level: 2, name: "Your first day" })).toBeInTheDocument();
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    expect(callsTo("/api/me/first-day")).toHaveLength(1);
  });

  it("reads the Team's start for an Admin whose first day is hidden, for Your modules: a module the Team started shows", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      overview: () =>
        json(
          200,
          overviewBody("org_a", {
            audit: isaOn(),
            last_scan_at: null,
            last_scan_at_by_module: { guard: null, patch: null, vouch: null },
          }),
        ),
    });
    await screen.findByRole("button", { name: "Show your first day again" });

    const block = await screen.findByRole("region", { name: "Your modules" });
    expect(
      within(block)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Vouch"]);
    expect(within(block).getByText("Set up")).toBeVisible();
  });

  it.each<[string, Routes["firstDay"], string]>([
    ["not answering, with Retry", () => json(500, {}), "Warden's server isn't answering"],
    [
      "too many attempts",
      () => json(429, {}, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
    ["no Team", () => json(403, NO_TEAM), "Choose a Team first, from the switcher above."],
    [
      "the Team not opened",
      () => json(409, { error: "x", code: "team_not_opened" }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
  ])("says a refused first-day read as People does: %s", async (_, answer, words) => {
    renderMe("member", { firstDay: answer });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
  });

  it("asks the first day again on Retry", async () => {
    const answers = [
      json(500, {}),
      json(200, { dismissed: false, privacyTier: "metadata", place: null }),
    ];
    renderMe("member", { firstDay: () => answers.shift() ?? json(500, {}) });
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await firstDay()).toHaveTextContent("Metadata: tool names and outcomes");
  });
});

describe("an Admin's first day path (#1358)", () => {
  const yourModules = () => screen.queryByRole("region", { name: "Your modules" });
  /** Each card in Your modules: its name, its one line and its state. */
  const moduleCards = () =>
    within(yourModules()!)
      .getAllByRole("region")
      .map((card) => [
        within(card).getByRole("heading", { level: 3 }).textContent,
        card.querySelector(".module-gives")?.textContent,
        card.querySelector(".module-state")?.textContent,
      ]);
  /** A module's steps in its card: the step's text and its link. */
  const moduleSteps = (module: string) =>
    within(within(yourModules()!).getByRole("region", { name: module }))
      .getAllByRole("listitem")
      .map((item) => [item.textContent, within(item).getByRole("link").getAttribute("href")]);
  /** What the card says: its kicker, its title, what you'll get (or Done.), and its one link. */
  const cardSays = () => {
    const card = stepCard();
    const link = within(card).getByRole("link");
    return {
      kicker: card.querySelector(".path-kicker")?.textContent,
      title: within(card).getByRole("heading", { level: 3 }).textContent,
      get: card.querySelector(".path-get")?.textContent,
      link: [link.textContent, link.getAttribute("href")],
    };
  };
  const STEP_ONE = {
    kicker: "Step 1 of 4",
    title: "Connect GitHub",
    get: "What you'll get: Warden can see your Repos.",
    link: ["Connect GitHub on Setup", "/setup#setup-github"],
  };

  it("shows a new Team's Admin the path at step 1: the column's four steps, and step 1's card with its why line, what they'll get and its link", async () => {
    renderMe("admin");
    const section = await firstDay();

    expect(screen.getByRole("heading", { level: 1, name: "Me" })).toBeInTheDocument();
    expect(
      within(section).getByRole("heading", { level: 2, name: "Your first day" }),
    ).toBeInTheDocument();
    expect(column()).toEqual([
      ["Connect GitHub", "step"],
      ["Choose Repos", null],
      ["Run your first Scan", null],
      ["Invite your Team", null],
    ]);
    expect(cardSays()).toEqual(STEP_ONE);
    expect(
      within(stepCard()).getByText(
        "Install Warden's GitHub app on your Organization. Warden only reads: it never changes your code.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
  });

  it("shows no chat, no Your modules and no Team start reads beside the path, and saves nothing", async () => {
    renderMe("admin", { firstDayStart: startOf({ githubConnected: true }) });
    await firstDay();
    await yourSessions();

    expect(screen.queryByRole("list", { name: "Conversation" })).not.toBeInTheDocument();
    expect(yourModules()).not.toBeInTheDocument();
    // Your modules' start reads wait until the path is hidden; the Repos are read once, for the Scan step (#1390).
    expect(callsTo("/api/overview")).toHaveLength(0);
    expect(callsTo("/api/repos")).toHaveLength(1);
    expect(
      callsTo("/api/me/first-day").filter(([, init]) => (init?.method ?? "GET") !== "GET"),
    ).toEqual([]);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  it("shows step 1's trust box, what Warden can and can't do and keeps, and the Organization owner line", async () => {
    renderMe("admin");
    await firstDay();

    const trust = stepCard().querySelector("dl")!;
    expect(
      [...trust.querySelectorAll("dt, dd")].map((part) => [part.tagName, part.textContent]),
    ).toEqual([
      ["DT", "Warden can:"],
      ["DD", "read your Repos' code to check it."],
      ["DT", "Warden can't:"],
      [
        "DD",
        "change your code, or see issues, pull requests, settings or your Organization's members.",
      ],
      ["DT", "It keeps:"],
      [
        "DD",
        "no copy of your code. A Finding keeps only the file, the line and a masked snippet, never a secret's value.",
      ],
      ["DT", "You choose:"],
      [
        "DD",
        'which Repos it sees: on GitHub, pick "Only select repositories". Uninstall it any time on GitHub, and access ends at once.',
      ],
    ]);
    expect(
      within(stepCard()).getByText(
        "You need to be an owner of your GitHub Organization. If you're not, GitHub asks an owner to approve it, and this step shows done once they have.",
      ),
    ).toHaveClass("muted");
  });

  it("keeps the trust box on step 1 once it's done", async () => {
    renderMe("admin", { firstDayStart: startOf({ githubConnected: true }) });
    await firstDay();
    await userEvent.click(columnStep("Connect GitHub"));

    expect(within(stepCard()).getByText("Warden can:")).toBeVisible();
    expect(cardSays().get).toBe("Done.");
  });

  it.each<[string, string | null]>([
    ["Connect GitHub", null],
    ["Choose Repos", "Only these Repos are scanned. Change them any time on Setup."],
    [
      "Run your first Scan",
      "Warden checks with rules, not an AI model. It changes nothing in your Repos. Only your Team sees the Findings.",
    ],
    [
      "Invite your Team",
      "A Member sees everything, asks Ask Warden, starts Spot runs and opens Fix PRs, and can only propose Accepted or False positive. A Lead also accepts risk, marks False positives, confirms or moves fixes, reopens Findings, approves Proposals and reviews Verdicts. An Admin also controls what Warden may collect and change, such as people and their Roles, the GitHub write grant and the Privacy tier. Each person's agent sessions show under a pseudonym.",
    ],
  ])("gives %s a closed What does this mean? with its words, or none", async (title, words) => {
    renderMe("admin");
    await firstDay();
    await userEvent.click(columnStep(title));

    const summary = within(stepCard()).queryByText("What does this mean?");
    if (words === null) {
      expect(summary).not.toBeInTheDocument();
      return;
    }
    const details = summary!.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    await userEvent.click(summary!);
    expect(details).toHaveAttribute("open");
    expect(within(details).getByText(words)).toBeVisible();
  });

  it("opens at step 3 for a Team that has connected GitHub and chosen Repos, steps 1 and 2 marked done", async () => {
    renderMe("admin", {
      firstDayStart: startOf({ githubConnected: true, reposChosen: true }),
    });
    await firstDay();

    expect(column()).toEqual([
      ["Connect GitHub (done)", null],
      ["Choose Repos (done)", null],
      ["Run your first Scan", "step"],
      ["Invite your Team", null],
    ]);
    expect(
      [...screen.getByRole("list", { name: "Your steps" }).querySelectorAll(".step-mark")].map(
        (mark) => mark.getAttribute("data-mark"),
      ),
    ).toEqual(["✓", "✓", "3", "4"]);
    expect(cardSays()).toEqual({
      kicker: "Step 3 of 4",
      title: "Run your first Scan",
      get: "What you'll get: What Warden checked, and what it found, worst first, with why each Finding matters and how to fix it.",
      link: ["Scan now on Setup", "/setup#setup-repos"],
    });
    expect(
      within(stepCard()).getByText(
        "Press Scan now under Repos. Warden checks each Repo for secrets, agent permissions and agent tools.",
      ),
    ).toBeVisible();

    await userEvent.click(columnStep("Choose Repos"));
    expect(cardSays()).toEqual({
      kicker: "Step 2 of 4 · done",
      title: "Choose Repos",
      get: "Done.",
      link: ["Choose Repos on Setup", "/setup#setup-repos"],
    });
  });

  it("names step 3 See your Findings once a Scan has run, its link to Findings", async () => {
    renderMe("admin", {
      firstDayStart: startOf({ githubConnected: true, reposChosen: true, scanRun: true }),
    });
    await firstDay();

    expect(cardSays()).toEqual({
      kicker: "Step 4 of 4",
      title: "Invite your Team",
      get: "What you'll get: Your Team sees its own Findings, and can link their laptops.",
      link: ["Invite on People", "/people"],
    });
    await userEvent.click(columnStep("See your Findings"));

    expect(cardSays()).toEqual({
      kicker: "Step 3 of 4 · done",
      title: "See your Findings",
      get: "Done.",
      link: ["See your Findings", "/findings"],
    });
    // Its why line follows its title once Done (#1388), not the Scan now line of a step not Done.
    expect(stepCard().querySelector(".path-why")).toHaveTextContent(
      /^See what Warden found in your Repos, worst first\. Scan again any time from Setup\.$/,
    );
    expect(within(stepCard()).queryByText(/Press Scan now under Repos/)).not.toBeInTheDocument();
  });

  it("shows step 4, done, once every step is", async () => {
    renderMe("admin", {
      firstDayStart: startOf({
        githubConnected: true,
        reposChosen: true,
        scanRun: true,
        invited: true,
      }),
    });
    await firstDay();

    expect(cardSays()).toEqual({
      kicker: "Step 4 of 4 · done",
      title: "Invite your Team",
      get: "Done.",
      link: ["Invite on People", "/people"],
    });
    expect(screen.queryByRole("button", { name: /^Back to step/ })).not.toBeInTheDocument();
  });

  // #1533: an Admin on her own skips step 4 with It's just me for now beside Invite on People.
  const AT_STEP_4 = { githubConnected: true, reposChosen: true, scanRun: true };
  const sentChanges = () =>
    callsTo("/api/me/first-day")
      .filter(([, init]) => init?.method === "PUT")
      .map(([, init]) => JSON.parse(String(init?.body)) as unknown);

  it("skips step 4 with It's just me for now: sends inviteSkipped, reads the start again, then shows it skipped and You're set up (#1533)", async () => {
    let skipped = false;
    const props = renderMe("admin", {
      firstDayStart: () => json(200, { ...START, ...AT_STEP_4, inviteSkipped: skipped }),
      setFirstDay: () => {
        skipped = true;
        return json(200, { dismissed: false, privacyTier: "details", place: null });
      },
    });
    await firstDay();
    expect(cardSays().title).toBe("Invite your Team");

    await userEvent.click(within(stepCard()).getByRole("button", { name: "It's just me for now" }));

    expect(
      await screen.findByRole("heading", { level: 3, name: "You're set up" }),
    ).toBeInTheDocument();
    expect(sentChanges()).toEqual([{ inviteSkipped: true }]);
    expect(props.refreshStart).toHaveBeenCalledTimes(1);
    expect(columnStep("Invite your Team")).toHaveTextContent("Invite your Team · skipped");
    expect(screen.queryByRole("button", { name: "It's just me for now" })).not.toBeInTheDocument();
  });

  it("says so when It's just me for now isn't saved, and leaves step 4 as it was (#1533)", async () => {
    const props = renderMe("admin", {
      firstDayStart: startOf(AT_STEP_4),
      setFirstDay: () => json(500, { error: "boom" }),
    });
    await firstDay();

    await userEvent.click(within(stepCard()).getByRole("button", { name: "It's just me for now" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(cardSays().title).toBe("Invite your Team");
    expect(props.refreshStart).not.toHaveBeenCalled();
  });

  it("moves with Next and Previous, none before step 1 or after step 4, focus on the card's title", async () => {
    renderMe("admin");
    await firstDay();

    expect(screen.queryByRole("button", { name: "← Previous step" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next step →" }));
    expect(cardSays().title).toBe("Choose Repos");
    expect(screen.getByRole("heading", { level: 3, name: "Choose Repos" })).toHaveFocus();
    expect(column().map(([, current]) => current)).toEqual([null, "step", null, null]);

    await userEvent.click(screen.getByRole("button", { name: "← Previous step" }));
    expect(cardSays().title).toBe("Connect GitHub");

    await userEvent.click(columnStep("Invite your Team"));
    expect(cardSays().title).toBe("Invite your Team");
    expect(screen.queryByRole("button", { name: "Next step →" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "← Previous step" })).toBeVisible();
  });

  it("offers Back to step 1 while the card shows another step, which shows step 1 again", async () => {
    renderMe("admin");
    await firstDay();
    expect(screen.queryByRole("button", { name: /^Back to step/ })).not.toBeInTheDocument();

    await userEvent.click(columnStep("Run your first Scan"));
    await userEvent.click(screen.getByRole("button", { name: "Back to step 1" }));

    expect(cardSays()).toEqual(STEP_ONE);
    expect(column()[0]?.[1]).toBe("step");
    expect(screen.queryByRole("button", { name: /^Back to step/ })).not.toBeInTheDocument();
  });

  it("says it's loading until the start read answers", async () => {
    const start = deferred<Response>();
    renderMe("admin", { firstDayStart: () => start.promise });

    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    start.resolve(json(200, { ...START, githubConnected: true }));

    expect(await firstDay()).toBeInTheDocument();
    expect(cardSays().title).toBe("Choose Repos");
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
  });

  it.each<[string, Routes["firstDayStart"]]>([
    ["refused (500)", () => json(500, { error: "boom" })],
    ["refused (403)", () => json(403, NO_TEAM)],
    ["in a shape Me doesn't know", () => json(200, { started: "yes" })],
    ["not answering", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])(
    "opens at step 1 when the start read is %s, every step's button still a link",
    async (_, firstDayStart) => {
      renderMe("admin", { firstDayStart });
      await firstDay();

      expect(cardSays()).toEqual(STEP_ONE);
      const links = [];
      for (const title of [
        "Connect GitHub",
        "Choose Repos",
        "Run your first Scan",
        "Invite your Team",
      ]) {
        await userEvent.click(columnStep(title));
        links.push(cardSays().link);
      }
      expect(links).toEqual([
        ["Connect GitHub on Setup", "/setup#setup-github"],
        ["Choose Repos on Setup", "/setup#setup-repos"],
        ["Scan now on Setup", "/setup#setup-repos"],
        ["Invite on People", "/people"],
      ]);
    },
  );

  it("signs out when the start read answers the session ended", async () => {
    const props = renderMe("admin", {
      firstDayStart: () => json(401, { error: "signed out" }),
    });

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
  });

  it("keeps Ask Warden waiting while the path shows, and gives it back once the first day is hidden", async () => {
    const props = renderMe("admin", {
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });
    await firstDay();
    expect(props.panel.setOwnChat).toHaveBeenLastCalledWith(true);

    await userEvent.click(hidePath());
    await screen.findByRole("button", { name: "Show your first day again" });

    expect(props.panel.setOwnChat).toHaveBeenLastCalledWith(false);
  });

  it("hides the path with I know my way around, leaving Show your first day again focused; that brings the path back at step 1, focus on Your first day", async () => {
    let dismissed = false;
    const props = renderMe("admin", {
      setFirstDay: (body) => {
        dismissed = (body as { dismissed: boolean }).dismissed;
        return json(200, { dismissed, privacyTier: "details", place: null });
      },
    });
    await firstDay();
    await userEvent.click(columnStep("Invite your Team"));
    await userEvent.click(hidePath());

    const show = await screen.findByRole("button", { name: "Show your first day again" });
    expect(show).toHaveFocus();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    expect(JSON.parse(String(callsTo("/api/me/first-day").at(-1)?.[1]?.body))).toEqual({
      dismissed: true,
    });
    expect(props.refreshMe).toHaveBeenCalledTimes(1);

    await userEvent.click(show);
    expect(await screen.findByRole("heading", { level: 2, name: "Your first day" })).toHaveFocus();
    expect(cardSays()).toEqual(STEP_ONE);
    expect(props.refreshMe).toHaveBeenCalledTimes(2);
  });

  // Story 13 (#1401): the line under the steps is the path's, so hiding the first day takes it too.
  it("takes the line under the steps away once I know my way around hides the first day", async () => {
    renderMe("admin", {
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });
    await firstDay();
    expect(screen.getByRole("link", { name: "What Warden reads and keeps" })).toBeInTheDocument();

    await userEvent.click(hidePath());
    await screen.findByRole("button", { name: "Show your first day again" });

    expect(
      screen.queryByText("Read-only · keeps no copy of your code · uninstall any time.", {
        exact: false,
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "What Warden reads and keeps" }),
    ).not.toBeInTheDocument();
  });

  it("takes the path's start from the shell, reading none of its own, and says it's loading until the shell gives it", async () => {
    const shell = renderAdminOnShell({ shown: true });
    expect(await screen.findByText("Loading your page…")).toBeInTheDocument();
    // With her start unread, Your sessions waits up to READ_WAIT_MS, as her path may turn out done with Your modules
    // above it (#1399), then shows while the page still loads.
    await screen.findByRole("region", { name: "Your sessions" }, { timeout: READ_WAIT_MS + 1000 });
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();

    shell.giveStart({ githubConnected: true, reposChosen: true });

    await firstDay();
    expect(cardSays().title).toBe("Run your first Scan");
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
  });

  describe("Show your first day again while the shell reads the start again", () => {
    /** Presses Show your first day again, and waits until the path waits on its start. */
    async function showAgain() {
      await userEvent.click(
        await screen.findByRole("button", { name: "Show your first day again" }),
      );
      await screen.findByText("Loading your page…");
    }

    it("moves focus to Your first day once the path shows, when focus is where the press left it", async () => {
      const shell = renderAdminOnShell({});
      await showAgain();

      shell.giveStart();

      expect(
        await screen.findByRole("heading", { level: 2, name: "Your first day" }),
      ).toHaveFocus();
    });

    it("leaves focus where the person moved it meanwhile: a Finding they opened in Your sessions keeps it", async () => {
      const shell = renderAdminOnShell({
        routes: {
          mySessions: () =>
            json(200, linkedWith([mySession(SESSION)], [onSession(FINDING_ID, SESSION)])),
        },
      });
      await showAgain();
      const pressed = await screen.findByRole("button", { name: /The agent sent a secret/ });
      await userEvent.click(pressed);
      expect(pressed).toHaveFocus();

      shell.giveStart();

      await firstDay();
      expect(pressed).toHaveFocus();
      expect(screen.getByRole("heading", { level: 2, name: "Your first day" })).not.toHaveFocus();
    });

    it("drops the move on a Team switch: the next Team's path takes no focus", async () => {
      const shell = renderAdminOnShell({});
      await showAgain();

      shell.moveTo("org_b");
      shell.giveStart();

      await firstDay();
      expect(screen.getByRole("heading", { level: 2, name: "Your first day" })).not.toHaveFocus();
      expect(document.body).toHaveFocus();
    });
  });

  it("says a refused hide under the button, and the path stays", async () => {
    renderMe("admin", { setFirstDay: () => json(500, { error: "boom" }) });
    await firstDay();
    await userEvent.click(hidePath());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
  });

  it("is busy while a hide sends, and a second quick press sends nothing", async () => {
    const late = deferred<Response>();
    renderMe("admin", { setFirstDay: () => late.promise });
    await firstDay();
    const hide = hidePath();
    await userEvent.click(hide);

    expect(hide).toHaveAttribute("aria-busy", "true");
    await userEvent.click(hide);
    late.resolve(json(200, { dismissed: true, privacyTier: "details", place: null }));

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it("shows Your modules once the first day is hidden, from the Team's start, under Show your first day again", async () => {
    renderMe("admin", {
      firstDayStart: startOf({ githubConnected: true }),
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });
    await firstDay();
    expect(yourModules()).not.toBeInTheDocument();
    await userEvent.click(hidePath());

    const block = await screen.findByRole("region", { name: "Your modules" });
    expect(moduleCards()).toEqual([
      ["Guard", "See what your AI coding agents and Repos are exposed to.", "1 of 5 done"],
    ]);
    expect(before(screen.getByRole("button", { name: "Show your first day again" }), block)).toBe(
      true,
    );
    expect(before(block, await yourSessions())).toBe(true);
  });

  it("signs out when a read of the Team's start for Your modules answers the session ended", async () => {
    // The Overview: the shell's own start read answers, so only Your modules' read can sign out here.
    const props = renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      overview: () => json(401, { error: "signed out" }),
    });

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
  });

  it("signs out when Your modules' Overview read under a done path answers the session ended", async () => {
    const props = renderMe("admin", {
      firstDayStart: startOf({
        githubConnected: true,
        reposChosen: true,
        scanRun: true,
        invited: true,
      }),
      overview: () => json(401, { error: "signed out" }),
    });

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
  });

  // #1391: Your modules' facts come from the first-day start read and the Overview, never the Team's whole lists.
  const LISTS = [
    "/api/github/installations",
    "/api/repos",
    "/api/products",
    "/api/team/members",
    "/api/team/invitations",
  ];
  /** How many times each of the Team's lists was read, in LISTS' order. */
  const listReads = () => LISTS.map((path) => callsTo(path).length);

  it("reads Your modules' facts from the first-day start read and the Overview alone, none of the Team's lists", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      firstDayStart: startOf({ githubConnected: true, reposChosen: true, productAdded: true }),
    });
    await screen.findByRole("region", { name: "Your modules" });
    await yourSessions();

    expect(moduleCards().map(([name, , state]) => [name, state])).toEqual([
      ["Guard", "2 of 5 done"],
      ["Patch", "1 of 2 done"],
    ]);
    expect(listReads()).toEqual([0, 0, 0, 0, 0]);
    expect(callsTo("/api/overview")).toHaveLength(1);
  });

  it("reads none of the Team's lists for Your modules under a done path, the Repos only once, for the Scan step", async () => {
    renderMe("admin", {
      firstDayStart: startOf({
        githubConnected: true,
        reposChosen: true,
        scanRun: true,
        invited: true,
      }),
    });
    await screen.findByRole("region", { name: "Your modules" });
    await yourSessions();

    expect(listReads()).toEqual([0, 1, 0, 0, 0]);
  });

  it("takes Your modules' start from the path's under a done path, reading only the Overview of its own, so the two agree", async () => {
    // Only the first start read answers: a second one, refused, would leave Connect GitHub not Done in Your modules.
    let startReads = 0;
    renderMe("admin", {
      firstDayStart: () =>
        startReads++ === 0
          ? json(200, { ...SCANNED, githubConnected: true, reposChosen: true, invited: true })
          : json(500, { error: "boom" }),
    });
    await screen.findByRole("region", { name: "Your modules" });
    await yourSessions();

    expect(moduleSteps("Guard").slice(0, 2)).toEqual([
      ["Connect GitHub Done", "/setup#setup-github"],
      ["Choose Repos Done", "/setup#setup-repos"],
    ]);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
    expect(callsTo("/api/overview")).toHaveLength(1);
  });

  it("leaves the agent hook, Scan and Catalogue steps not Done when the Overview is refused, the rest as the start read says", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      firstDayStart: startOf({ githubConnected: true, reposChosen: true, productAdded: true }),
      overview: () => json(500, { error: "boom" }),
    });
    await screen.findByRole("region", { name: "Your modules" });

    // Vouch has no step Done, so its card doesn't show.
    expect(moduleCards().map(([name]) => name)).toEqual(["Guard", "Patch"]);
    expect(moduleSteps("Guard").slice(0, 4)).toEqual([
      ["Connect GitHub Done", "/setup#setup-github"],
      ["Choose Repos Done", "/setup#setup-repos"],
      ["See the first Scan's Findings", "/findings?module=guard"],
      ["Turn on the agent hook (optional)", "/setup#setup-hook"],
    ]);
    expect(moduleSteps("Patch")).toEqual([
      ["Add a Product Done", "/products"],
      ["See its vulnerability Findings", "/findings?module=patch"],
    ]);
  });

  it("shows Your modules under You're set up once the path is done, the first day still showing", async () => {
    renderMe("admin", {
      firstDayStart: startOf({
        githubConnected: true,
        reposChosen: true,
        scanRun: true,
        invited: true,
      }),
    });
    const section = await firstDay();
    const block = await screen.findByRole("region", { name: "Your modules" });

    expect(section).toBeVisible();
    expect(moduleCards()).toEqual([
      ["Guard", "See what your AI coding agents and Repos are exposed to.", "2 of 5 done"],
    ]);
    expect(before(within(section).getByRole("region", { name: "You're set up" }), block)).toBe(
      true,
    );
    expect(before(block, await yourSessions())).toBe(true);
  });

  it("tells an Admin with no link that no sessions are linked to them, without sending them to link", async () => {
    renderMe("admin");

    expect(
      await within(await yourSessions()).findByText("No sessions linked to you yet."),
    ).toBeVisible();
    expect(screen.queryByText(/link your laptop/i)).not.toBeInTheDocument();
  });

  it("offers an Admin with no link the link step under Your sessions once the first day is hidden", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });

    expect(
      await within(await yourSessions()).findByText(
        "Link your laptop below to see your sessions here.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("heading", { level: 3, name: "Link your laptop" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Your laptop user name" })).toBeVisible();
  });

  it("keeps an Admin's typed link there, unverified, until Guard Local verifies it (story 7, #849)", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      claimPseudonym: () => json(201, LINK),
    });
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    await userEvent.click(linkButton());

    expect(await screen.findByText(/^Linked on /)).toHaveTextContent(/the pseudonym ab12cd34\.$/);
    expect(
      screen.getByText(
        "Unverified: you typed this user name in. Logging in with Guard Local verifies it.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
  });

  it("shows an Admin with a verified link no link card", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      pseudonymLink: () => json(200, { link: { ...LINK, verified: true } }),
    });
    await yourSessions();
    await screen.findByRole("button", { name: "Show your first day again" });

    expect(screen.queryByText(/^Linked on /)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 3, name: "Link your laptop" }),
    ).not.toBeInTheDocument();
  });

  it("offers an Admin with a Laptop profile the Connect step there instead, with no form (#910)", async () => {
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      myLaptopProfile: () => json(200, { hasLaptopProfile: true }),
    });

    expect(
      await within(await yourSessions()).findByText(
        "Connect your laptop below to see your sessions here.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("heading", { level: 3, name: "Connect your laptop" })).toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
  });

  it("reads an Admin's page again on a 409 has_laptop_profile there, so the Connect step takes the form's place", async () => {
    const answers = [{ hasLaptopProfile: false }, { hasLaptopProfile: true }];
    renderMe("admin", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      myLaptopProfile: () => json(200, answers.shift() ?? { hasLaptopProfile: true }),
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
    await userEvent.click(linkButton());

    expect(
      await screen.findByRole("heading", { level: 3, name: "Connect your laptop" }),
    ).toHaveFocus();
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
  });

  // Guard's 5th step, the Admin's own laptop (#1214). Which form it takes and when it's Done are your-modules.test.ts's;
  // here, that Me's reads reach it: the Team's Devices for an Admin with a profile, its Laptop profiles for one without.
  // Your modules shows once the first day is hidden (#1358).
  describe("Guard's laptop step (#1214)", () => {
    const CONNECTED: Routes = {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      firstDayStart: startOf({ githubConnected: true }),
    };
    const WITH_PROFILE: Routes = {
      ...CONNECTED,
      myLaptopProfile: () => json(200, { hasLaptopProfile: true }),
    };
    const PROFILE = {
      id: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
      name: "Acme laptops",
      agents: ["claude-code"],
      mode: "flag",
      allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
      langfuseHost: "https://cloud.langfuse.com",
    };
    /** A Device of `userId`'s in the Team, never seen. */
    const deviceOf = (userId: string) => ({
      id: "7d3e2c1b-0a9f-4e8d-8c7b-6a5f4e3d2c1b",
      userId,
      kind: "company",
      createdAt: "2026-12-01T09:00:00.000Z",
      lastSeenAt: null,
      latestReport: null,
    });
    /** Lets every read under way answer, and the page render what it answers. */
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    /**
     * Guard's card once the Admin's laptop read (the Team's Devices, or its Laptop profiles) has answered: its state, and
     * its 5th step's text and link. The card shows before that read answers, so a step not Done is read only after it.
     */
    const guardCard = async () => {
      await screen.findByRole("region", { name: "Your modules" });
      await vi.waitFor(() =>
        expect(
          callsTo("/api/team/devices").length + callsTo("/api/team/laptop-profiles").length,
        ).toBe(1),
      );
      await settle();
      const [guard] = moduleCards();
      const steps = moduleSteps("Guard");
      return { state: guard?.[2], steps: steps.length, laptop: steps[4] };
    };
    const TEAM_STEPS = [
      ["Connect GitHub Done", "/setup#setup-github"],
      ["Choose Repos", "/setup#setup-repos"],
      ["See the first Scan's Findings", "/findings?module=guard"],
      ["Turn on the agent hook (optional)", "/setup#setup-hook"],
    ];

    it("shows an Admin with a Laptop profile and no Device Connect your laptop, not Done, to Me's Connect step, one of 5", async () => {
      renderMe("admin", WITH_PROFILE);

      expect(await guardCard()).toEqual({
        state: "1 of 5 done",
        steps: 5,
        laptop: ["Connect your laptop (optional)", "/me#connect-laptop"],
      });
      expect(callsTo("/api/team/devices")).toHaveLength(1);
      expect(callsTo("/api/team/laptop-profiles")).toHaveLength(0);
    });

    it("doesn't tick it for a Device in the Team that is someone else's, as it does for the Admin's own", async () => {
      // The control: the Admin's own Device ticks it, so the same read with only another person's is what leaves it.
      const own = renderMe("admin", {
        ...WITH_PROFILE,
        devices: () => json(200, { devices: [deviceOf("user_1")] }),
      });
      expect((await guardCard()).laptop).toEqual([
        "Connect your laptop (optional) Done",
        "/me#connect-laptop",
      ]);
      own.unmount();
      fetchMock.mockClear();

      renderMe("admin", {
        ...WITH_PROFILE,
        devices: () => json(200, { devices: [deviceOf("user_2")] }),
      });

      expect(await guardCard()).toEqual({
        state: "1 of 5 done",
        steps: 5,
        laptop: ["Connect your laptop (optional)", "/me#connect-laptop"],
      });
    });

    it.each<[string, Routes, [string, string], [string, string]]>([
      [
        "the Team's Devices, with a profile",
        WITH_PROFILE,
        ["Connect your laptop (optional)", "/me#connect-laptop"],
        ["Connect your laptop (optional) Done", "/me#connect-laptop"],
      ],
      [
        "the Team's Laptop profiles, without one",
        CONNECTED,
        ["Add a Laptop profile (optional)", "/setup#setup-laptop-profiles"],
        ["Use a Laptop profile on your laptop (optional)", "/setup#setup-laptop-profiles"],
      ],
    ])(
      "shows Your modules while %s are still being read, and fills in the laptop step once they answer",
      async (_, routes, pending, answered) => {
        const devices = deferred<Response>();
        const laptopProfiles = deferred<Response>();
        renderMe("admin", {
          ...routes,
          devices: () => devices.promise,
          laptopProfiles: () => laptopProfiles.promise,
        });

        expect(
          await screen.findByRole("button", { name: "Show your first day again" }),
        ).toBeVisible();
        await screen.findByRole("region", { name: "Your modules" });
        expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
        expect(moduleCards()).toEqual([
          ["Guard", "See what your AI coding agents and Repos are exposed to.", "1 of 5 done"],
        ]);
        expect(moduleSteps("Guard")).toEqual([...TEAM_STEPS, pending]);

        devices.resolve(json(200, { devices: [deviceOf("user_1")] }));
        laptopProfiles.resolve(
          json(200, { profiles: [PROFILE], assignments: [], standingAcceptances: [] }),
        );

        await vi.waitFor(() => expect(moduleSteps("Guard")[4]).toEqual(answered));
      },
    );

    it.each<[string, Routes["devices"]]>([
      ["refused (403)", () => json(403, { error: "Leads and Admins only" })],
      ["not answering (500)", () => json(500, { error: "boom" })],
      ["not answering (no answer)", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["the Team not opened (409)", () => json(409, { error: "x", code: "team_not_opened" })],
    ])(
      "leaves Connect your laptop shown and not Done, and the rest of Your modules as it was, when the Devices read is %s",
      async (_, devices) => {
        renderMe("admin", { ...WITH_PROFILE, devices });

        expect(await guardCard()).toEqual({
          state: "1 of 5 done",
          steps: 5,
          laptop: ["Connect your laptop (optional)", "/me#connect-laptop"],
        });
        expect(moduleSteps("Guard").slice(0, 4)).toEqual(TEAM_STEPS);
      },
    );

    it("signs out when the Devices read answers the session ended", async () => {
      const props = renderMe("admin", {
        ...WITH_PROFILE,
        devices: () => json(401, { error: "signed out" }),
      });

      await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
    });

    it.each<[string, Routes["laptopProfiles"], [string, string]]>([
      [
        "answers none: Add a Laptop profile, on Setup",
        () => json(200, NO_LAPTOP_PROFILES),
        ["Add a Laptop profile (optional)", "/setup#setup-laptop-profiles"],
      ],
      [
        "answers one: Use a Laptop profile on your laptop, on Setup",
        () =>
          json(200, {
            profiles: [PROFILE],
            assignments: [{ userId: "user_2", laptopProfileId: PROFILE.id }],
            standingAcceptances: [],
          }),
        ["Use a Laptop profile on your laptop (optional)", "/setup#setup-laptop-profiles"],
      ],
      [
        "is refused (403): Add a Laptop profile, on Setup",
        () => json(403, { error: "Admins only" }),
        ["Add a Laptop profile (optional)", "/setup#setup-laptop-profiles"],
      ],
      [
        "gets no answer: Add a Laptop profile, on Setup",
        () => Promise.reject(new TypeError("Failed to fetch")),
        ["Add a Laptop profile (optional)", "/setup#setup-laptop-profiles"],
      ],
    ])(
      "for an Admin without a profile, whose Team's Laptop profiles read %s",
      async (_, laptopProfiles, laptop) => {
        renderMe("admin", { ...CONNECTED, laptopProfiles });

        expect(await guardCard()).toEqual({ state: "1 of 5 done", steps: 5, laptop });
        expect(moduleSteps("Guard").slice(0, 4)).toEqual(TEAM_STEPS);
        expect(callsTo("/api/team/devices")).toHaveLength(0);
      },
    );

    it("gives a Member with a profile no Your modules, and reads neither the Team's Devices nor its profiles", async () => {
      renderMe("member", { myLaptopProfile: () => json(200, { hasLaptopProfile: true }) });
      await screen.findByRole("heading", { name: "Connect your laptop" });
      await yourSessions();

      expect(yourModules()).not.toBeInTheDocument();
      expect(callsTo("/api/team/devices")).toHaveLength(0);
      expect(callsTo("/api/team/laptop-profiles")).toHaveLength(0);
    });
  });
});

// Spec #1275, story 9 (#1390): an Admin's step 3 shows the Scan progress panel while a Scan runs, as Setup does, and
// once Done, What Warden checked's one line. The panel's own words are scan-progress.test.ts's; the whole run through
// a Scan's states, the card staying on step 3, is e2e/me.spec.ts's.
describe("an Admin's Scan step (#1390)", () => {
  const asset = (name: string) => ({
    kind: "repo" as const,
    ref: `https://github.com/acme/${name}`,
  });
  const THREE = ["web", "api", "docs"].map(asset);
  const scan = (state: ScanState, progress: ScanBody["progress"]): ScanBody => ({
    id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
    module: "guard",
    state,
    assets: THREE,
    rules: ["guard/secret-in-repo"],
    queued_at: "2026-12-08T09:00:00.000Z",
    started_at: state === "queued" ? null : "2026-12-08T09:00:20.000Z",
    ended_at: state === "done" || state === "failed" ? "2026-12-08T09:01:00.000Z" : null,
    progress,
  });
  const QUEUED = scan("queued", { current: null, done: [] });
  const RUNNING = scan("running", { current: THREE[1]!, done: [] });
  const DONE = scan("done", {
    current: null,
    done: THREE.map((repo) => ({ asset: repo, outcome: "read" as const, found: 0 })),
  });
  const FAILED = scan("failed", {
    current: null,
    done: [{ asset: THREE[0]!, outcome: "read", found: 0 }],
  });
  /** GET /api/repos: the three Repos, each with `last` as its last Scan. */
  const reposWith = (last: ScanBody | null) => () =>
    json(200, {
      repos: THREE.map((repo) => ({
        asset: repo,
        installation_id: 42,
        listed_at: "2026-12-08T08:00:00.000Z",
        last_scan: last,
      })),
    });
  /** GET /api/repos answering each of `scans` in turn, then the last again. */
  const reposThrough = (...scans: ScanBody[]) => {
    let reads = 0;
    return () => reposWith(scans[Math.min(reads++, scans.length - 1)]!)();
  };
  /** A Team at step 3: GitHub connected and Repos chosen, no Scan run yet. */
  const AT_STEP_3 = startOf({ githubConnected: true, reposChosen: true });
  const status = () => within(stepCard()).getByRole("status");
  const scanLink = () => within(stepCard()).queryByRole("link", { name: "Scan now on Setup" });

  /** What Warden checked over three Repos and eight Rules: two found something, six passed. */
  const rule = (n: number, topic: RuleTopic, found: boolean): RuleCoverage => ({
    rule_id: `guard/rule-${n}`,
    topic,
    title: `Rule ${n}`,
    found: found ? THREE.slice(0, 1) : [],
    passed: found ? THREE.slice(1) : THREE,
    not_checked: [],
  });
  const COVERAGE: CoverageSummaryBody = {
    team: "org_a",
    last_scan: {
      id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
      started_at: "2026-12-08T09:00:20.000Z",
      repos: THREE,
      rules: [
        rule(1, "secrets", true),
        rule(2, "secrets", false),
        rule(3, "secrets", false),
        rule(4, "agent_permissions", true),
        rule(5, "agent_permissions", false),
        rule(6, "agent_permissions", false),
        rule(7, "agent_tools", false),
        rule(8, "agent_tools", false),
      ],
    },
  };
  const SCANNED_ADMIN = startOf({ githubConnected: true, reposChosen: true, scanRun: true });
  const doneLine = () => stepCard().querySelector(".path-get")?.textContent;

  it("says Done. and What Warden checked's one line once step 3 is Done", async () => {
    renderMe("admin", {
      firstDayStart: SCANNED_ADMIN,
      guardCoverage: () => json(200, COVERAGE),
    });
    await firstDay();
    await userEvent.click(columnStep("See your Findings"));

    await vi.waitFor(() =>
      expect(doneLine()).toBe(
        "Done. Last Scan: 3 Repos, 8 Rules in secrets, agent permissions and agent tools. 6 passed, 2 found something.",
      ),
    );
  });

  it("says Done. alone once step 3 is Done when the coverage read is refused", async () => {
    renderMe("admin", {
      firstDayStart: SCANNED_ADMIN,
      guardCoverage: () => json(500, { error: "boom" }),
    });
    await firstDay();
    await userEvent.click(columnStep("See your Findings"));

    await vi.waitFor(() => expect(callsTo("/api/guard/coverage")).toHaveLength(1));
    await yourSessions();
    expect(doneLine()).toBe("Done.");
  });

  it("keeps a Done step 3's See your Findings link while another Scan runs", async () => {
    renderMe("admin", { firstDayStart: SCANNED_ADMIN, repos: reposWith(RUNNING) });
    await firstDay();
    await userEvent.click(columnStep("See your Findings"));

    await vi.waitFor(() => expect(status()).toHaveTextContent(/^Checking /));
    expect(within(stepCard()).getByRole("link", { name: "See your Findings" })).toHaveAttribute(
      "href",
      "/findings",
    );
  });

  it.each<Role>(["member", "lead"])("sends a %s's Me no Repos or coverage read", async (role) => {
    renderMe(role, { repos: reposWith(RUNNING), guardCoverage: () => json(200, COVERAGE) });
    await firstDay();
    await yourSessions();

    expect(callsTo("/api/repos")).toHaveLength(0);
    expect(callsTo("/api/guard/coverage")).toHaveLength(0);
  });

  it("shows no panel and keeps step 3's link when the Repos read is refused", async () => {
    renderMe("admin", { firstDayStart: AT_STEP_3, repos: () => json(500, { error: "boom" }) });
    await firstDay();
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(1));
    await yourSessions();

    expect(status()).toBeEmptyDOMElement();
    expect(within(stepCard()).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(scanLink()).toHaveAttribute("href", "/setup#setup-repos");
    expect(doneLine()).toMatch(/^What you'll get:/);
  });

  describe("while a Scan is under way", () => {
    // Only the timeouts are fake: vi.waitFor moves them on 50 ms for each check it makes.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => vi.useRealTimers());

    it("reads the Repos again every 5 s while a Scan is under way, and stops once none is", async () => {
      renderMe("admin", {
        firstDayStart: AT_STEP_3,
        repos: reposThrough(QUEUED, RUNNING, DONE),
      });
      await vi.waitFor(() => expect(status()).toHaveTextContent("Starting the Scan…"));
      expect(scanLink()).not.toBeInTheDocument();
      expect(doneLine()).toBeUndefined();

      await act(() => vi.advanceTimersByTimeAsync(4_800));
      expect(callsTo("/api/repos")).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(300));
      await vi.waitFor(() =>
        expect(status()).toHaveTextContent("Checking https://github.com/acme/api · 1 of 3 Repos"),
      );
      expect(callsTo("/api/repos")).toHaveLength(2);

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(status()).toHaveTextContent("Scan done."));
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(callsTo("/api/repos")).toHaveLength(3);
    });

    it("keeps a failed Scan's panel on step 3, and brings back its Scan now on Setup link", async () => {
      renderMe("admin", { firstDayStart: AT_STEP_3, repos: reposThrough(RUNNING, FAILED) });
      await vi.waitFor(() => expect(status()).toHaveTextContent(/^Checking /));
      expect(scanLink()).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() =>
        expect(status()).toHaveTextContent("The Scan failed after 1 of 3 Repos."),
      );
      expect(within(stepCard()).getByRole("heading", { level: 3 })).toHaveTextContent(
        "Run your first Scan",
      );
      expect(scanLink()).toHaveAttribute("href", "/setup#setup-repos");
      expect(stepCard().querySelector(".path-kicker")).toHaveTextContent(/^Step 3 of 4$/);
    });

    it("asks the shell's first-day start again once, when the Scan seen under way ends", async () => {
      const props = renderMe("admin", {
        firstDayStart: AT_STEP_3,
        repos: reposThrough(RUNNING, DONE),
      });
      await vi.waitFor(() => expect(status()).toHaveTextContent(/^Checking /));
      expect(props.refreshStart).not.toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(status()).toHaveTextContent("Scan done."));
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(props.refreshStart).toHaveBeenCalledTimes(1);
    });

    // Bug slice 8c (#1395): after a Scan that ended done, the link waits only for the start read asked at its end.
    type StartRoute = NonNullable<Routes["firstDayStart"]>;
    /** GET /api/me/first-day/start answering each of `answers` in turn, then the last again. */
    const startThrough = (...answers: Routes["firstDayStart"][]): StartRoute => {
      let reads = 0;
      return () => answers[Math.min(reads++, answers.length - 1)]!();
    };
    const REFUSED: StartRoute = () => json(500, { error: "boom" });
    const NOT_ANSWERED_YET: StartRoute = () => new Promise<Response>(() => {});
    const kicker = () => stepCard().querySelector(".path-kicker");
    /** Runs the Scan under way on step 3 to its end, done. */
    const scanEndsDone = async () => {
      await vi.waitFor(() => expect(status()).toHaveTextContent(/^Checking /));
      expect(scanLink()).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(status()).toHaveTextContent("Scan done."));
    };

    it("keeps Scan now on Setup hidden beside a Scan that ended done, until the start says step 3 is Done", async () => {
      // The start read asked at the Scan's end hasn't answered: an answer saying no Scan has run brings the link back
      // (#1395, below).
      renderMe("admin", {
        firstDayStart: startThrough(AT_STEP_3, NOT_ANSWERED_YET),
        repos: reposThrough(RUNNING, DONE),
      });
      await vi.waitFor(() => expect(status()).toHaveTextContent(/^Checking /));

      await act(() => vi.advanceTimersByTimeAsync(5_100));
      await vi.waitFor(() => expect(status()).toHaveTextContent("Scan done."));
      expect(stepCard().querySelector(".path-kicker")).toHaveTextContent(/^Step 3 of 4$/);
      expect(scanLink()).not.toBeInTheDocument();
    });

    it("brings back Scan now on Setup beside a Scan that ended done once the start read asked at its end is refused", async () => {
      renderMe("admin", {
        firstDayStart: startThrough(AT_STEP_3, REFUSED),
        repos: reposThrough(RUNNING, DONE),
      });
      await scanEndsDone();

      await vi.waitFor(() => expect(scanLink()).toHaveAttribute("href", "/setup#setup-repos"));
      expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
      expect(status()).toHaveTextContent("Scan done.");
      expect(kicker()).toHaveTextContent(/^Step 3 of 4$/);
    });

    it("brings back Scan now on Setup once a second refused start answers, the first refused before the Scan ended", async () => {
      renderMe("admin", { firstDayStart: REFUSED, repos: reposThrough(RUNNING, DONE) });
      // A refused start is nothing started: the path opens at step 1, and the person goes to step 3.
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
      const step = await vi.waitFor(() => columnStep("Run your first Scan"));
      act(() => step.click());
      await scanEndsDone();

      await vi.waitFor(() => expect(scanLink()).toHaveAttribute("href", "/setup#setup-repos"));
      expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
      expect(status()).toHaveTextContent("Scan done.");
      expect(kicker()).toHaveTextContent(/^Step 3 of 4$/);
    });

    it("brings back Scan now on Setup under the panel once the start read asked at the Scan's end says no Scan has run", async () => {
      renderMe("admin", { firstDayStart: AT_STEP_3, repos: reposThrough(RUNNING, DONE) });
      await scanEndsDone();

      await vi.waitFor(() => expect(scanLink()).toHaveAttribute("href", "/setup#setup-repos"));
      expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
      expect(before(status(), scanLink()!)).toBe(true);
      expect(within(stepCard()).getByRole("heading", { level: 3 })).toHaveTextContent(
        "Run your first Scan",
      );
      expect(kicker()).toHaveTextContent(/^Step 3 of 4$/);
    });

    it("turns step 3 Done with See your Findings once the start read asked at the Scan's end says a Scan has run, never showing Scan now on Setup between", async () => {
      const second = deferred<Response>();
      renderMe("admin", {
        firstDayStart: startThrough(AT_STEP_3, () => second.promise),
        repos: reposThrough(RUNNING, DONE),
        guardCoverage: () => json(200, COVERAGE),
      });
      await scanEndsDone();
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(2));
      expect(scanLink()).not.toBeInTheDocument();
      expect(kicker()).toHaveTextContent(/^Step 3 of 4$/);

      second.resolve(
        json(200, { ...START, githubConnected: true, reposChosen: true, scanRun: true }),
      );
      await vi.waitFor(() =>
        expect(within(stepCard()).getByRole("link", { name: "See your Findings" })).toHaveAttribute(
          "href",
          "/findings",
        ),
      );
      expect(scanLink()).not.toBeInTheDocument();
      expect(status()).toHaveTextContent("Scan done.");
    });
  });
});

// Spec #1275, stories 3 and 4: a Member's and a Lead's first day is the same numbered path as an Admin's, over two
// steps: see the Team's Findings, then link a laptop if they like, the privacy lines inside that step.
describe("a Member's and a Lead's first day path (#1378)", () => {
  /** What the card says: its kicker, its title, its why line, what they'll get (or Done.), and its links. */
  const cardSays = () => {
    const card = stepCard();
    return {
      kicker: card.querySelector(".path-kicker")?.textContent,
      title: within(card).getByRole("heading", { level: 3 }).textContent,
      why: card.querySelector(".path-why")?.textContent,
      get: card.querySelector(".path-get")?.textContent,
      links: within(card)
        .queryAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    };
  };
  const STEP_ONE = {
    kicker: "Step 1 of 2",
    title: "See your Team's Findings",
    why: "See what Warden found in your Team's Repos, so you know what's open in the code you work on.",
    get: "What you'll get: What Warden found, worst first, with why each Finding matters and how to fix it.",
    links: [["See your Team's Findings", "/findings"]],
  };
  // A Member's step 1 waits on the Team's first Scan (#1533).
  const BEFORE_SCAN = "Waiting on your Admin's first Scan.";
  const LINK_WHY =
    "Optional: link the laptop you code on, so your own Agent sessions show on this page, under a pseudonym.";
  // A Lead starts Scans (#1388): with Repos, her line says so and links Scan now on Setup, as Findings' line does.
  const LEAD_BEFORE_SCAN =
    "Nothing to see yet: your Team's Findings show once its first Scan has run. You can run it: Scan now on Setup.";
  const LEAD_NO_REPOS =
    "Nothing to see yet: your Team's Findings show once an Admin has chosen its Repos and its first Scan has run.";
  const SCAN_NOW = ["Scan now", "/setup#setup-repos"];
  const noScan = { firstDayStart: startOf({}) };
  const reposNoScan = { firstDayStart: startOf({ githubConnected: true, reposChosen: true }) };
  /** A Team that has run a Scan whose Findings the person hasn't opened yet: their path is at step 1 (#1533). */
  const scannedUnseen = {
    firstDayStart: startOf({ githubConnected: true, reposChosen: true, scanRun: true }),
  };
  /** The card's line said while step 1 waits, read whole, with any link's words in it. */
  const notYetLine = () =>
    [...stepCard().querySelectorAll("p")]
      .map((line) => line.textContent)
      .find((words) => words?.startsWith("Nothing to see yet") || words?.startsWith("Waiting on"));
  const findingsButton = () =>
    within(stepCard()).getByRole("link", { name: "See your Team's Findings" });

  it.each<[Role, string, string[][]]>([
    ["member", BEFORE_SCAN, STEP_ONE.links],
    ["lead", LEAD_BEFORE_SCAN, [SCAN_NOW, ...STEP_ONE.links]],
  ])(
    "shows a %s in a Team with Repos and no Scan the path open at step 2, step 1 waiting: the column's two steps, and step 1's card with its why line, what they'll get, when the Findings show and its secondary button to Findings",
    async (role, line, links) => {
      renderMe(role, reposNoScan);
      const section = await firstDay();

      expect(
        within(section).getByRole("heading", { level: 2, name: "Your first day" }),
      ).toBeInTheDocument();
      expect(column()).toEqual([
        ["See your Team's Findings", null],
        ["Link your laptop (optional)", "step"],
      ]);
      await userEvent.click(columnStep("See your Team's Findings"));
      expect(cardSays()).toEqual({ ...STEP_ONE, kicker: "Step 1 of 2 · waiting", links });
      expect(notYetLine()).toBe(line);
      expect(findingsButton()).toHaveClass("secondary");
      expect(hidePath()).toBeVisible();
      expect(screen.queryByRole("list", { name: "Where to go next" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Hide this" })).not.toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "What Warden collects about you" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    },
  );

  it("tells a Lead in a Team with no Repos that its Findings show once an Admin has chosen them and a Scan has run, with no Scan now link", async () => {
    renderMe("lead", noScan);
    await firstDay();
    await userEvent.click(columnStep("See your Team's Findings"));

    expect(notYetLine()).toBe(LEAD_NO_REPOS);
    expect(cardSays().links).toEqual(STEP_ONE.links);
  });

  // #1533: a Scan alone doesn't do step 1; opening the Team's Findings does.
  it.each(["member", "lead"] as const)(
    "opens a %s's path at step 1 once the Team has a Scan, its primary button to Findings and no waiting line, until they open Findings",
    async (role) => {
      renderMe(role, scannedUnseen);
      await firstDay();

      expect(column()).toEqual([
        ["See your Team's Findings", "step"],
        ["Link your laptop (optional)", null],
      ]);
      expect(cardSays()).toEqual(STEP_ONE);
      expect(notYetLine()).toBeUndefined();
      expect(findingsButton()).toHaveClass("primary");
      expect(screen.queryByRole("heading", { name: "You're set up" })).not.toBeInTheDocument();
    },
  );

  it("opens a Member's path at step 2 in a Team with a Scan whose Findings they opened, step 1 marked done, the Link form in its card and no button", async () => {
    renderMe("member");
    await firstDay();

    expect(column()).toEqual([
      ["See your Team's Findings (done)", null],
      ["Link your laptop (optional)", "step"],
    ]);
    expect(
      [...screen.getByRole("list", { name: "Your steps" }).querySelectorAll(".step-mark")].map(
        (mark) => mark.getAttribute("data-mark"),
      ),
    ).toEqual(["✓", "2"]);
    expect(cardSays()).toEqual({
      kicker: "Step 2 of 2 · optional",
      title: "Link your laptop",
      why: LINK_WHY,
      get: "What you'll get: Your Agent sessions on this page, each with anything Warden flagged in it.",
      links: [],
    });
    const card = within(stepCard());
    expect(card.getByRole("textbox", { name: "Your laptop user name" })).toBeVisible();
    expect(card.getByRole("form", { name: "Link your laptop" })).toBeInTheDocument();
    expect(card.getByText("How do I find it?")).toBeInTheDocument();

    await userEvent.click(columnStep("See your Team's Findings"));
    expect(cardSays()).toEqual({
      ...STEP_ONE,
      kicker: "Step 1 of 2 · done",
      get: "Done.",
    });
    expect(screen.queryByText(BEFORE_SCAN)).not.toBeInTheDocument();
  });

  it("gives step 1 a closed What does this mean? saying the Scan uses rules, not an AI model, changes nothing, and only the Team sees the Findings", async () => {
    renderMe("member", scannedUnseen);
    await firstDay();

    const summary = within(stepCard()).getByText("What does this mean?");
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    await userEvent.click(summary);
    expect(details).toHaveAttribute("open");
    expect(
      within(details).getByText(
        "Warden checks with rules, not an AI model. It changes nothing in your Repos. Only your Team sees the Findings.",
      ),
    ).toBeVisible();
  });

  it("gives step 2 a closed What does this mean? holding what Warden collects about you, at the Team's tier in Setup's words", async () => {
    renderMe("member");
    await firstDay();

    const summary = within(stepCard()).getByText("What does this mean?");
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    const lines = within(details)
      .getAllByRole("listitem", { hidden: true })
      .map((item) => item.textContent);
    expect(lines).toEqual([
      "When the agent hook is on, it sends what your coding agent does, at your Team's Privacy tier: Details: adds commands, file paths and URLs",
      "Warden redacts what arrives, whatever the tier.",
      "Your laptop user name is never stored. Warden keeps a pseudonym made from it, and other people in your Team see only the pseudonym.",
      "A flag on a session means your agent's setup didn't cover something, not that you did wrong.",
    ]);
    await userEvent.click(summary);
    expect(
      within(details).getByRole("list", { name: "What Warden collects about you" }),
    ).toBeVisible();
  });

  it("marks step 2 done once the person links in its card, the linked line in the form's place, with no reload", async () => {
    await linkAda({ claimPseudonym: () => json(201, LINK) });

    expect(await within(stepCard()).findByText(/^Linked on /)).toHaveTextContent(
      "the pseudonym ab12cd34",
    );
    expect(column()).toEqual([
      ["See your Team's Findings (done)", null],
      ["Link your laptop (optional) (done)", "step"],
    ]);
    expect(cardSays().kicker).toBe("Step 2 of 2 · done");
    expect(cardSays().get).toBe("Done.");
    expect(callsTo("/api/me/first-day")).toHaveLength(1);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  it("keeps a Link under way across a move to step 1 and back: a second press sends nothing, and its refusal and an opened How do I find it? stay (#1378 review)", async () => {
    const late = deferred<Response>();
    await linkAda({ claimPseudonym: () => late.promise });
    await userEvent.click(screen.getByText("How do I find it?"));

    await userEvent.click(screen.getByRole("button", { name: /Previous step/ }));
    expect(cardSays().title).toBe("See your Team's Findings");
    await userEvent.click(screen.getByRole("button", { name: /Next step/ }));
    expect(cardSays().title).toBe("Link your laptop");
    expect(linkButton()).toHaveAttribute("aria-busy", "true");
    await userEvent.click(linkButton());
    late.resolve(
      json(409, { error: "You've already linked another user name", code: "already_linked" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You've already linked another user name.",
    );
    expect(userNameField()).toHaveValue("ada");
    expect(findItSteps()).toBeVisible();
    expect(callsTo("/api/me/pseudonym").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it("opens with step 2 done for a person linked already, even before the Team's first Scan, at step 1", async () => {
    renderMe("member", { ...noScan, pseudonymLink: () => json(200, { link: LINK }) });
    await firstDay();

    expect(column()).toEqual([
      ["See your Team's Findings", "step"],
      ["Link your laptop (optional) (done)", null],
    ]);
  });

  it("holds the Connect step's commands in step 2's card for a person with a Laptop profile, in the form's place", async () => {
    renderMe("member", { myLaptopProfile: () => json(200, { hasLaptopProfile: true }) });
    await firstDay();

    const card = within(stepCard());
    expect(await card.findByText("guard-local login --team org_a")).toBeInTheDocument();
    expect(card.getByRole("heading", { name: "Connect your laptop" })).toBeInTheDocument();
    expect(card.queryByRole("textbox", { name: "Your laptop user name" })).not.toBeInTheDocument();
  });

  it("keeps Ask Warden waiting while a Member's path shows, and gives it back once the first day is hidden", async () => {
    const props = renderMe("member", {
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });
    await firstDay();
    expect(props.panel.setOwnChat).toHaveBeenLastCalledWith(true);

    await userEvent.click(hidePath());
    await screen.findByRole("button", { name: "Show your first day again" });

    expect(props.panel.setOwnChat).toHaveBeenLastCalledWith(false);
  });

  it("says it's loading until the shell's start read answers", async () => {
    const start = deferred<Response>();
    renderMe("member", { firstDayStart: () => start.promise });

    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
    await yourSessions();
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    start.resolve(json(200, { ...START, scanRun: true }));

    await firstDay();
    expect(cardSays().title).toBe("See your Team's Findings");
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
  });

  it("takes a Member's path's start from the shell, reading none of its own", async () => {
    serve({
      me: meIn("org_a", "member"),
      firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
      pseudonymLink: () => json(200, { link: null }),
      myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
      mySessions: () => json(200, NOT_LINKED),
    });
    render(
      <MePage
        getToken={vi.fn(async () => "session-token" as string | null)}
        me={{ userId: "user_1", team: "org_a", role: "member", level: "quick" }}
        onSessionEnded={vi.fn()}
        refreshMe={vi.fn()}
        panel={{ setContext: vi.fn(), open: vi.fn(), uncover: vi.fn(), setOwnChat: vi.fn() }}
        firstDayStart={{ ...HEADER_NOTHING_STARTED, scanRun: true }}
      />,
    );

    await firstDay();
    expect(cardSays().title).toBe("See your Team's Findings");
    expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
  });

  describe("opened at /me#connect-laptop", () => {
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

    it.each<[string, boolean]>([
      ["without a Laptop profile", false],
      ["with a Laptop profile", true],
    ])(
      "shows a Member's step 2 %s, before they've opened the Team's Findings, and brings its card into view, the page's one #connect-laptop",
      async (_, hasLaptopProfile) => {
        renderMe("member", {
          ...scannedUnseen,
          myLaptopProfile: () => json(200, { hasLaptopProfile }),
        });
        await firstDay();
        await yourSessions();

        expect(cardSays().title).toBe("Link your laptop");
        await vi.waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
        expect(scrolled.mock.contexts[0]).toBe(stepCard());
        expect(document.querySelectorAll("#connect-laptop")).toHaveLength(1);
        expect(stepCard()).toHaveAttribute("id", "connect-laptop");
        // Step 1 is still where the path is: the card offers Back to it.
        expect(screen.getByRole("button", { name: "Back to step 1" })).toBeVisible();
      },
    );
  });

  describe("moved to /me#connect-laptop while Me is open", () => {
    const scrolled = vi.fn<(this: Element, options?: ScrollIntoViewOptions) => void>();
    beforeEach(() => {
      scrolled.mockReset();
      Element.prototype.scrollIntoView = scrolled;
    });
    afterEach(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
      window.history.replaceState(null, "", "/");
    });

    it("moves a Member's path from step 1 to step 2 and brings its card into view (#1378 review)", async () => {
      renderMe("member", scannedUnseen);
      await firstDay();
      await yourSessions();
      expect(cardSays().title).toBe("See your Team's Findings");

      act(() => {
        window.history.replaceState(null, "", "/me#connect-laptop");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });

      expect(cardSays().title).toBe("Link your laptop");
      expect(stepCard()).toHaveAttribute("id", "connect-laptop");
      expect(scrolled).toHaveBeenCalled();
      expect(scrolled.mock.contexts.at(-1)).toBe(stepCard());
    });
  });
});

// Spec #1275, story 12 (#1391): once the path is done, a card under the step card says what's next, by Role. The
// Admin's whole card, at three widths, is e2e/me.spec.ts's.
describe("You're set up (#1391)", () => {
  const ADMIN_DONE = startOf({
    githubConnected: true,
    reposChosen: true,
    scanRun: true,
    invited: true,
  });
  const setUp = () => screen.queryByRole("region", { name: "You're set up" });
  /** Each Next item in the card: its link's words and href, and the muted line after it. */
  const nextItems = (card: HTMLElement) =>
    within(within(card).getByRole("list", { name: "Next, you could…" }))
      .getAllByRole("listitem")
      .map((item) => {
        const [link] = within(item).getAllByRole("link");
        return [
          link!.textContent,
          link!.getAttribute("href"),
          item.querySelector(".muted")?.textContent,
        ];
      });

  it("gives an Admin whose four steps are Done the five Next items under the step card, the Fix PRs item's What does this mean? closed", async () => {
    renderMe("admin", { firstDayStart: ADMIN_DONE });
    const section = await firstDay();
    const card = within(section).getByRole("region", { name: "You're set up" });

    expect(within(card).getByRole("heading", { level: 3 })).toHaveTextContent("You're set up");
    expect(nextItems(card)).toEqual([
      [
        "Let Warden open Fix PRs",
        "/setup#setup-write",
        "Give Warden write access, and it opens a pull request for the Findings it can fix.",
      ],
      [
        "Turn on the agent hook",
        "/setup#setup-hook",
        "See what your coding agents do, and catch risky sessions.",
      ],
      [
        "Install Guard Local",
        "/setup#setup-laptop-profiles",
        "Check each tool call your agents make on your Team's laptops, before it runs.",
      ],
      [
        "Patch: add a Product",
        "/products",
        "Know when software you ship has a known vulnerability.",
      ],
      [
        "Vouch: turn on a Catalogue",
        "/setup#setup-catalogues",
        "See how ready you are for an audit, like TISAX or ISO 27001.",
      ],
    ]);
    const means = within(card).getByText("What does this mean?").closest("details")!;
    expect(means).not.toHaveAttribute("open");
    expect(means).toHaveClass("path-means");
    expect(
      within(means).getByText(
        "A separate app with write access. It only opens a branch and a pull request for a Finding it can fix. Nothing reaches your default branch until you merge it.",
      ),
    ).not.toBeVisible();
    // The step card stays as it is, and the card sits under it, above I know my way around.
    expect(stepCard()).toHaveAccessibleName("Invite your Team");
    expect(before(stepCard(), card)).toBe(true);
    expect(before(card, hidePath())).toBe(true);
  });

  // A Lead's and a Member's path is done once the Team has run a Scan (renderMe's start): step 2 is optional.
  it("gives a Lead whose path is done See the Overview alone", async () => {
    renderMe("lead");
    const card = await screen.findByRole("region", { name: "You're set up" });

    expect(nextItems(card)).toEqual([
      [
        "See the Overview",
        "/overview",
        "Where your Team is, and whether you're ready for an audit.",
      ],
    ]);
  });

  it("gives a Member whose path is done its one line, with no list", async () => {
    renderMe("member");
    const card = await screen.findByRole("region", { name: "You're set up" });

    expect(
      within(card).getByText(
        "Your Team's Findings and your sessions are here whenever you need them.",
      ),
    ).toBeVisible();
    expect(within(card).queryByRole("list")).not.toBeInTheDocument();
    expect(within(card).queryByRole("link")).not.toBeInTheDocument();
  });

  it.each<[string, Role, Routes]>([
    [
      "an Admin with steps left",
      "admin",
      { firstDayStart: startOf({ githubConnected: true, reposChosen: true, scanRun: true }) },
    ],
    ["a Lead before the Team's first Scan", "lead", { firstDayStart: startOf({}) }],
    ["a Member before the Team's first Scan", "member", { firstDayStart: startOf({}) }],
    [
      "a Member linked before the Team's first Scan",
      "member",
      { pseudonymLink: () => json(200, { link: LINK }), firstDayStart: startOf({}) },
    ],
  ])(
    "shows no You're set up for %s, whose path has a required step left",
    async (_, role, routes) => {
      renderMe(role, routes);
      await firstDay();
      await yourSessions();

      expect(setUp()).not.toBeInTheDocument();
    },
  );
});

// #1399: an Admin's Your modules arrives above Your sessions once its read answers, so the sections under it wait for
// that read on Findings' bound (READ_WAIT_MS), and nothing moves when it lands inside it. Past the bound they show, and
// Your modules still arrives. Where the heading sits, before and after, is e2e/me.spec.ts's. Only the timeouts are
// fake, so the reads answer at once and the test holds the Overview and moves the clock.
describe("the sections under Your modules wait for its read (#1399)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());

  const yourModules = () => screen.queryByRole("region", { name: "Your modules" });
  const sessionsShown = () => screen.queryByRole("region", { name: "Your sessions" });
  /** The Admin's link card under Your sessions, once the first day is hidden with no link. */
  const linkCard = () => screen.queryByRole("heading", { level: 3, name: "Link your laptop" });

  const DONE_PATH = startOf({
    githubConnected: true,
    reposChosen: true,
    scanRun: true,
    invited: true,
  });
  const cases = [
    ["an Admin whose path is done", { firstDayStart: DONE_PATH }, false],
    [
      "an Admin whose first day is hidden",
      {
        firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
        firstDayStart: startOf({ githubConnected: true }),
      },
      true,
    ],
  ] as const;

  it.each(cases)(
    "for %s, shows Your sessions at the bound when the Overview is later, and Your modules once it answers",
    async (_, routes, hidden) => {
      const held = deferred<Response>();
      renderMe("admin", { ...routes, overview: () => held.promise });
      await answersRead();
      expect(callsTo("/api/overview")).toHaveLength(1);
      expect(sessionsShown()).not.toBeInTheDocument();
      expect(linkCard()).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS - 1));
      expect(sessionsShown()).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(sessionsShown()).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: "Your sessions" })).toBeVisible();
      if (hidden) expect(linkCard()).toBeVisible();
      expect(yourModules()).not.toBeInTheDocument();

      held.resolve(await NOTHING_STARTED_ROUTES.overview!());
      await answersRead();

      const block = yourModules();
      expect(block).toBeInTheDocument();
      expect(before(block!, sessionsShown()!)).toBe(true);
    },
  );

  it.each(cases)(
    "for %s, shows Your sessions with Your modules when the Overview answers inside the bound",
    async (_, routes) => {
      const held = deferred<Response>();
      renderMe("admin", { ...routes, overview: () => held.promise });
      await answersRead();
      expect(sessionsShown()).not.toBeInTheDocument();

      held.resolve(await NOTHING_STARTED_ROUTES.overview!());
      await answersRead();

      expect(yourModules()).toBeInTheDocument();
      expect(sessionsShown()).toBeInTheDocument();
    },
  );

  it.each<[string, Role]>([
    ["a Member", "member"],
    ["an Admin on her path's first step, with no Your modules", "admin"],
  ])("doesn't hold Your sessions for %s, whatever the Overview does", async (_, role) => {
    renderMe(role, { overview: () => deferred<Response>().promise });
    await answersRead();

    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
    expect(sessionsShown()).toBeInTheDocument();
    expect(yourModules()).not.toBeInTheDocument();
  });

  // The wait holds the sections only until they first show on this page load, as Findings' does: once Your sessions has
  // shown, Your modules coming in later (her path turns done, or she hides her first day) lands above it, one move, and
  // never hides it again, so focus inside it stays (#1399 review). Hiding the first day moves focus to Show your first
  // day again itself (#945), so only a path turning done keeps it in Your sessions.
  const AT_INVITE = { githubConnected: true, reposChosen: true, scanRun: true };
  it.each([
    [
      "her path turns done",
      (shell: ReturnType<typeof renderAdminOnShell>) =>
        act(() => shell.giveStart({ ...AT_INVITE, invited: true })),
      true,
    ],
    ["she hides her first day", () => act(() => hidePath().click()), false],
  ])(
    "keeps Your sessions shown when %s after it showed, while the Overview is held",
    async (_, change, focusStays) => {
      const held = deferred<Response>();
      const shell = renderAdminOnShell({
        shown: true,
        routes: {
          // Read by Your modules once the first day is hidden; the shell's start is given below.
          firstDayStart: startOf(AT_INVITE),
          overview: () => held.promise,
          mySessions: () =>
            json(200, linkedWith([mySession(SESSION)], [onSession(FINDING_ID, SESSION)])),
        },
      });
      shell.giveStart(AT_INVITE);
      await answersRead();
      expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
      const opened = screen.getByRole("button", { name: /The agent sent a secret/ });
      act(() => opened.focus());

      await change(shell);
      await answersRead();
      expect(callsTo("/api/overview")).toHaveLength(1);
      expect(sessionsShown()).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: "Your sessions" })).toBeVisible();
      expect(opened).toBeVisible();
      if (focusStays) expect(opened).toHaveFocus();

      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));
      expect(sessionsShown()).toBeInTheDocument();

      held.resolve(await NOTHING_STARTED_ROUTES.overview!());
      await answersRead();
      const block = yourModules();
      expect(block).toBeInTheDocument();
      expect(before(block!, sessionsShown()!)).toBe(true);
    },
  );

  // The page's read can answer before the path's start (#1399 verify). Until the start says whether her path is done,
  // and so whether Your modules shows under it, the sections under the path wait too, on the same bound, counted from
  // when they first waited, so they're never held longer than READ_WAIT_MS in all. Her Connect card is held with them.
  const connectCard = () =>
    screen.queryByRole("heading", { level: 3, name: "Connect your laptop" });
  const DONE = { ...AT_INVITE, invited: true };
  /** Org_a's Admin with a Laptop profile, her first day shown, the Overview held; the shell's start is given later. */
  const startLater = (held: Promise<Response>) =>
    renderAdminOnShell({
      shown: true,
      routes: {
        overview: () => held,
        myLaptopProfile: () => json(200, { hasLaptopProfile: true }),
      },
    });
  const START_AFTER_MS = 300;

  it("for an Admin whose path turns out done, holds Your sessions and her Connect card from the page's read until Your modules arrives inside the bound", async () => {
    const held = deferred<Response>();
    const shell = startLater(held.promise);
    await answersRead();
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();
    expect(sessionsShown()).not.toBeInTheDocument();
    expect(connectCard()).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(START_AFTER_MS));
    act(() => shell.giveStart(DONE));
    await answersRead();
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    expect(callsTo("/api/overview")).toHaveLength(1);
    expect(sessionsShown()).not.toBeInTheDocument();
    expect(connectCard()).not.toBeInTheDocument();

    held.resolve(await NOTHING_STARTED_ROUTES.overview!());
    await answersRead();
    const block = yourModules();
    expect(block).toBeInTheDocument();
    expect(sessionsShown()).toBeInTheDocument();
    expect(connectCard()).toBeVisible();
    expect(before(block!, sessionsShown()!)).toBe(true);
  });

  it("for an Admin whose path turns out done, shows Your sessions READ_WAIT_MS after the page's read, however late the start, and Your modules once the Overview answers", async () => {
    const held = deferred<Response>();
    const shell = startLater(held.promise);
    await answersRead();
    await act(() => vi.advanceTimersByTimeAsync(START_AFTER_MS));
    act(() => shell.giveStart(DONE));
    await answersRead();

    await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS - START_AFTER_MS - 1));
    expect(sessionsShown()).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(sessionsShown()).toBeInTheDocument();
    expect(connectCard()).toBeVisible();
    expect(yourModules()).not.toBeInTheDocument();

    held.resolve(await NOTHING_STARTED_ROUTES.overview!());
    await answersRead();
    const block = yourModules();
    expect(block).toBeInTheDocument();
    expect(before(block!, sessionsShown()!)).toBe(true);
  });

  it("for an Admin whose path turns out not done, shows Your sessions as soon as the start answers, with no wait for the Overview", async () => {
    const shell = startLater(deferred<Response>().promise);
    await answersRead();
    expect(sessionsShown()).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(START_AFTER_MS));
    act(() => shell.giveStart(AT_INVITE));
    await answersRead();
    expect(sessionsShown()).toBeInTheDocument();
    expect(connectCard()).toBeVisible();
    expect(yourModules()).not.toBeInTheDocument();
  });
});

describe("the link step", () => {
  it("puts the ways to find the user name behind How do I find it?, under the field: the home folder, a terminal, and why Windows has none", async () => {
    renderMe();
    await firstDay();
    const field = await screen.findByRole("textbox", { name: "Your laptop user name" });
    // The field's own hint is its description, apart from the help under it.
    expect(field).toHaveAccessibleDescription("Your home folder's name on the laptop you code on.");

    expect(findItSteps()).not.toBeVisible();
    expect(field.compareDocumentPosition(findIt())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await userEvent.click(screen.getByText("How do I find it?"));

    expect(findItSteps()).toBeVisible();
    // The hook sends Claude Code's `$USER` (managedSettings' X-Warden-Developer), set on macOS and Linux, not Windows.
    expect(findIt()).toHaveTextContent(
      "The agent hook sends your laptop's USER name, which is also your home folder's name.",
    );
    expect(
      within(findItSteps())
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      "On a Mac: in Finder, choose Go, then Home. The folder that opens has your user name.",
      "On Linux: your home folder is /home/ followed by your user name, as in /home/ada.",
      "In a terminal, on either: type echo $USER and press Enter. It prints your user name.",
    ]);
    expect(within(findIt()).getByText("echo $USER").tagName).toBe("CODE");
    expect(findIt()).toHaveTextContent(
      "On Windows: Windows doesn't set USER, so the hook sends no user name, and there's nothing to link until USER is set on your laptop.",
    );
  });

  it("links the user name as typed, then says when and the pseudonym's first 8 hex digits, with no field", async () => {
    await linkAda({ claimPseudonym: () => json(201, LINK) });

    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === "P" &&
          el.textContent ===
            `Linked on ${dayWords(LINK.linkedAt)}. Your sessions show under the pseudonym ab12cd34.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("ab12cd34").tagName).toBe("CODE");
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link" })).not.toBeInTheDocument();
    const [init] = callsTo("/api/me/pseudonym")
      .filter(([, i]) => i?.method === "PUT")
      .map(([, i]) => i);
    expect(JSON.parse(String(init?.body))).toEqual({ userName: "ada" });
    // The user name is never shown back.
    expect(screen.queryByText(/ada/)).not.toBeInTheDocument();
  });

  const UNVERIFIED =
    "Unverified: you typed this user name in. Logging in with Guard Local verifies it.";

  it("says a typed link is unverified, after the line saying when it was linked (story 7)", async () => {
    renderMe("member", { pseudonymLink: () => json(200, { link: LINK }) });

    const linked = await screen.findByText(
      /^Linked on .*\. Your sessions show under the pseudonym/,
    );
    const unverified = screen.getByText(UNVERIFIED);
    expect(linked.compareDocumentPosition(unverified)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("says nothing about verifying a link a Guard Local login made (story 7)", async () => {
    renderMe("member", { pseudonymLink: () => json(200, { link: { ...LINK, verified: true } }) });

    await screen.findByText(/^Linked on .*\. Your sessions show under the pseudonym/);
    expect(screen.queryByText(/Unverified/)).not.toBeInTheDocument();
  });

  it.each<[string, () => Response, string]>([
    [
      "409 already_linked",
      () => json(409, { error: "You've already linked another user name", code: "already_linked" }),
      "You've already linked another user name.",
    ],
    [
      "409 pseudonym_taken",
      () =>
        json(409, {
          error: "Someone else in your Team has linked that user name",
          code: "pseudonym_taken",
        }),
      "Someone else in your Team has linked that user name.",
    ],
    [
      "400",
      () => json(400, { error: "Send JSON with your laptop's user name as userName" }),
      "Enter your laptop user name. How do I find it? below says where to look.",
    ],
    ["503", () => json(503, { error: "Linking isn't set up here" }), "Linking isn't set up here."],
    ["not answering", () => json(500, {}), "Warden's server isn't answering. Try again."],
    [
      "the Team not opened",
      () => json(409, { error: "x", code: "team_not_opened" }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
  ])("on a %s, says why under the field and keeps what was typed", async (_, answer, words) => {
    await linkAda({ claimPseudonym: answer });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(userNameField()).toHaveValue("ada");
    expect(linkButton()).not.toHaveAttribute("aria-busy");
  });

  it("on a 400, opens How do I find it? under the line that points to it", async () => {
    await linkAda({ claimPseudonym: () => json(400, { error: "x" }) });

    const line = await screen.findByRole("alert");
    expect(findItSteps()).toBeVisible();
    expect(line.compareDocumentPosition(findIt())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("on a home folder path (400 user_name_is_path), keeps the form and asks for only its last part, help open", async () => {
    renderMe("member", {
      claimPseudonym: () =>
        json(400, { error: "Send only your user name", code: "user_name_is_path" }),
    });
    await firstDay();
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "/home/ada",
    );
    await userEvent.click(linkButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter only your user name, the last part of your home folder: for example ada, not /home/ada.",
    );
    expect(userNameField()).toHaveValue("/home/ada");
    expect(linkButton()).not.toHaveAttribute("aria-busy");
    expect(findItSteps()).toBeVisible();
  });

  it("on shell text (400 user_name_is_shell), keeps the form and asks for what echo $USER prints, help open", async () => {
    renderMe("member", {
      claimPseudonym: () =>
        json(400, { error: "Send the user name your shell prints", code: "user_name_is_shell" }),
    });
    await firstDay();
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "$HOME",
    );
    await userEvent.click(linkButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter the name echo $USER prints, not a variable or ~: for example ada, not $USER.",
    );
    expect(userNameField()).toHaveValue("$HOME");
    expect(linkButton()).not.toHaveAttribute("aria-busy");
    expect(findItSteps()).toBeVisible();
  });

  it("on shell text, shows the line's command text in the help's mono code element (#719)", async () => {
    renderMe("member", {
      claimPseudonym: () =>
        json(400, { error: "Send the user name your shell prints", code: "user_name_is_shell" }),
    });
    await firstDay();
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "$HOME",
    );
    await userEvent.click(linkButton());

    const line = await screen.findByRole("alert");
    const helpCommand = within(findIt()).getByText("echo $USER");
    expect(within(line).getByText("echo $USER").tagName).toBe(helpCommand.tagName);
    expect(within(line).getByText("$USER").tagName).toBe(helpCommand.tagName);
    expect(helpCommand.tagName).toBe("CODE");
  });

  it("leaves How do I find it? closed on a refusal that isn't about the name", async () => {
    await linkAda({ claimPseudonym: () => json(500, {}) });

    await screen.findByRole("alert");
    expect(findIt()).not.toHaveAttribute("open");
  });

  it("is busy while it sends, and a second press sends nothing", async () => {
    const late = deferred<Response>();
    await linkAda({ claimPseudonym: () => late.promise });

    expect(linkButton()).toHaveAttribute("aria-busy", "true");
    expect(linkButton()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(linkButton());
    late.resolve(json(201, LINK));

    expect(await screen.findByText(/^Linked on/)).toBeInTheDocument();
    expect(callsTo("/api/me/pseudonym").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it("on a 403, says to choose a Team and asks /api/me again", async () => {
    const props = await linkAda({ claimPseudonym: () => json(403, NO_TEAM) });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(props.refreshMe).toHaveBeenCalled();
  });

  it("once /api/me names another Team, sends no link and says the server isn't answering", async () => {
    let team = "org_a";
    renderMe("member", {
      me: () => meIn(team, "member")(),
      claimPseudonym: () => json(201, LINK),
    });
    await firstDay();
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    team = "org_left";
    await userEvent.click(linkButton());

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering. Try again.",
    );
    expect(callsTo("/api/me/pseudonym").filter(([, i]) => i?.method === "PUT")).toHaveLength(0);
    expect(userNameField()).toHaveValue("ada");
  });
});

describe("hiding the first day", () => {
  it("I know my way around gives way to a Member's Show your first day again, with focus on it; that brings the path back, with focus on its heading", async () => {
    renderMe("member", {
      setFirstDay: (body) =>
        json(200, {
          dismissed: (body as { dismissed: boolean }).dismissed,
          privacyTier: "details",
          place: null,
        }),
    });
    await firstDay();
    await userEvent.click(hidePath());

    const show = await screen.findByRole("button", { name: "Show your first day again" });
    expect(show).toHaveFocus();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    expect(JSON.parse(String(callsTo("/api/me/first-day").at(-1)?.[1]?.body))).toEqual({
      dismissed: true,
    });

    await userEvent.click(show);
    expect(await screen.findByRole("heading", { level: 2, name: "Your first day" })).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Show your first day again" }),
    ).not.toBeInTheDocument();
    expect(column()[1]).toEqual(["Link your laptop (optional)", "step"]);
    expect(JSON.parse(String(callsTo("/api/me/first-day").at(-1)?.[1]?.body))).toEqual({
      dismissed: false,
    });
  });

  // Every Role hides the first-day path with its own button (#1358, #1378).
  it.each<[Role, string]>([
    ["admin", "I know my way around: show every page"],
    ["lead", "I know my way around: show every page"],
    ["member", "I know my way around: show every page"],
  ])(
    "asks /api/me again after a hide and after a show as %s, so the header and the landing at / follow (#945, #1337)",
    async (role, hideButton) => {
      let dismissed = false;
      const props = renderMe(role, {
        setFirstDay: () => {
          dismissed = !dismissed;
          return json(200, { dismissed, privacyTier: "details", place: null });
        },
      });
      await userEvent.click(await screen.findByRole("button", { name: hideButton }));
      await userEvent.click(
        await screen.findByRole("button", { name: "Show your first day again" }),
      );
      await screen.findByRole("button", { name: hideButton });

      expect(props.refreshMe).toHaveBeenCalledTimes(2);
    },
  );

  // #1378 review: the shell reads the start only while /api/me says the first day shows (`readsFirstDayStart`), so Me
  // asks /api/me again when its own read says it shows and /api/me didn't; once each time, and never beside a show's.
  it("asks /api/me again once when only the page's read says a Member's first day shows, and only once after a show", async () => {
    let dismissed = false;
    serve({
      me: meIn("org_a", "member"),
      firstDay: () => json(200, { dismissed, privacyTier: "details", place: null }),
      setFirstDay: (body) => {
        dismissed = (body as { dismissed: boolean }).dismissed;
        return json(200, { dismissed, privacyTier: "details", place: null });
      },
      pseudonymLink: () => json(200, { link: null }),
      myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
      mySessions: () => json(200, NOT_LINKED),
    });
    const props = {
      getToken: vi.fn(async () => "session-token" as string | null),
      me: { userId: "user_1", team: "org_a", role: "member" as const, level: "quick" as const },
      onSessionEnded: vi.fn(),
      refreshMe: vi.fn(),
      panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn(), setOwnChat: vi.fn() },
    };
    // The shell's /api/me said hidden; the page's read says it shows.
    const { rerender } = render(<MePage {...props} readsFirstDayStart={false} />);
    await vi.waitFor(() => expect(props.refreshMe).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();

    // /api/me now says it shows, and the shell gives the start it read.
    rerender(<MePage {...props} readsFirstDayStart firstDayStart={SCANNED} />);
    await firstDay();
    await userEvent.click(hidePath());
    const show = await screen.findByRole("button", { name: "Show your first day again" });
    expect(props.refreshMe).toHaveBeenCalledTimes(2);

    // /api/me says hidden again; a show then asks it once, its own ask.
    rerender(<MePage {...props} readsFirstDayStart={false} />);
    await userEvent.click(show);
    await vi.waitFor(() => expect(props.refreshMe).toHaveBeenCalledTimes(3));
    rerender(<MePage {...props} readsFirstDayStart firstDayStart={SCANNED} />);
    await firstDay();

    expect(props.refreshMe).toHaveBeenCalledTimes(3);
  });

  it("shows only Show your first day again when the server says it's hidden", async () => {
    renderMe("member", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
  });

  it("a hide the server refuses (500) leaves the section showing, and says Warden couldn't save it", async () => {
    renderMe("member", { setFirstDay: () => json(500, { error: "boom" }) });
    await firstDay();
    await userEvent.click(hidePath());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show your first day again" }),
    ).not.toBeInTheDocument();
  });

  it("is busy while a hide sends, and a second press sends nothing", async () => {
    const late = deferred<Response>();
    renderMe("member", { setFirstDay: () => late.promise });
    await firstDay();
    const hide = hidePath();
    await userEvent.click(hide);

    expect(hide).toHaveAttribute("aria-busy", "true");
    await userEvent.click(hide);
    late.resolve(json(200, { dismissed: true, privacyTier: "details", place: null }));

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it.each([
    ["I know my way around: show every page", false],
    ["Show your first day again", true],
  ])("on a 403 from %s, asks /api/me again", async (button, dismissed) => {
    const props = renderMe("member", {
      firstDay: () => json(200, { dismissed, privacyTier: "details", place: null }),
      setFirstDay: () => json(403, NO_TEAM),
    });
    await userEvent.click(await screen.findByRole("button", { name: button }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(props.refreshMe).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: button })).toBeInTheDocument();
  });

  it("once /api/me names another Team, sends no hide and says Warden couldn't save it", async () => {
    let team = "org_a";
    renderMe("member", {
      me: () => meIn(team, "member")(),
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    });
    await firstDay();
    // Your sessions checks the Team too, once the page's read has answered: let it settle in org_a first, or on a slow
    // runner its check sees org_left, gives up first and its own alert is the one found below.
    await within(await yourSessions()).findByText(
      "Link your laptop in Your first day to see your sessions here.",
    );
    team = "org_left";
    await userEvent.click(hidePath());

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(0);
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
  });
});

describe("a Team switch while the page reads", () => {
  it("never shows a first day answered for the Team just left: nothing is read until /api/me names the page's Team", async () => {
    renderMe("member", {
      me: meIn("org_left", "member"),
      firstDay: () => json(200, { dismissed: false, privacyTier: "content", place: null }),
    });

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering",
    );
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
    expect(callsTo("/api/me/pseudonym")).toHaveLength(0);
    expect(screen.queryByText(/Content: adds tool output/)).not.toBeInTheDocument();
  });
});

/**
 * As renderMe as a Member, with /api/me answering whichever Team `at.team` names; the function it returns moves the
 * page to another Team.
 */
function renderSwitchable(routes: Routes) {
  const at = { team: "org_a" };
  serve({
    me: () => meIn(at.team, "member")(),
    firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
    pseudonymLink: () => json(200, { link: null }),
    myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
    mySessions: () => json(200, NOT_LINKED),
    ...routes,
  });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a", role: "member" as const, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn(), setOwnChat: vi.fn() },
  };
  const { rerender } = render(<MePage {...props} firstDayStart={SCANNED} />);
  return (team: string) => {
    at.team = team;
    rerender(<MePage {...props} firstDayStart={SCANNED} me={{ ...props.me, team }} />);
  };
}

describe("a Team switch after a hide", () => {
  it("drops the old Team's refusal line under the new Team's hide button", async () => {
    const switchTo = renderSwitchable({ setFirstDay: () => json(500, { error: "boom" }) });
    await firstDay();
    await userEvent.click(hidePath());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );

    switchTo("org_b");

    await firstDay();
    expect(screen.queryByText("Warden couldn't save that. Try again.")).not.toBeInTheDocument();
  });

  it("an old Team's hide still sending neither shows the new Team's hide button busy nor stops it sending", async () => {
    const late = deferred<Response>();
    const answers = [
      () => late.promise,
      () => json(200, { dismissed: true, privacyTier: "details", place: null }),
    ];
    const switchTo = renderSwitchable({ setFirstDay: () => answers.shift()!() });
    await firstDay();
    await userEvent.click(hidePath());
    await vi.waitFor(() =>
      expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(1),
    );

    switchTo("org_b");
    await firstDay();
    const hide = hidePath();
    expect(hide).not.toHaveAttribute("aria-busy");
    await userEvent.click(hide);

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(2);
    late.resolve(json(500, {}));
  });
});

// Story 8: Your sessions, under the first day.

const SESSION = "5e550000-0000-4000-8000-000000000001";
const OTHER_SESSION = "5e550000-0000-4000-8000-000000000002";
const STARTED = "2026-11-30T09:00:00.000Z";
const ENDED = "2026-11-30T09:42:00.000Z";
const JUDGED = "2026-11-30T09:43:00.000Z";
/** A start the day before: a second session, told apart from the first by when it started. */
const EARLIER = "2026-11-29T15:00:00.000Z";

/** One of the person's sessions, ended and judged as flagged unless `fields` says otherwise. */
const mySession = (session_id: string, fields: Partial<MeSession> = {}): MeSession => ({
  session_id,
  started_at: STARTED,
  ended_at: ENDED,
  judged_at: JUDGED,
  outcome: "flagged",
  ...fields,
});

/** A valid Open Guard Finding on the Agent session `session`. */
const onSession = (id: string, session: string, fields: Partial<Finding> = {}): Finding =>
  finding(id, {
    asset: { kind: "agent_session", ref: session },
    location: { kind: "session" },
    rule_id: "guard/agent-sends-secrets",
    title: "The agent sent a secret to a pastebin",
    evidence: {
      summary: "The agent read .env and posted its key",
      session: {
        events: [{ seq: 1, at: STARTED, name: "PostToolUse", text: "cat .env" }],
        events_read: 2,
        events_hash: `sha256:${"0".repeat(64)}`,
      },
    },
    ...fields,
  });

const FINDING_ID = "f1d00000-0000-4000-8000-000000000001";
const OTHER_FINDING_ID = "f2d00000-0000-4000-8000-000000000002";

const linkedWith = (
  sessions: MeSession[],
  findings: Finding[] = [],
  more = false,
): MeSessionsBody => ({ linked: true, sessions, more, findings });

const yourSessions = () => screen.findByRole("region", { name: "Your sessions" });
/** Each listed session's record, as its term and value pairs. */
const sessionRows = (item: HTMLElement) =>
  Object.fromEntries(
    within(item)
      .getAllByRole("term")
      .map((term) => [term.textContent, term.nextElementSibling?.textContent]),
  );
const lastContext = (panel: ReturnType<typeof renderMe>["panel"]) =>
  panel.setContext.mock.lastCall?.[0] as PanelContext | null | undefined;

/** A judged session's times, as its record says them. */
const JUDGED_TIMES = {
  Started: dayAndTimeWords(STARTED),
  Ended: dayAndTimeWords(ENDED),
  Judged: dayAndTimeWords(JUDGED),
};

describe("Your sessions", () => {
  it.each<[SessionOutcome | null, string, Partial<MeSession>, Record<string, string>]>([
    ["flagged", "Not covered", {}, JUDGED_TIMES],
    ["needs_human_review", "Needs human review", {}, JUDGED_TIMES],
    ["clean", "Nothing flagged", {}, JUDGED_TIMES],
    [
      null,
      "Not judged yet",
      { ended_at: null, judged_at: null },
      { Started: dayAndTimeWords(STARTED), Ended: "Not ended", Judged: "Not judged" },
    ],
  ])(
    "lists a session judged %s as %s, with its started, ended and judged times",
    async (outcome, words, fields, times) => {
      renderMe("member", {
        mySessions: () => json(200, linkedWith([mySession(SESSION, { ...fields, outcome })])),
      });
      const section = within(await yourSessions());

      expect(section.getByRole("heading", { level: 2, name: "Your sessions" })).toBeInTheDocument();
      const list = await section.findByRole("list", { name: "Your sessions" });
      const [item] = within(list).getAllByRole("listitem");
      expect(sessionRows(item!)).toEqual({ ...times, Outcome: words });
      // Each time a <time> with its instant; a time not yet reached is words alone.
      const stamped = Object.entries(times).filter(([, said]) => !said.startsWith("Not "));
      expect(
        within(item!)
          .queryAllByText((_, el) => el?.tagName === "TIME")
          .map((el) => el.getAttribute("datetime")),
      ).toEqual(
        stamped.map(([term]) => ({ Started: STARTED, Ended: ENDED, Judged: JUDGED })[term]),
      );
    },
  );

  it.each<[string, () => Response, string]>([
    ["not answering, with Retry", () => json(500, {}), "Warden's server isn't answering"],
    [
      "too many attempts",
      () => json(429, {}, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
    ["no Team", () => json(403, NO_TEAM), "Choose a Team first, from the switcher above."],
    [
      "the Team not opened",
      () => json(409, { error: "x", code: "team_not_opened" }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
  ])("says a refused read as the page's own read does: %s", async (_, answer, words) => {
    renderMe("member", { mySessions: answer });
    const section = within(await yourSessions());

    expect(await section.findByRole("alert")).toHaveTextContent(words);
    expect(section.queryByText("Loading your sessions…")).not.toBeInTheDocument();
    expect(section.queryByRole("list", { name: "Your sessions" })).not.toBeInTheDocument();
    // The first day still shows above it.
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
  });

  it("asks again on Retry", async () => {
    const answers = [json(500, {}), json(200, linkedWith([mySession(SESSION)]))];
    renderMe("member", { mySessions: () => answers.shift() ?? json(500, {}) });
    const section = within(await yourSessions());
    await userEvent.click(await section.findByRole("button", { name: "Retry" }));

    expect(await section.findByText("Not covered")).toBeInTheDocument();
    expect(callsTo("/api/me/sessions")).toHaveLength(2);
  });

  it("not linked, says where to link; linking in the link step lists the sessions, with no reload", async () => {
    const answers = [json(200, NOT_LINKED), json(200, linkedWith([mySession(SESSION)]))];
    renderMe("member", {
      mySessions: () => answers.shift() ?? json(500, {}),
      claimPseudonym: () => json(201, LINK),
    });
    const section = within(await yourSessions());

    expect(
      await section.findByText("Link your laptop in Your first day to see your sessions here."),
    ).toBeInTheDocument();
    await userEvent.type(userNameField(), "ada");
    await userEvent.click(linkButton());

    // A new link is a new list: the section is asked again, so it is found again.
    const relisted = within(await yourSessions());
    expect(await relisted.findByText("Not covered")).toBeInTheDocument();
    expect(
      relisted.queryByText("Link your laptop in Your first day to see your sessions here."),
    ).not.toBeInTheDocument();
    expect(callsTo("/api/me/sessions")).toHaveLength(2);
  });

  it("not linked with the first day hidden, points to Show your first day again, until it's shown", async () => {
    renderMe("member", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      setFirstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
    });
    const section = within(await yourSessions());

    expect(
      await section.findByText(
        "Show your first day again, then link your laptop there to see your sessions here.",
      ),
    ).toBeInTheDocument();
    expect(section.queryByText(/^Link your laptop in Your first day/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show your first day again" }));
    await firstDay();

    expect(
      section.getByText("Link your laptop in Your first day to see your sessions here."),
    ).toBeInTheDocument();
    expect(section.queryByText(/^Show your first day again, then/)).not.toBeInTheDocument();
  });

  it("linked with none, says they show once the hook sends one", async () => {
    renderMe("member", {
      pseudonymLink: () => json(200, { link: LINK }),
      mySessions: () => json(200, linkedWith([])),
    });

    expect(
      await within(await yourSessions()).findByText(
        "No sessions yet. They show here once the agent hook sends one from your laptop.",
      ),
    ).toBeInTheDocument();
  });

  it("with more than it lists, says it shows the newest 50, under the list", async () => {
    renderMe("member", { mySessions: () => json(200, linkedWith([mySession(SESSION)], [], true)) });
    const section = await yourSessions();
    const line = await within(section).findByText("Your 50 newest sessions.");

    expect(line).toHaveClass("muted");
    const list = within(section).getByRole("list", { name: "Your sessions" });
    expect(list.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is shown with the first day hidden, under Show your first day again, saying nothing of more when the answer has no more", async () => {
    renderMe("member", {
      firstDay: () => json(200, { dismissed: true, privacyTier: "details", place: null }),
      mySessions: () => json(200, linkedWith([mySession(SESSION)])),
    });
    const section = await yourSessions();
    const show = screen.getByRole("button", { name: "Show your first day again" });

    expect(show.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await within(section).findByText("Not covered");
    expect(screen.queryByText("Your 50 newest sessions.")).not.toBeInTheDocument();
  });
});

describe("Your sessions across a Team switch", () => {
  it("never shows sessions answered for the Team just left, though that answer arrives after the switch", async () => {
    const heldBack = deferred<Response>();
    const answers = [
      () => heldBack.promise,
      () => json(200, linkedWith([mySession(OTHER_SESSION, { outcome: "clean" })])),
    ];
    const switchTo = renderSwitchable({
      pseudonymLink: () => json(200, { link: LINK }),
      mySessions: () => answers.shift()!(),
    });
    await vi.waitFor(() => expect(callsTo("/api/me/sessions")).toHaveLength(1));

    switchTo("org_b");
    expect(await within(await yourSessions()).findByText("Nothing flagged")).toBeInTheDocument();
    heldBack.resolve(json(200, linkedWith([mySession(SESSION)], [onSession(FINDING_ID, SESSION)])));

    await act(() => Promise.resolve());
    expect(screen.queryByText("Not covered")).not.toBeInTheDocument();
    expect(screen.queryByText("The agent sent a secret to a pastebin")).not.toBeInTheDocument();
    expect(screen.getByText("Nothing flagged")).toBeInTheDocument();
  });
});

describe("a Finding on your sessions", () => {
  const findingButton = (title: string) => screen.getByRole("button", { name: new RegExp(title) });

  /** Two sessions, one Finding on each; `findings` answers each ask in turn, the last one again. */
  function renderWithFindings(...answers: Finding[][]) {
    let asked = 0;
    return renderMe("member", {
      pseudonymLink: () => json(200, { link: LINK }),
      mySessions: () =>
        json(
          200,
          linkedWith(
            [
              mySession(SESSION),
              mySession(OTHER_SESSION, { outcome: "needs_human_review", started_at: EARLIER }),
            ],
            answers[Math.min(asked++, answers.length - 1)],
          ),
        ),
    });
  }
  const twoFindings = [
    onSession(FINDING_ID, SESSION),
    onSession(OTHER_FINDING_ID, OTHER_SESSION, {
      title: "The agent ran a command nobody reviewed",
      severity: "medium",
    }),
  ];

  it("shows each Finding under the session its asset ref names, in a list named by that session's start, each named by its short id, Severity and title", async () => {
    renderWithFindings(twoFindings);
    const section = within(await yourSessions());
    await section.findByText("Not covered");
    const list = section.getByRole("list", { name: "Your sessions" });
    const items = Array.from(list.children) as HTMLElement[];
    /** The one button in `item`'s Finding list, found by the list's name `name`. */
    const onlyButton = (item: HTMLElement, name: string) =>
      within(within(item).getByRole("list", { name })).getByRole("button");

    const first = onlyButton(
      items[0]!,
      `Findings on your session started ${dayAndTimeWords(STARTED)}`,
    );
    expect(first).toHaveAccessibleName("f1d00000 High The agent sent a secret to a pastebin");
    expect(within(first).getByText("f1d00000").tagName).toBe("CODE");
    expect(within(first).getByText("High")).toHaveClass("sev-pill");
    expect(
      onlyButton(items[1]!, `Findings on your session started ${dayAndTimeWords(EARLIER)}`),
    ).toHaveAccessibleName("f2d00000 Medium The agent ran a command nobody reviewed");
  });

  it("pressing one puts it in the panel's focus, as Me, and opens the panel", async () => {
    const { panel } = renderWithFindings(twoFindings);
    await within(await yourSessions()).findByText("Not covered");
    expect(lastContext(panel)?.focus ?? null).toBeNull();

    await userEvent.click(findingButton("The agent sent a secret"));

    expect(panel.open).toHaveBeenCalledTimes(1);
    expect(lastContext(panel)).toMatchObject({
      view: ["Me"],
      focus: twoFindings[0],
      control: null,
      candidates: [],
      productName: null,
    });
    expect(findingButton("The agent sent a secret")).toHaveAttribute("aria-current", "true");
    expect(findingButton("nobody reviewed")).not.toHaveAttribute("aria-current");
  });

  it("a decision in the card asks again, and the focus follows the Finding in the new answer", async () => {
    const lowered = twoFindings.map((f) =>
      f.id === FINDING_ID ? { ...f, severity: "low" as const } : f,
    );
    const { panel } = renderWithFindings(twoFindings, lowered);
    await within(await yourSessions()).findByText("Not covered");
    await userEvent.click(findingButton("The agent sent a secret"));

    act(() => lastContext(panel)!.onFindingChanged());

    await vi.waitFor(() => expect(callsTo("/api/me/sessions")).toHaveLength(2));
    await vi.waitFor(() => expect(lastContext(panel)?.focus?.severity).toBe("low"));
    expect(lastContext(panel)?.focus?.id).toBe(FINDING_ID);
    expect(findingButton("The agent sent a secret")).toHaveAttribute("aria-current", "true");
  });

  it("a Finding gone says so above the list, uncovers the panel and asks again", async () => {
    const { panel } = renderWithFindings(twoFindings, [twoFindings[1]!]);
    const section = within(await yourSessions());
    await section.findByText("Not covered");
    await userEvent.click(findingButton("The agent sent a secret"));

    act(() => lastContext(panel)!.onFindingGone());

    const notice = section.getByRole("alert");
    expect(notice).toHaveTextContent(FINDING_GONE);
    expect(panel.uncover).toHaveBeenCalledTimes(1);
    expect(panel.uncover.mock.lastCall?.[0]).toEqual({ current: notice });
    const list = section.getByRole("list", { name: "Your sessions" });
    expect(notice.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await vi.waitFor(() => expect(callsTo("/api/me/sessions")).toHaveLength(2));
    await vi.waitFor(() => expect(lastContext(panel)?.focus).toBeNull());
    expect(section.queryByText("The agent sent a secret to a pastebin")).not.toBeInTheDocument();
    expect(section.getByRole("alert")).toHaveTextContent(FINDING_GONE);
  });

  it("pressing another Finding after the notice drops the notice", async () => {
    const { panel } = renderWithFindings(twoFindings, [twoFindings[1]!]);
    const section = within(await yourSessions());
    await section.findByText("Not covered");
    await userEvent.click(findingButton("The agent sent a secret"));
    act(() => lastContext(panel)!.onFindingGone());
    await vi.waitFor(() => expect(callsTo("/api/me/sessions")).toHaveLength(2));

    await userEvent.click(findingButton("nobody reviewed"));

    expect(section.queryByRole("alert")).not.toBeInTheDocument();
    expect(lastContext(panel)?.focus?.id).toBe(OTHER_FINDING_ID);
  });

  it("takes its context with it as the page goes", async () => {
    const { panel, unmount } = renderWithFindings(twoFindings);
    await within(await yourSessions()).findByText("Not covered");
    await userEvent.click(findingButton("The agent sent a secret"));
    panel.setContext.mockClear();

    unmount();

    expect(panel.setContext).toHaveBeenLastCalledWith(null);
  });
});
