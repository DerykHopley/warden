// The app shell's header and its Team: the Team's name from Clerk, the Role from /api/me, and an Organization switch.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { App } from "../src/App.tsx";
import { HEADER_NOTHING_STARTED, type HeaderStart } from "../src/first-day.ts";
import { productsMayHaveChanged } from "../src/products.ts";
import {
  TEAM_NOT_CREATED,
  answerStream,
  callsTo,
  deferred,
  fetchMock,
  json,
  noContent,
  serve,
  type Routes,
} from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";
import { finding } from "./findings-fixture.ts";
import { whenShown } from "./when-shown.ts";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = "sess_1";
  clerk.orgNames = { org_a: "Acme", org_b: "Bluebird" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const header = () => within(screen.getByRole("banner"));
const me = (team: string | null, role: string | null, firstVisit = false, firstDayShown = false) =>
  json(200, {
    userId: "user_1",
    team,
    role,
    level: team === null ? null : "quick",
    firstVisit,
    firstDayShown,
  });

/**
 * The reads of an Admin's Team start on Me, for a Team that has started nothing: the first-day path's (#1358), and Your
 * modules' once the first day is hidden (#945).
 */
const startReads = {
  firstDayStart: () => json(200, HEADER_NOTHING_STARTED),
  installations: () => json(200, { installations: [] }),
  repos: () => json(200, { repos: [] }),
  overview: () => overview("org_a"),
  products: () => json(200, { team: "org_a", products: [] }),
  members: () => json(200, { members: [], notOpened: [] }),
  invitations: () => json(200, { invitations: [] }),
};

/** The Me page's reads (People spec #561): the first day, not hidden, no link yet, and no Laptop profile (#910). */
const meReads = {
  firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
  pseudonymLink: () => json(200, { link: null }),
  myLaptopProfile: () => json(200, { hasLaptopProfile: false }),
};

const overview = (team = "org_a", lastScanAt: string | null = null) =>
  json(200, {
    team,
    level: "quick",
    audit: { answer: "no_catalogue", gaps: 0, waiting: 0, catalogues: [], controls: [] },
    last_scan_at: lastScanAt,
    last_scan_at_by_module: { guard: lastScanAt, patch: null, vouch: null },
    has_findings: false,
    period_days: 30,
    agent_sessions: { hook_active: false, judged: 0, needs_human_review: 0 },
    open_at_start: 0,
    open_now: 0,
    fix_rate: { fixed: 0, of: 0 },
  });

/** The header's page links: the six pages, never "New Team" beside the switcher. */
const headerLinks = () =>
  within(header().getByRole("navigation", { name: "Pages" }))
    .getAllByRole("link")
    .map((link) => [link.textContent, link.getAttribute("href")]);

describe("the landing page by Role", () => {
  it("at /, takes a Member to Findings without a new history entry, with the header's links Findings, Overview, Products, People", async () => {
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member"),
      findings: () => json(200, { team: "org_a", findings: [] }),
    });
    const entries = history.length;
    render(<App />);

    expect(
      await screen.findByText("No Findings yet: they appear after the first Scan or Spot run."),
    ).toBeInTheDocument();
    expect(location.pathname).toBe("/findings");
    expect(history.length).toBe(entries);
    expect(headerLinks()).toEqual([
      ["Findings", "/findings"],
      ["Overview", "/overview"],
      ["Products", "/products"],
      ["People", "/people"],
      ["Setup", "/setup"],
      ["Me", "/me"],
    ]);
    expect(header().getByRole("link", { name: "Findings" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(header().getByRole("link", { name: "Overview" })).not.toHaveAttribute("aria-current");
    expect(header().getByRole("link", { name: "Products" })).not.toHaveAttribute("aria-current");
    expect(header().getByRole("link", { name: "People" })).not.toHaveAttribute("aria-current");
  });

  it("keeps a page the address names: /people stays People", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member"), members: () => json(200, { members: [] }) });
    render(<App />);

    expect(
      await screen.findByText("No one in this Team has opened Warden yet."),
    ).toBeInTheDocument();
    expect(location.pathname).toBe("/people");
    expect(header().getByRole("link", { name: "People" })).toHaveAttribute("aria-current", "page");
  });

  it.each(["lead", "admin"])(
    "at /, takes a %s to Overview without a new history entry, its header link current",
    async (role) => {
      clerk.auth.orgId = "org_a";
      serve({ me: () => me("org_a", role), overview: () => overview() });
      const entries = history.length;
      render(<App />);

      expect(
        await screen.findByText("No Findings yet: the trend starts after the first Scan."),
      ).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeInTheDocument();
      expect(location.pathname).toBe("/overview");
      expect(history.length).toBe(entries);
      expect(headerLinks()).toEqual([
        ["Findings", "/findings"],
        ["Overview", "/overview"],
        ["Products", "/products"],
        ["People", "/people"],
        ["Setup", "/setup"],
        ["Me", "/me"],
      ]);
      expect(header().getByRole("link", { name: "Overview" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      expect(header().getByRole("link", { name: "Findings" })).not.toHaveAttribute("aria-current");
      expect(callsTo("/api/findings")).toHaveLength(0);
    },
  );

  it("at /, shows the shell's waiting line and no page while /api/me hasn't answered", async () => {
    clerk.auth.orgId = "org_a";
    const late = deferred<Response>();
    serve({ me: () => late.promise, findings: () => json(200, { team: "org_a", findings: [] }) });
    render(<App />);

    expect(screen.getByText("Checking your session with Warden's server…")).toBeInTheDocument();
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(1));
    expect(callsTo("/api/findings")).toHaveLength(0);
    expect(location.pathname).toBe("/");

    late.resolve(me("org_a", "member"));
    await vi.waitFor(() => expect(location.pathname).toBe("/findings"));
  });

  // Clerk may have set the session before HandleSSOCallback's navigation ran (spec #845, story 2).
  it.each([
    [
      "a Member",
      false,
      "/findings",
      "No Findings yet: they appear after the first Scan or Spot run.",
    ],
    ["a first visit", true, "/me", "Your first day"],
  ])(
    "signed in at /sso-callback, takes %s to their landing page, as at /, replacing the address",
    async (_who, firstVisit, landing, words) => {
      window.history.replaceState(null, "", "/sso-callback");
      clerk.auth.orgId = "org_a";
      serve({
        // A first visit's first day shows (the server's answer), so the shell reads its start.
        me: () => me("org_a", "member", firstVisit, firstVisit),
        findings: () => json(200, { team: "org_a", findings: [] }),
        firstDayStart: () => json(200, HEADER_NOTHING_STARTED),
        ...meReads,
      });
      const entries = history.length;
      render(<App />);

      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(location.pathname).toBe(landing);
      expect(history.length).toBe(entries);
      expect(screen.queryByText("There's no page here. Choose one above.")).not.toBeInTheDocument();
    },
  );

  // The return path the Discord start kept (#892): Clerk may sign the person in before its navigation runs.
  it("signed in at /sso-callback with /setup/github?installation_id=1 kept, replaces the address with it and shows Connect GitHub", async () => {
    sessionStorage.setItem("warden.returnPath", "/setup/github?installation_id=1");
    window.history.replaceState(null, "", "/sso-callback");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member"),
      repos: () => json(200, { repos: [] }),
      writeGrant: () => json(200, { installations: [] }),
      catalogues: () => json(200, { catalogues: [] }),
    });
    const entries = history.length;
    render(<App />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Connect GitHub" }),
    ).toBeInTheDocument();
    expect(location.pathname + location.search).toBe("/setup/github?installation_id=1");
    expect(history.length).toBe(entries);
    expect(header().getByRole("link", { name: "Setup" })).toHaveAttribute("aria-current", "page");
    expect(sessionStorage.getItem("warden.returnPath")).toBeNull();
  });

  // The address `guard-local login` prints (Guard Local spec #562, story 6) is a signed-out deep link too (#895): a new
  // invitee's first visit comes back to the approval form, not to Me, and types the code their laptop still shows.
  it("signed in at /sso-callback with /device kept, on a first visit, replaces the address with it and shows the approval form, not Me", async () => {
    sessionStorage.setItem("warden.returnPath", "/device");
    window.history.replaceState(null, "", "/sso-callback");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member", true), ...meReads });
    const entries = history.length;
    render(<App />);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Approve a laptop" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
    expect(location.pathname + location.search).toBe("/device");
    expect(history.length).toBe(entries);
    expect(screen.queryByText("Your first day")).not.toBeInTheDocument();
    expect(sessionStorage.getItem("warden.returnPath")).toBeNull();
  });

  // Clerk can come back from Discord straight to the return path, never opening /sso-callback (docs/data.md).
  it("signed in at /people with /people kept, forgets it and stays on People", async () => {
    sessionStorage.setItem("warden.returnPath", "/people");
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member"), members: () => json(200, { members: [] }) });
    render(<App />);

    expect(
      await screen.findByText("No one in this Team has opened Warden yet."),
    ).toBeInTheDocument();
    expect(location.pathname).toBe("/people");
    expect(sessionStorage.getItem("warden.returnPath")).toBeNull();
  });

  // With no landing page to replace it by, the callback's address would stay, and a reload would run the callback again.
  it.each([
    ["no Team", null, () => me(null, null), "Or create your own Team"],
    [
      "a 409",
      "org_a",
      () => json(409, TEAM_NOT_CREATED),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a refused /api/me",
      "org_a",
      () => json(503, { error: "Clerk couldn't be reached; try again" }),
      "Clerk couldn't be reached, so your Team couldn't be opened.",
    ],
  ])(
    "signed in at /sso-callback with %s, replaces the address with / without a new history entry",
    async (_answer, orgId, res, words) => {
      window.history.replaceState(null, "", "/sso-callback");
      clerk.auth.orgId = orgId;
      serve({ me: res });
      const entries = history.length;
      render(<App />);

      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(location.pathname).toBe("/");
      expect(history.length).toBe(entries);
    },
  );

  // The line names the Team switcher and the New Team link beside it, the ways out it gives (#878, #898, #966).
  it("on a 409 team_not_opened, says the Team wasn't set up on Warden beside the New Team link", async () => {
    clerk.auth.orgId = "org_clerk_only";
    serve({ me: () => json(409, TEAM_NOT_CREATED) });
    render(<App />);

    expect(
      await screen.findByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).toBeInTheDocument();
    expect(header().getByText("Clerk organization switcher")).toBeInTheDocument();
    expect(header().getByRole("link", { name: "New Team" })).toHaveAttribute("href", "/teams/new");
    expect(screen.queryByText(/Try again/)).not.toBeInTheDocument();
  });

  it.each([
    ["/setup", "Setup"],
    ["/setup/github", "Connect GitHub"],
    ["/setup/github/callback", "Connect GitHub"],
    ["/setup/github/write", "Grant write access"],
    ["/setup/github/write/callback", "Grant write access"],
  ])("at %s, shows the %s page with the header's Setup link current", async (path, heading) => {
    window.history.replaceState(null, "", path);
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member"),
      repos: () => json(200, { repos: [] }),
      writeGrant: () => json(200, { installations: [] }),
      catalogues: () => json(200, { catalogues: [] }),
    });
    render(<App />);

    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
    expect(location.pathname).toBe(path);
    expect(header().getByRole("link", { name: "Setup" })).toHaveAttribute("aria-current", "page");
    expect(header().getByRole("link", { name: "People" })).not.toHaveAttribute("aria-current");
  });

  it("at /products, shows the Products page, its header link current, and the panel talks about it", async () => {
    window.history.replaceState(null, "", "/products");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member"),
      products: () => json(200, { team: "org_a", products: [] }),
      frameworks: () => json(200, { frameworks: [] }),
    });
    render(<App />);

    expect(await screen.findByText("No Products yet.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Products" })).toBeInTheDocument();
    expect(location.pathname).toBe("/products");
    expect(header().getByRole("link", { name: "Products" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(header().getByRole("link", { name: "People" })).not.toHaveAttribute("aria-current");

    await userEvent.click(screen.getByRole("button", { name: "Ask Warden" }));
    const panel = within(screen.getByRole("complementary", { name: "Ask Warden" }));
    expect(panel.getByText(/^Talking about:/)).toHaveTextContent(/^Talking about: view: Products$/);
  });
});

describe("a person's first visit to a Team (People spec #561, story 6)", () => {
  it.each(["member", "lead", "admin"])(
    "at /, takes a %s on their first visit to Me without a new history entry, its header link current",
    async (role) => {
      clerk.auth.orgId = "org_a";
      // A first visit's first day shows, as the server answers it: no first-day row yet. The shell reads the start only
      // while /api/me says so, and Me's path opens on that read (#1358, #1378).
      serve({ me: () => me("org_a", role, true, true), ...meReads, ...startReads });
      const entries = history.length;
      render(<App />);

      expect(
        await screen.findByRole("heading", { level: 2, name: "Your first day" }),
      ).toBeVisible();
      expect(screen.getByRole("heading", { level: 1, name: "Me" })).toBeInTheDocument();
      expect(location.pathname).toBe("/me");
      expect(history.length).toBe(entries);
      expect(header().getByRole("link", { name: "Me" })).toHaveAttribute("aria-current", "page");
      expect(callsTo("/api/findings")).toHaveLength(0);
      // No Overview page opened first, and an Admin's first-day path reads its start alone, not the Overview (#1358).
      expect(callsTo("/api/overview")).toHaveLength(0);
    },
  );

  it("keeps a first visit opened at /findings on Findings", async () => {
    window.history.replaceState(null, "", "/findings");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member", true),
      findings: () => json(200, { team: "org_a", findings: [] }),
      ...meReads,
    });
    render(<App />);

    expect(
      await screen.findByText("No Findings yet: they appear after the first Scan or Spot run."),
    ).toBeInTheDocument();
    expect(location.pathname).toBe("/findings");
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
  });

  it("on a switch to a Team the person never opened, moves them to Me without a new history entry", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "admin"), members: () => json(200, { members: [] }) });
    const { rerender } = render(<App />);
    await screen.findByText("No one in this Team has opened Warden yet.");
    const entries = history.length;

    clerk.auth.orgId = "org_b";
    serve({
      me: () => me("org_b", "member", true, true),
      members: () => json(200, { members: [] }),
      firstDayStart: () => json(200, HEADER_NOTHING_STARTED),
      ...meReads,
    });
    rerender(<App />);

    expect(await screen.findByRole("heading", { level: 2, name: "Your first day" })).toBeVisible();
    expect(location.pathname).toBe("/me");
    expect(history.length).toBe(entries);
    expect(header().getByText("Bluebird")).toBeInTheDocument();
    expect(header().getByRole("link", { name: "Me" })).toHaveAttribute("aria-current", "page");
  });

  it("on a switch to a Team the person has opened before, keeps the page they were on", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "admin"), members: () => json(200, { members: [] }) });
    const { rerender } = render(<App />);
    await screen.findByText("No one in this Team has opened Warden yet.");

    clerk.auth.orgId = "org_b";
    serve({ me: () => me("org_b", "lead"), members: () => json(200, { members: [] }), ...meReads });
    rerender(<App />);

    expect(await header().findByText("Lead")).toBeInTheDocument();
    await screen.findByText("No one in this Team has opened Warden yet.");
    expect(location.pathname).toBe("/people");
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
  });

  it("a page reload on the first visit's Me page, once Me has loaded, stays on Me", async () => {
    window.history.replaceState(null, "", "/me");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "member", true, true),
      firstDayStart: () => json(200, HEADER_NOTHING_STARTED),
      ...meReads,
    });
    render(<App />);

    expect(await screen.findByRole("heading", { level: 2, name: "Your first day" })).toBeVisible();
    expect(location.pathname).toBe("/me");
  });
});

describe("the header while an Admin's first day shows (#945)", () => {
  const DOCS_BOT = { id: "prod_docs", name: "Docs bot", repo_urls: [], dependencies: [] };
  /** A new Team's Admin: their path is at step 1, Connect GitHub, done on Setup (spec #1275, story 5). */
  const NEW_TEAM = ["Setup", "Me"];
  const EVERY = ["Findings", "Overview", "Products", "People", "Setup", "Me"];
  /** A Member's or a Lead's path before the Team's first Scan: at step 1, See your Team's Findings (#1379). */
  const MEMBER_BEFORE_SCAN = ["Findings", "Me"];
  /** GitHub connected, Repos chosen and a Scan run: the path is at step 4, Invite your Team. */
  const SCANNED = { githubConnected: true, reposChosen: true, scanRun: true };
  const twoMembers = () =>
    json(200, {
      members: [
        { userId: "user_1", role: "admin", joinedAt: "2026-11-20T09:00:00.000Z" },
        { userId: "user_2", role: "member", joinedAt: "2026-11-20T09:00:00.000Z" },
      ],
    });
  /** `GET /api/me/first-day/start`'s answer: every check the start read answers, each false unless given. */
  const started =
    (start: Partial<HeaderStart> = {}) =>
    () =>
      json(200, { ...HEADER_NOTHING_STARTED, ...start });
  /**
   * Opens `path` as `role` in Acme, with the first day showing and a Team that has started nothing, unless `more` says
   * otherwise.
   */
  const openWithFirstDay = (role: "admin" | "lead" | "member", path: string, more: Routes = {}) => {
    window.history.replaceState(null, "", path);
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", role, false, true),
      ...meReads,
      firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: null }),
      installations: () => json(200, { installations: [] }),
      repos: () => json(200, { repos: [] }),
      overview: () => overview(),
      products: () => json(200, { team: "org_a", products: [] }),
      members: twoMembers,
      invitations: () => json(200, { invitations: [] }),
      firstDayStart: started(),
      ...more,
    });
  };

  // The pages the person's path has reached (spec #1275, story 5), from `firstDayPath` over the start read. A Member's
  // and a Lead's path reaches Findings and Me until the Team's first Scan, then is done (#1379).
  it.each([
    ["an Admin who hid it", "admin", false, {}, EVERY],
    ["a new Team's Admin", "admin", true, {}, NEW_TEAM],
    [
      "an Admin whose Team connected GitHub, chose Repos and ran a Scan, but invited no one",
      "admin",
      true,
      { firstDayStart: started(SCANNED) },
      ["Findings", "People", "Setup", "Me"],
    ],
    [
      "an Admin whose path is done",
      "admin",
      true,
      { firstDayStart: started({ ...SCANNED, invited: true }) },
      EVERY,
    ],
    // #1376: a Team already in use (here, a Product) isn't trimmed, though its path is at step 1.
    [
      "an Admin whose Team has a Product",
      "admin",
      true,
      { firstDayStart: started({ productAdded: true }) },
      EVERY,
    ],
    ["a Lead whose first day shows", "lead", true, {}, MEMBER_BEFORE_SCAN],
    [
      "a Lead whose Team has a Scan",
      "lead",
      true,
      { firstDayStart: started({ scanRun: true }) },
      EVERY,
    ],
    ["a Member whose first day shows", "member", true, {}, MEMBER_BEFORE_SCAN],
    [
      "a Member whose Team has a Scan",
      "member",
      true,
      { firstDayStart: started({ scanRun: true }) },
      EVERY,
    ],
    ["a Member who hid it", "member", false, {}, EVERY],
  ] as const)("shows %s the pages their path has reached", async (_, role, shown, more, pages) => {
    window.history.replaceState(null, "", "/me");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", role, false, shown),
      ...meReads,
      firstDay: () => json(200, { dismissed: !shown, privacyTier: "details", place: null }),
      installations: () => json(200, { installations: [] }),
      repos: () => json(200, { repos: [] }),
      overview: () => overview(),
      products: () => json(200, { team: "org_a", products: [] }),
      members: twoMembers,
      invitations: () => json(200, { invitations: [] }),
      firstDayStart: started(),
      ...more,
    });
    render(<App />);

    expect(
      await (shown
        ? screen.findByRole("heading", { level: 2, name: "Your first day" })
        : screen.findByRole("button", { name: "Show your first day again" })),
    ).toBeVisible();
    if (shown) {
      expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).not.toHaveLength(0));
    }
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(pages));
    // Hidden, the header reads no start. Checked for a Member: an Admin's Your modules on Me reads it (#1391), which
    // Me.test.tsx counts.
    if (!shown && role !== "admin") expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
  });

  it.each([
    ["an Admin on Me", "admin", "/me", false],
    ["an Admin off Me", "admin", "/people", true],
    // A Member's and a Lead's first day is the path too (#1378).
    ["a Lead on Me", "lead", "/me", false],
    ["a Member on Me", "member", "/me", false],
    ["a Member off Me", "member", "/people", true],
  ] as const)(
    "while the first day shows, offers %s the Ask Warden panel only away from the first-day path",
    async (_, role, path, offered) => {
      openWithFirstDay(role, path);
      render(<App />);

      expect(
        await header().findByText({ admin: "Admin", lead: "Lead", member: "Member" }[role]),
      ).toBeVisible();
      expect(await screen.findByRole("heading", { level: 1 })).toBeVisible();
      if (offered) {
        expect(await screen.findByRole("button", { name: "Ask Warden" })).toBeVisible();
      } else {
        expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
        expect(screen.queryByRole("button", { name: "Ask Warden" })).toBeNull();
        expect(screen.queryByRole("complementary", { name: "Ask Warden" })).toBeNull();
      }
    },
  );

  it("never shows an Admin on Me the first-day path and the Ask Warden button together, not for one commit (#1010)", async () => {
    openWithFirstDay("admin", "/me");
    const buttonBesidePath = whenShown(
      () => screen.queryByRole("list", { name: "Your steps" }),
      () => screen.queryByRole("button", { name: "Ask Warden" }),
    );
    render(<App />);

    expect(await buttonBesidePath).toBeNull();
  });

  /** An Admin's first-day path on Me, with one Finding in Your sessions; the chat's answers from `chatAnswer`. */
  async function openFirstDayWithSessionFinding(routes: Routes = {}) {
    window.history.replaceState(null, "", "/me");
    clerk.auth.orgId = "org_a";
    const SESSION = "5e550000-0000-4000-8000-000000000001";
    const onSession = finding("f1d00000-0000-4000-8000-000000000001", {
      team: "org_a",
      asset: { kind: "agent_session", ref: SESSION },
      location: { kind: "session" },
      rule_id: "guard/agent-sends-secrets",
      title: "The agent sent a secret to a pastebin",
      evidence: {
        summary: "The agent read .env and posted its key",
        session: {
          events: [{ seq: 1, at: "2026-11-30T09:00:00.000Z", name: "PostToolUse", text: "x" }],
          events_read: 2,
          events_hash: `sha256:${"0".repeat(64)}`,
        },
      },
    });
    serve({
      me: () => me("org_a", "admin", false, true),
      ...meReads,
      ...startReads,
      firstDayStart: started(),
      mySessions: () =>
        json(200, {
          linked: true,
          more: false,
          sessions: [
            {
              session_id: SESSION,
              started_at: "2026-11-30T09:00:00.000Z",
              ended_at: null,
              judged_at: null,
              outcome: null,
            },
          ],
          findings: [onSession],
          hasDevice: true,
        }),
      proposals: () => json(200, { team: "org_a", proposals: [] }),
      ...routes,
    });
    render(<App />);
    expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
  }

  const pressSessionFinding = async () =>
    userEvent.click(await screen.findByRole("button", { name: /The agent sent a secret/ }));

  it("opens the Ask Warden panel on a Finding pressed in Your sessions, beside the first-day path", async () => {
    await openFirstDayWithSessionFinding();

    await pressSessionFinding();

    const panel = await screen.findByRole("complementary", { name: "Ask Warden" });
    expect(within(panel).getAllByText("The agent sent a secret to a pastebin")).not.toEqual([]);
  });

  it("keeps an answer streaming when the Finding's focus is cleared and the panel goes, and shows it whole when it's back", async () => {
    const answer = answerStream();
    const signals: (AbortSignal | undefined)[] = [];
    await openFirstDayWithSessionFinding({
      chatAnswer: (_body, signal) => {
        signals.push(signal);
        return answer.response;
      },
    });
    await pressSessionFinding();
    const panel = () => screen.getByRole("complementary", { name: "Ask Warden" });
    await screen.findByRole("complementary", { name: "Ask Warden" });
    await userEvent.type(
      within(panel()).getByRole("textbox", { name: "Message" }),
      "What is this?",
    );
    await userEvent.click(within(panel()).getByRole("button", { name: "Send" }));
    answer.send({ type: "text", text: "The agent posted " });
    await within(panel()).findByText("The agent posted");

    // The card's ✕ clears the focus: on the first day, the panel waits for a Finding again, so it goes.
    await userEvent.click(within(panel()).getByRole("button", { name: "Clear the focus" }));
    expect(screen.queryByRole("complementary", { name: "Ask Warden" })).toBeNull();
    answer.send({ type: "text", text: "your key to a pastebin." });
    answer.send({ type: "done" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signals[0]?.aborted).toBe(false);

    await pressSessionFinding();
    const reply = await within(
      await screen.findByRole("complementary", { name: "Ask Warden" }),
    ).findByText("The agent posted your key to a pastebin.");
    expect(reply.closest("li")).toHaveAttribute("aria-busy", "false");
    expect(callsTo("/api/chat/answers")).toHaveLength(1);
  });

  it("offers an Admin the Ask Warden panel on Me when Me's read is refused, with no first-day path", async () => {
    window.history.replaceState(null, "", "/me");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "admin", false, true),
      ...meReads,
      firstDay: () => json(500, {}),
      firstDayStart: started(),
    });
    render(<App />);

    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "Ask Warden" })).toBeVisible();
  });

  it("shows only Me while /api/me first answers, then adds the rest", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    const answer = deferred<Response>();
    serve({ me: () => answer.promise, members: twoMembers });
    render(<App />);

    await vi.waitFor(() => expect(callsTo("/api/me")).not.toHaveLength(0));
    expect(headerLinks().map(([label]) => label)).toEqual(["Me"]);
    answer.resolve(me("org_a", "lead"));
    await header().findByText("Lead");
    expect(headerLinks().map(([label]) => label)).toEqual(EVERY);
  });

  it("shows an Admin only Me while the first day's start read answers, then the pages their path has reached", async () => {
    const answer = deferred<Response>();
    openWithFirstDay("admin", "/people", { firstDayStart: () => answer.promise });
    render(<App />);

    await header().findByText("Admin");
    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).not.toHaveLength(0));
    expect(headerLinks().map(([label]) => label)).toEqual(["Me"]);
    answer.resolve(started(SCANNED)());
    await vi.waitFor(() =>
      expect(headerLinks().map(([label]) => label)).toEqual(["Findings", "People", "Setup", "Me"]),
    );
  });

  it("shows a Member only Me while the first day's start read answers, then the pages their path has reached", async () => {
    const answer = deferred<Response>();
    openWithFirstDay("member", "/people", { firstDayStart: () => answer.promise });
    render(<App />);

    await header().findByText("Member");
    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).not.toHaveLength(0));
    expect(headerLinks().map(([label]) => label)).toEqual(["Me"]);
    answer.resolve(started()());
    await vi.waitFor(() =>
      expect(headerLinks().map(([label]) => label)).toEqual(MEMBER_BEFORE_SCAN),
    );
  });

  // Refused, the header shows every page, where nothing started would show only Setup and Me (#1358's verifier); Me's
  // path still opens at step 1 (Me.test.tsx). Which answers count as refused (a 500, an unknown shape, no answer) is
  // first-day.test.ts's (readHeaderStart); here, one of them.
  it("shows an Admin every page when the first day's start read is refused (500)", async () => {
    openWithFirstDay("admin", "/people", { firstDayStart: () => json(500, { error: "boom" }) });
    render(<App />);

    await header().findByText("Admin");
    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
  });

  it("shows an Admin every page when the first day's start read is refused at its Team check", async () => {
    // The shell's /api/me answers; the start read's Team check, the next /api/me, is too many sign-in attempts.
    let meReads = 0;
    openWithFirstDay("admin", "/people", {
      me: () =>
        meReads++ === 0
          ? me("org_a", "admin", false, true)
          : json(429, { error: "too many" }, { "Retry-After": "30" }),
    });
    render(<App />);

    await header().findByText("Admin");
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
  });

  // A Member's header, refused, shows every page too, where nothing started would show only Findings and Me (#1379).
  it("shows a Member every page when the first day's start read is refused (500)", async () => {
    openWithFirstDay("member", "/people", { firstDayStart: () => json(500, { error: "boom" }) });
    render(<App />);

    await header().findByText("Member");
    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
  });

  it("shows a Member every page when the first day's start read is refused at its Team check", async () => {
    // The shell's /api/me answers; the start read's Team check, the next /api/me, is too many sign-in attempts.
    let meReads = 0;
    openWithFirstDay("member", "/people", {
      me: () =>
        meReads++ === 0
          ? me("org_a", "member", false, true)
          : json(429, { error: "too many" }, { "Retry-After": "30" }),
    });
    render(<App />);

    await header().findByText("Member");
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
  });

  // What the header's read asks for is first-day.test.ts's (readHeaderStart); here, only that the shell reads it off Me.
  it("reads the first day's start for the header off Me too", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({
      me: () => me("org_a", "admin", false, true),
      firstDayStart: started(SCANNED),
      members: twoMembers,
    });
    render(<App />);

    expect(await header().findByRole("link", { name: "Findings" })).toBeVisible();
  });

  it("reads the first day's start once on Me: the header and the first-day path take the same answer (#1358)", async () => {
    // A second read would answer nothing started: the path would then open at step 1, and the header lose Findings.
    const answers = [started(SCANNED), started()];
    openWithFirstDay("admin", "/me", { firstDayStart: () => (answers.shift() ?? started())() });
    render(<App />);

    expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
    await vi.waitFor(() =>
      expect(headerLinks().map(([label]) => label)).toEqual(["Findings", "People", "Setup", "Me"]),
    );
    expect(
      within(screen.getByRole("list", { name: "Your steps" })).getByRole("button", {
        name: /^See your Findings/,
      }),
    ).toBeVisible();
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  /** The path's step the card shows: the column's button marked as the card's step. */
  const currentStep = () =>
    within(screen.getByRole("list", { name: "Your steps" }))
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-current") === "step")?.textContent;

  // A Member's first day is the path too (#1378): the shell reads its start, and Me's path opens on that answer.
  it("reads a Member's first day's start once on Me: Me's path opens on it at step 2, and the header shows every page", async () => {
    // A second read would answer nothing started: the header would then lose every page but Findings and Me.
    const answers = [started({ ...SCANNED, findingsSeen: true }), started()];
    openWithFirstDay("member", "/me", { firstDayStart: () => (answers.shift() ?? started())() });
    render(<App />);

    expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
    expect(currentStep()).toBe("Link your laptop (optional)");
    expect(headerLinks().map(([label]) => label)).toEqual(EVERY);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  // Refused reads as nothing started, so step 1 waits on the Team's first Scan and the path opens at step 2 (#1533).
  it("opens a Member's path at step 2 when the first day's start read is refused (500), the header showing every page", async () => {
    openWithFirstDay("member", "/me", { firstDayStart: () => json(500, { error: "boom" }) });
    render(<App />);

    expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
    expect(currentStep()).toBe("Link your laptop (optional)");
    expect(headerLinks().map(([label]) => label)).toEqual(EVERY);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  // #1378 review: another tab showed the first day again, so Me's own read says it shows while this tab's /api/me still
  // says it's hidden, and the shell reads no start. Me asks /api/me again, rather than wait on a start never read.
  it("asks /api/me again when Me's read shows a Member's first day that /api/me said was hidden, and opens the path", async () => {
    let meAnswers = 0;
    openWithFirstDay("member", "/me", {
      me: () => me("org_a", "member", false, meAnswers++ > 0),
      firstDayStart: started({ ...SCANNED, findingsSeen: true }),
    });
    render(<App />);

    expect(await screen.findByRole("list", { name: "Your steps" })).toBeVisible();
    expect(currentStep()).toBe("Link your laptop (optional)");
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  /**
   * Opens Setup as `role` with one Repo whose Scan runs until Setup's second read of the Repos; the start read answers
   * `before` until the Scan has ended, then `after`. Only the timeouts are fake: Setup reads its Repos again 5 s after
   * each answer while a Scan is under way.
   */
  function openSetupWithScanEnding(
    role: "admin" | "lead",
    before: Partial<HeaderStart>,
    after: Partial<HeaderStart>,
  ) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const scan = (state: "running" | "done") => ({
      id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
      module: "guard",
      state,
      assets: [{ kind: "repo", ref: "https://github.com/acme/web" }],
      rules: ["guard/secret-in-repo"],
      queued_at: "2026-11-25T09:00:00.000Z",
      started_at: "2026-11-25T09:00:20.000Z",
      ended_at: state === "done" ? "2026-11-25T09:14:00.000Z" : null,
      progress: { current: null, done: [] },
    });
    const reposWith = (state: "running" | "done") =>
      json(200, {
        repos: [
          {
            asset: { kind: "repo", ref: "https://github.com/acme/web" },
            installation_id: 42,
            listed_at: "2026-11-25T09:00:00.000Z",
            last_scan: scan(state),
          },
        ],
      });
    let scanEnded = false;
    let repoReads = 0;
    openWithFirstDay(role, "/setup", {
      firstDayStart: () => started(scanEnded ? after : before)(),
      githubApp: () => json(200, { slug: "warden-reader", client_id: "Iv23li-client" }),
      installations: () => json(200, { installations: [] }),
      repos: () => {
        repoReads += 1;
        scanEnded = repoReads > 1;
        return reposWith(scanEnded ? "done" : "running");
      },
      writeApp: () => json(200, { slug: "warden-writer", client_id: "Iv23li-writer" }),
      writeGrant: () => json(200, { installations: [] }),
      catalogues: () => json(200, { catalogues: [] }),
      hook: () =>
        json(200, {
          token: null,
          previous_valid_until: null,
          privacy_tier: "details",
          managed_settings: { hooks: {} },
        }),
      laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
    });
    render(<App />);
  }

  it("reads the start again when the Scan on Setup ends, adding Findings and People without a reload (refreshStart)", async () => {
    openSetupWithScanEnding("admin", { githubConnected: true, reposChosen: true }, SCANNED);

    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(5_100));
    await vi.waitFor(() =>
      expect(headerLinks().map(([label]) => label)).toEqual(["Findings", "People", "Setup", "Me"]),
    );
    expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
  });

  // A Lead starts Scans on Setup too (#1379): the Scan's end shows every page, though their path's step 1 waits on them
  // opening the Findings (#1533).
  it("reads a Lead's start again when the Scan on Setup ends, showing every page without a reload (refreshStart)", async () => {
    openSetupWithScanEnding("lead", { scanRun: false }, { scanRun: true });

    await vi.waitFor(() =>
      expect(headerLinks().map(([label]) => label)).toEqual(MEMBER_BEFORE_SCAN),
    );
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(5_100));
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
  });

  it("shows every page without a reload once a Product is saved in a Team that had none (#1376, refreshStart)", async () => {
    let saved = false;
    openWithFirstDay("admin", "/products", {
      firstDayStart: () => started({ productAdded: saved })(),
      products: () => json(200, { team: "org_a", products: saved ? [DOCS_BOT] : [] }),
      frameworks: () => json(200, { frameworks: [] }),
      saveProduct: () => {
        saved = true;
        return json(201, DOCS_BOT);
      },
    });
    render(<App />);

    expect(await screen.findByText("No Products yet.")).toBeVisible();
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    await userEvent.click(screen.getByRole("button", { name: "Add a Product" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Docs bot");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
  });

  it("shows only Setup and Me without a reload once the Team's only Product is deleted (#1380, refreshStart)", async () => {
    let deleted = false;
    openWithFirstDay("admin", "/products", {
      firstDayStart: () => started({ productAdded: !deleted })(),
      products: () => json(200, { team: "org_a", products: deleted ? [] : [DOCS_BOT] }),
      frameworks: () => json(200, { frameworks: [] }),
      members: () =>
        json(200, {
          members: [{ userId: "user_1", role: "admin", joinedAt: "2026-11-20T09:00:00.000Z" }],
        }),
      deleteProduct: () => {
        deleted = true;
        return noContent();
      },
    });
    render(<App />);

    expect(await screen.findByRole("heading", { level: 2, name: "Docs bot" })).toBeVisible();
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    await userEvent.click(screen.getByRole("button", { name: "Delete Docs bot" }));
    await userEvent.click(
      within(screen.getByRole("group", { name: /^Delete Docs bot\?/ })).getByRole("button", {
        name: "Delete",
      }),
    );

    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(2);
  });

  // The header's links load a new page, so the page that forgets a change without a reload is one a Team switch
  // replaced: the shell, always mounted, reads the start again when the forgotten change answers.
  it("shows every page once a Team's first Product saves after a switch to another Team and back (#1380)", async () => {
    const BLUEBIRD = { id: "prod_b", name: "Bluebird", repo_urls: [], dependencies: [] };
    let saved = false;
    const save = deferred<Response>();
    openWithFirstDay("admin", "/products", {
      me: () => me(clerk.auth.orgId, "admin", false, clerk.auth.orgId === "org_a"),
      firstDayStart: () => started({ productAdded: saved })(),
      products: () =>
        clerk.auth.orgId === "org_b"
          ? json(200, { team: "org_b", products: [BLUEBIRD] })
          : json(200, { team: "org_a", products: saved ? [DOCS_BOT] : [] }),
      frameworks: () => json(200, { frameworks: [] }),
      saveProduct: () => save.promise,
    });
    const { rerender } = render(<App />);
    expect(await screen.findByText("No Products yet.")).toBeVisible();
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    await userEvent.click(screen.getByRole("button", { name: "Add a Product" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Docs bot");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(callsTo("/api/products").filter(([, init]) => init?.method === "POST")).toHaveLength(
        1,
      ),
    );

    clerk.auth.orgId = "org_b";
    rerender(<App />);
    await screen.findByRole("heading", { level: 2, name: "Bluebird" });
    clerk.auth.orgId = "org_a";
    rerender(<App />);
    expect(await screen.findByText("No Products yet.")).toBeVisible();
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    const reads = callsTo("/api/me/first-day/start").length;
    saved = true;
    save.resolve(json(201, DOCS_BOT));

    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(EVERY));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(reads + 1);
  });

  it("reads the start again for a forgotten Product change in the Team shown, and not for one in another Team (#1380)", async () => {
    openWithFirstDay("admin", "/people");
    render(<App />);
    await vi.waitFor(() => expect(headerLinks().map(([label]) => label)).toEqual(NEW_TEAM));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);

    act(() => productsMayHaveChanged("org_b"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);

    act(() => productsMayHaveChanged("org_a"));
    await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(2));
  });
});

describe("AppShell", () => {
  it("names the signed-in person by their name in Clerk, not their email (#633)", async () => {
    clerk.auth.orgId = "org_a";
    clerk.user = {
      id: "user_1",
      firstName: "Ada",
      lastName: "Lovelace",
      primaryEmailAddress: { emailAddress: "ada@example.com" },
    };
    serve({ me: () => me("org_a", "admin"), members: () => json(200, { members: [] }) });
    render(<App />);

    expect(await header().findByText("Admin")).toBeInTheDocument();
    expect(header().getByText("Ada Lovelace")).toBeInTheDocument();
    expect(header().queryByText("ada@example.com")).not.toBeInTheDocument();
  });

  it("names the signed-in person by their email when Clerk has no name for them (#633)", async () => {
    clerk.auth.orgId = "org_a";
    clerk.user = {
      id: "user_1",
      firstName: null,
      lastName: null,
      primaryEmailAddress: { emailAddress: "ada@example.com" },
    };
    serve({ me: () => me("org_a", "admin"), members: () => json(200, { members: [] }) });
    render(<App />);

    expect(await header().findByText("Admin")).toBeInTheDocument();
    expect(header().getByText("ada@example.com")).toBeInTheDocument();
  });

  it.each(["/", "/findings"])(
    "with no active Organization at %s, shows Invitations (the switcher) above Or create your own Team and its form, no Role, and still names them beside Sign out (#633)",
    async (path) => {
      window.history.replaceState(null, "", path);
      clerk.user = {
        id: "user_1",
        firstName: "Ada",
        lastName: null,
        primaryEmailAddress: null,
      };
      serve({ me: () => me(null, null) });
      render(<App />);

      const main = within(screen.getByRole("main"));
      const heading = await main.findByRole("heading", { name: "Or create your own Team" });
      const switcher = main.getByText("Clerk organization switcher");
      // Invitations first: the switcher, where Clerk lists them, comes before the heading.
      expect(
        switcher.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(main.getByRole("form", { name: "Name your Team" })).toBeVisible();
      expect(main.getByRole("textbox", { name: "Team name" })).toBeVisible();
      expect(main.getByRole("button", { name: "Create" })).toBeVisible();
      expect(
        screen.queryByText("Create a Team, or choose one you've been invited to"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("There's no page here. Choose one above.")).not.toBeInTheDocument();
      for (const word of ["Member", "Lead", "Admin"]) {
        expect(screen.queryByText(word)).not.toBeInTheDocument();
      }
      expect(callsTo("/api/team/members")).toHaveLength(0);
      expect(callsTo("/api/findings")).toHaveLength(0);
      expect(header().queryByRole("link", { name: "New Team" })).not.toBeInTheDocument();
      expect(header().getByText("Ada")).toBeInTheDocument();
      expect(header().getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    },
  );

  it.each([
    { state: "in a Team, the header's", team: "org_a", role: "admin" },
    { state: "with no Team, the main area's", team: null, role: null },
  ])(
    "$state switcher hides Clerk's Create Team, and keeps hidePersonal",
    async ({ team, role }) => {
      clerk.auth.orgId = team;
      serve({ me: () => me(team, role), members: () => json(200, { members: [] }) });
      window.history.replaceState(null, "", "/people");
      render(<App />);

      await screen.findByText("Clerk organization switcher");
      await vi.waitFor(() => expect(callsTo("/api/me").length).toBeGreaterThan(0));
      expect(clerk.switcherProps.length).toBeGreaterThan(0);
      for (const props of clerk.switcherProps) {
        expect(props).toMatchObject({
          hidePersonal: true,
          appearance: {
            elements: {
              organizationSwitcherPopoverActionButton__createOrganization: { display: "none" },
            },
          },
        });
      }
    },
  );

  it("in a Team, /teams/new shows the form under the usual header, with no page link current", async () => {
    window.history.replaceState(null, "", "/teams/new");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member") });
    render(<App />);

    expect(await screen.findByRole("heading", { level: 1, name: "Name your Team" })).toBeVisible();
    const main = within(screen.getByRole("main"));
    expect(main.getByRole("form", { name: "Name your Team" })).toBeVisible();
    // Their Invitations stay in the header's switcher: the form is alone in the main area.
    expect(main.queryByText("Clerk organization switcher")).not.toBeInTheDocument();
    expect(
      main.queryByRole("heading", { name: "Or create your own Team" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("There's no page here. Choose one above.")).not.toBeInTheDocument();
    expect(await header().findByText("Member")).toBeInTheDocument();
    expect(header().getByText("Acme")).toBeInTheDocument();
    expect(headerLinks()).toHaveLength(6);
    for (const link of within(header().getByRole("navigation", { name: "Pages" })).getAllByRole(
      "link",
    )) {
      expect(link).not.toHaveAttribute("aria-current");
    }
    expect(location.pathname).toBe("/teams/new");
  });

  it.each([{ refusal: "team not opened", res: () => json(409, { error: "Team not opened" }) }])(
    "with an active Organization that has no Team ($refusal), New Team's /teams/new shows the form",
    async ({ res }) => {
      window.history.replaceState(null, "", "/teams/new");
      clerk.auth.orgId = "org_clerk_only";
      serve({ me: res });
      render(<App />);

      expect(await header().findByRole("link", { name: "New Team" })).toHaveAttribute(
        "href",
        "/teams/new",
      );
      const main = within(screen.getByRole("main"));
      expect(await main.findByRole("heading", { level: 1, name: "Name your Team" })).toBeVisible();
      expect(main.getByRole("form", { name: "Name your Team" })).toBeVisible();
      // The header's switcher holds their Invitations, as in a Team.
      expect(main.queryByText("Clerk organization switcher")).not.toBeInTheDocument();
      expect(location.pathname).toBe("/teams/new");
    },
  );

  it("on an Organization switch, asks again for the person's Role and the Team's people", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    const devices = () => json(200, { devices: [] });
    serve({ me: () => me("org_a", "admin"), members: () => json(200, { members: [] }), devices });
    const { rerender } = render(<App />);
    expect(await header().findByText("Admin")).toBeInTheDocument();
    await screen.findByText("No one in this Team has opened Warden yet.");
    // The shell's /api/me, then the Team check before each of People's reads (the people, and an Admin's invitations,
    // laptop links, Laptop profiles and Devices) and before the chat's read of the person's latest conversation.
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(7));
    expect(callsTo("/api/team/members")).toHaveLength(1);

    clerk.auth.orgId = "org_b";
    serve({ me: () => me("org_b", "lead"), members: () => json(200, { members: [] }), devices });
    rerender(<App />);

    expect(await header().findByText("Lead")).toBeInTheDocument();
    expect(header().getByText("Bluebird")).toBeInTheDocument();
    expect(header().queryByText("Admin")).not.toBeInTheDocument();
    await screen.findByText("No one in this Team has opened Warden yet.");
    // Again the shell's /api/me and the Team checks before the people, the Devices and the chat's reads; a Lead's page
    // reads no invitations, links or profiles.
    await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(2));
    expect(callsTo("/api/team/members")).toHaveLength(2);
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(11));
  });

  it("drops a slow answer for the Team the person switched away from", async () => {
    clerk.auth.orgId = "org_a";
    const slowA = deferred<Response>();
    serve({ me: () => slowA.promise, members: () => json(200, { members: [] }) });
    const { rerender } = render(<App />);
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(1));

    clerk.auth.orgId = "org_b";
    const slowB = deferred<Response>();
    serve({ me: () => slowB.promise, members: () => json(200, { members: [] }) });
    rerender(<App />);
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(2));

    slowA.resolve(me("org_a", "admin"));
    // Team A's answer arrives while Team B is active: it never shows, and the header waits for Team B's.
    await new Promise((r) => setTimeout(r, 0));
    expect(header().queryByText("Admin")).not.toBeInTheDocument();
    expect(header().queryByText("Acme")).not.toBeInTheDocument();
    expect(header().getAllByText("…")).toHaveLength(2);

    slowB.resolve(me("org_b", "member"));
    expect(await header().findByText("Member")).toBeInTheDocument();
    expect(header().getByText("Bluebird")).toBeInTheDocument();
    expect(header().queryByText("Admin")).not.toBeInTheDocument();
  });

  it("asks again when the server answers about another Team, and shows the answer about this one", async () => {
    clerk.auth.orgId = "org_b";
    const answers = [me("org_a", "admin"), me("org_b", "lead")];
    serve({
      me: () => answers.shift() ?? me("org_b", "lead"),
      members: () => json(200, { members: [] }),
    });
    render(<App />);

    expect(await header().findByText("Lead", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(header().getByText("Bluebird")).toBeInTheDocument();
    // The shell's two asks, then the Team check before the chat's read of the person's latest conversation.
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(3));
  });

  it("stops asking after three tries about another Team, and offers Retry", async () => {
    clerk.auth.orgId = "org_b";
    serve({ me: () => me("org_a", "admin") });
    render(<App />);

    expect(
      await screen.findByText("Warden's server isn't answering", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(header().queryByText("Admin")).not.toBeInTheDocument();
  });

  it("on /api/me's 503, says Clerk couldn't be reached with Retry, not that Warden's server isn't answering, and Retry asks again (#612)", async () => {
    clerk.auth.orgId = "org_a";
    const answers = [json(503, { error: "Clerk couldn't be reached; try again" })];
    serve({
      me: () => answers.shift() ?? me("org_a", "admin"),
      members: () => json(200, { members: [] }),
    });
    render(<App />);

    expect(
      await screen.findByText("Clerk couldn't be reached, so your Team couldn't be opened."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
    const asked = callsTo("/api/me").length;

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await header().findByText("Admin")).toBeInTheDocument();
    expect(callsTo("/api/me").length).toBeGreaterThan(asked);
  });
});

// The shell shows its waiting line while /api/me answers about the new Team, so a Team switch mounts a fresh page:
// a change sent from the page left behind still reaches the list shown once the person is back on its Team (#307).
describe("a change on Products under way across a Team switch and back", () => {
  const CHAT = { id: "prod_chat", name: "Chat assistant", repo_urls: [], dependencies: [] };
  const DOCS_BOT = { id: "prod_docs", name: "Docs bot", repo_urls: [], dependencies: [] };
  const BLUEBIRD = { id: "prod_b", name: "Bluebird", repo_urls: [], dependencies: [] };

  /**
   * Opens /products as an Admin of Acme, the Team's Products read from `stored` (Bluebird's from its own list), and
   * holds each save and delete until the test answers it.
   */
  async function openProducts(stored: () => unknown[]) {
    window.history.replaceState(null, "", "/products");
    clerk.auth.orgId = "org_a";
    const save = deferred<Response>();
    const remove = deferred<Response>();
    serve({
      me: () => me(clerk.auth.orgId, "admin"),
      products: () =>
        clerk.auth.orgId === "org_b"
          ? json(200, { team: "org_b", products: [BLUEBIRD] })
          : json(200, { team: "org_a", products: stored() }),
      frameworks: () => json(200, { frameworks: [] }),
      saveProduct: () => save.promise,
      deleteProduct: () => remove.promise,
    });
    const { rerender } = render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Chat assistant" });
    /** Switches to Bluebird and back to Acme, each once its list shows. */
    const awayAndBack = async () => {
      clerk.auth.orgId = "org_b";
      rerender(<App />);
      await screen.findByRole("heading", { level: 2, name: "Bluebird" });
      clerk.auth.orgId = "org_a";
      rerender(<App />);
      await screen.findByRole("heading", { level: 2, name: "Chat assistant" });
    };
    return { save, remove, awayAndBack };
  }

  const sent = (method: string) =>
    fetchMock.mock.calls.filter(
      ([input, init]) => String(input).startsWith("/api/products") && init?.method === method,
    );

  it("a save the server stores while the Admin is on another Team shows in the list once they're back", async () => {
    let stored = [CHAT];
    const { save, awayAndBack } = await openProducts(() => stored);
    await userEvent.click(screen.getByRole("button", { name: "Add a Product" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Docs bot");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(sent("POST")).toHaveLength(1));

    await awayAndBack();
    stored = [CHAT, DOCS_BOT];
    save.resolve(json(201, DOCS_BOT));

    expect(await screen.findByRole("heading", { level: 2, name: "Docs bot" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a delete the server makes while the Admin is on another Team leaves the list once they're back", async () => {
    let stored = [CHAT, DOCS_BOT];
    const { remove, awayAndBack } = await openProducts(() => stored);
    await userEvent.click(screen.getByRole("button", { name: "Delete Chat assistant" }));
    const confirm = within(
      screen.getByRole("group", { name: "Delete Chat assistant? Its CVE Findings turn Fixed." }),
    );
    await userEvent.click(confirm.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(sent("DELETE")).toHaveLength(1));

    await awayAndBack();
    stored = [DOCS_BOT];
    remove.resolve(noContent());

    await vi.waitFor(() =>
      expect(screen.queryByRole("heading", { level: 2, name: "Chat assistant" })).toBeNull(),
    );
    expect(screen.getByRole("heading", { level: 2, name: "Docs bot" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

// As for Products (#307): an Admin's Catalogue switch sent from a Setup a Team switch replaced (spec #341, slice 5).
describe("a Catalogue switch on Setup under way across a Team switch", () => {
  const ON_WORDS = "On: Vouch checks 1 Control: 1.3.3.";
  const catalogue = (on: boolean) => ({
    id: "vda-isa-2027.1",
    name: "VDA ISA 2027.1",
    date: "2026-09-30",
    credit: "© 2026 ENX Association.",
    licence: "CC BY-ND 4.0",
    licence_url: "https://creativecommons.org/licenses/by-nd/4.0/",
    on,
    set_by: on ? "user_admin" : null,
    set_at: on ? "2026-11-26T09:14:00.000Z" : null,
    controls: [{ ref: "1.3.3", question: "Is it?", iso_27001: "A.5.1" }],
  });

  /**
   * Opens /setup as an Admin of Acme, with Acme's Catalogue read from `storedOn` and Bluebird's always on, clicks
   * "Turn on" and holds the switch until the test answers it. Counts each Team's reads of the Catalogues.
   */
  async function switchOnAndHold(storedOn: () => boolean) {
    window.history.replaceState(null, "", "/setup");
    clerk.auth.orgId = "org_a";
    const held = deferred<Response>();
    const reads: Record<string, number> = { org_a: 0, org_b: 0 };
    serve({
      me: () => me(clerk.auth.orgId, "admin"),
      githubApp: () => json(200, { slug: "warden-reader", client_id: "Iv23li-client" }),
      installations: () => json(200, { installations: [] }),
      writeApp: () => json(200, { slug: "warden-writer", client_id: "Iv23li-writer" }),
      writeGrant: () => json(200, { installations: [] }),
      repos: () => json(200, { repos: [] }),
      hook: () =>
        json(200, {
          token: null,
          previous_valid_until: null,
          privacy_tier: "details",
          managed_settings: { hooks: {} },
        }),
      laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
      judgeModel: () => json(200, { local_model: null }),
      catalogues: () => {
        const team = clerk.auth.orgId ?? "";
        reads[team] = (reads[team] ?? 0) + 1;
        return json(200, { catalogues: [catalogue(team === "org_b" || storedOn())] });
      },
      switchCatalogue: () => held.promise,
    });
    const { rerender } = render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await vi.waitFor(() => expect(callsTo("/api/vouch/catalogues/vda-isa-2027.1")).toHaveLength(1));
    /** Switches to Bluebird, once Bluebird's Catalogue shows. */
    const away = async () => {
      clerk.auth.orgId = "org_b";
      rerender(<App />);
      await screen.findByText(ON_WORDS);
    };
    /** Switches back to Acme, once its Catalogue shows. */
    const back = async () => {
      clerk.auth.orgId = "org_a";
      rerender(<App />);
      await screen.findByText("Off.");
    };
    return { held, reads, away, back };
  }

  it("never shows on the other Team's Setup, and once it's switched, Acme's Setup reads the Catalogues and /api/me again", async () => {
    let storedOn = false;
    const { held, reads, away, back } = await switchOnAndHold(() => storedOn);

    await away();
    const bluebirds = screen.getByRole("button", { name: "Turn off" });
    expect(bluebirds).toBeEnabled();
    expect(bluebirds).not.toHaveAttribute("aria-busy", "true");
    await back();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
    expect(reads.org_a).toBe(2);
    const meReads = callsTo("/api/me").length;

    storedOn = true;
    held.resolve(json(200, catalogue(true)));

    expect(await screen.findByText(ON_WORDS)).toBeInTheDocument();
    expect(reads.org_a).toBe(3);
    // The switch can change the Team's Level (#374): the header reads it again though the page that sent it is gone. The
    // Catalogues read again asks /api/me first too, as every Setup read does (#820).
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(meReads + 2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("answered while the other Team's Setup shows, causes no read of the Catalogues there", async () => {
    let storedOn = false;
    const { held, reads, away } = await switchOnAndHold(() => storedOn);

    await away();
    storedOn = true;
    held.resolve(json(200, catalogue(true)));
    // Let the dropped answer land and any read it might start go out.
    await held.promise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reads.org_b).toBe(1);
    expect(screen.getByText(ON_WORDS)).toBeInTheDocument();
  });
});

describe("Feedback in the shell (#1712)", () => {
  const onePiece = () =>
    json(200, {
      feedback: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          text: "The Findings page is clear.",
          page: "/findings",
          sentAt: "2026-12-15T10:00:00.000Z",
          contactOk: false,
          email: null,
          deletedAccount: false,
        },
      ],
    });

  /** The buttons in the window's bottom-right dock, in their order there. */
  const dockButtons = () =>
    Array.from(document.querySelectorAll(".ask-warden-dock button"), (button) =>
      button.textContent?.trim(),
    );

  it("in a Team, the Feedback button sits in the dock just before the Ask Warden button, with no page footer", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member"), members: () => json(200, { members: [] }) });
    render(<App />);

    expect(await screen.findByRole("button", { name: "Ask Warden" })).toBeVisible();
    expect(dockButtons()).toEqual(["Feedback", "Ask Warden"]);
    expect(screen.queryByRole("contentinfo")).toBeNull();
    // Outside the page's main area, so a page change never takes it away.
    expect(within(screen.getByRole("main")).queryByRole("button", { name: "Feedback" })).toBeNull();
  });

  // Where the Ask Warden button doesn't show (no Team, Name your Team, an address Warden doesn't have), the Feedback
  // button takes its place alone, so every signed-in page has it.
  it.each([
    { state: "with no Team", team: null, role: null, path: "/" },
    { state: "on Name your Team", team: "org_a", role: "member", path: "/teams/new" },
    { state: "at an address Warden doesn't have", team: "org_a", role: "member", path: "/nowhere" },
  ])("$state, the Feedback button sits alone in the dock", async ({ team, role, path }) => {
    window.history.replaceState(null, "", path);
    clerk.auth.orgId = team;
    serve({ me: () => me(team, role) });
    render(<App />);

    await vi.waitFor(() => expect(callsTo("/api/me").length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(dockButtons()).toEqual(["Feedback"]));
    expect(screen.getByRole("button", { name: "Feedback" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Ask Warden" })).toBeNull();
  });

  it("keeps an open Feedback form, with its text, when the Ask Warden panel opens and closes", async () => {
    window.history.replaceState(null, "", "/people");
    clerk.auth.orgId = "org_a";
    serve({ me: () => me("org_a", "member"), members: () => json(200, { members: [] }) });
    render(<App />);
    const user = userEvent.setup();
    const askWarden = await screen.findByRole("button", { name: "Ask Warden" });

    await user.click(screen.getByRole("button", { name: "Feedback" }));
    await user.type(screen.getByRole("textbox", { name: "Your Feedback" }), "Half written.");
    await user.click(askWarden);
    await user.click(
      within(screen.getByRole("complementary", { name: "Ask Warden" })).getByRole("button", {
        name: "Close Ask Warden",
      }),
    );

    expect(screen.getByRole("textbox", { name: "Your Feedback" })).toHaveValue("Half written.");
    expect(dockButtons()).toEqual(["Feedback", "Send", "Cancel", "Ask Warden"]);
  });

  it.each([
    { state: "with no Team", team: null, role: null },
    { state: "in a Team", team: "org_a", role: "admin" },
  ])(
    "$state, /feedback opened directly shows an Operator the Feedback page",
    async ({ team, role }) => {
      window.history.replaceState(null, "", "/feedback");
      clerk.auth.orgId = team;
      serve({ me: () => me(team, role), feedback: onePiece });
      render(<App />);

      const main = within(screen.getByRole("main"));
      expect(await main.findByRole("heading", { level: 1, name: "Feedback" })).toBeVisible();
      expect(main.getByText("The Findings page is clear.")).toBeVisible();
      expect(main.queryByRole("form", { name: "Name your Team" })).toBeNull();
      expect(screen.queryByText("There's no page here. Choose one above.")).toBeNull();
      expect(location.pathname).toBe("/feedback");
    },
  );

  it("with an active Organization that has no Team (a 409), /feedback shows an Operator the Feedback page", async () => {
    window.history.replaceState(null, "", "/feedback");
    clerk.auth.orgId = "org_clerk_only";
    serve({ me: () => json(409, TEAM_NOT_CREATED), feedback: onePiece });
    render(<App />);

    const main = within(screen.getByRole("main"));
    expect(await main.findByRole("heading", { level: 1, name: "Feedback" })).toBeVisible();
    expect(main.getByText("The Findings page is clear.")).toBeVisible();
    expect(location.pathname).toBe("/feedback");
  });

  // The page hands a 404 back to the shell, which shows what it shows at any address Warden doesn't have.
  it.each([
    {
      state: "in a Team",
      team: "org_a",
      role: "admin",
      unknown: (main: ReturnType<typeof within>) =>
        main.findByText("There's no page here. Choose one above."),
    },
    {
      state: "with no Team",
      team: null,
      role: null,
      unknown: (main: ReturnType<typeof within>) =>
        main.findByRole("form", { name: "Name your Team" }),
    },
  ])(
    "$state, to anyone but an Operator, /feedback shows what an unknown address shows",
    async ({ team, role, unknown }) => {
      window.history.replaceState(null, "", "/feedback");
      clerk.auth.orgId = team;
      serve({ me: () => me(team, role), feedback: () => json(404, { error: "Not found" }) });
      render(<App />);

      const main = within(screen.getByRole("main"));
      expect(await unknown(main)).toBeVisible();
      await vi.waitFor(() => expect(callsTo("/api/feedback")).toHaveLength(1));
      // Nothing of the Feedback page; with no Team, Delete my account's own words name the person's Feedback (#1725).
      const deleteAccount = main.queryByRole("region", { name: "Delete my account" });
      expect(main.queryAllByText(/Feedback/).filter((el) => !deleteAccount?.contains(el))).toEqual(
        [],
      );
      expect(main.queryByRole("heading", { name: "Feedback" })).toBeNull();
    },
  );
});
