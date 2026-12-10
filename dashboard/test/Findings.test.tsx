// The Findings page (story 9): the summary line, the top 5, the table and its filters in the URL, selecting a Finding,
// and each answer GET /api/findings can get. It renders FindingsPage alone with spy props, Warden's server faked; where
// focus goes as the gone notice closes the Ask Warden panel (#491) renders the whole App, Clerk faked. The counts and
// orders themselves are tested below the page, in findings.test.ts.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Finding, FirstDayStartBody, Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { App } from "../src/App.tsx";
import { READ_WAIT_MS } from "../src/bounded-wait.ts";
import { FINDING_GONE } from "../src/decisions.ts";
import { FindingsPage } from "../src/Findings.tsx";
import type { PanelContext } from "../src/panel.ts";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";
import { answersRead } from "./fake-timeouts.ts";
import { demoFindings, finding, ID, PRODUCT_ID, SHOP_WEB, TEAM } from "./findings-fixture.ts";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const answer = (findings: Finding[] = demoFindings, team = TEAM) => json(200, { team, findings });

/**
 * Opens `url`, then renders FindingsPage for a person of `role` with GET /api/findings answering `list` unless `routes`
 * says otherwise.
 */
function open(
  url = "/findings",
  list: Finding[] = demoFindings,
  routes: Routes = {},
  role: Role = "member",
) {
  window.history.replaceState(null, "", url);
  serve({ findings: () => answer(list), ...routes });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: TEAM, role, level: "quick" as const, firstVisit: false },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  render(<FindingsPage {...props} />);
  return props;
}

/** The context the page last gave the fake panel: null once the page has unmounted, undefined before it set one. */
const lastContext = (panel: ReturnType<typeof open>["panel"]) =>
  panel.setContext.mock.lastCall?.[0] as PanelContext | null | undefined;

const address = () => location.pathname + location.search;
const cards = () => within(screen.getByRole("list", { name: "Start here" })).getAllByRole("button");
const table = () => screen.getByRole("table", { name: "All Findings" });
/** The table's body rows, each as its cells' text. */
const rows = () =>
  within(table())
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    );
const tab = (group: string, name: string) =>
  within(screen.getByRole("group", { name: group })).getByRole("button", { name });
/** The button in a row's title cell. */
const rowButton = (title: string) =>
  within(table()).getByRole("button", { name: new RegExp(`^${title.replace(".", "\\.")}`) });
const cardOf = (title: string) => {
  const card = cards().find((c) => within(c).queryByText(title) !== null);
  if (card === undefined) throw new Error(`no card for ${title}`);
  return card;
};
const current = () =>
  screen.queryAllByRole("button").filter((b) => b.getAttribute("aria-current") === "true");
/** Waits long enough for an answer the page asked for to be read and rendered, or for a call it made to be seen. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
/** Fakes only the timeouts for the rest of the test, so the reads still answer at once and the test moves the clock. */
function fakeTimeouts() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
/** A GET /api/guard/coverage that never answers. */
const coverageNeverAnswers = () => new Promise<Response>(() => {});

describe("the summary line and the top 5", () => {
  it("shows each card's rank, Severity word, title, evidence summary, and Asset ref and kind", async () => {
    open();
    await screen.findByRole("table");
    expect(cards()).toHaveLength(5);
    const card = within(cardOf("The agent printed a secret to the terminal"));
    expect(card.getByText("5")).toBeInTheDocument();
    expect(card.getByText("High")).toHaveClass("sev-pill");
    expect(
      card.getByText("The agent ran cat .env and its output held the Stripe key"),
    ).toBeInTheDocument();
    expect(card.getByText("session-demo-7f3a")).toBeInTheDocument();
    expect(card.getByText("Agent session")).toBeInTheDocument();
  });

  it("doesn't change when a filter changes", async () => {
    open();
    await screen.findByRole("table");
    const before = cards().map((card) => card.textContent);

    await userEvent.click(tab("Status", "Fixed"));
    await userEvent.click(tab("Severity", "Low"));

    expect(cards().map((card) => card.textContent)).toEqual(before);
  });

  const noRepos = { repos: () => json(200, { repos: [] }) };

  it("with no Findings and no linked repos, shows an Admin the summary line and the line to Setup only", async () => {
    open("/findings", [], noRepos, "admin");
    const summary = await screen.findByText(
      "No Findings yet: they appear after the first Scan or Spot run.",
    );
    const setup = await screen.findByText(/^Connect GitHub on/);

    expect(setup).toHaveTextContent(/^Connect GitHub on Setup to run the first Scan\.$/);
    expect(within(setup).getByRole("link", { name: "Setup" })).toHaveAttribute("href", "/setup");
    expect(summary.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Start here" })).not.toBeInTheDocument();
  });

  it.each(["lead", "member"] as const)(
    "with no Findings and no linked repos, tells a %s an Admin connects GitHub, with no link",
    async (role) => {
      open("/findings", [], noRepos, role);

      expect(
        await screen.findByText("An Admin connects GitHub on Setup to run the first Scan."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Setup" })).not.toBeInTheDocument();
    },
  );

  it.each(["admin", "member"] as const)(
    "with no Findings but linked repos, has no line to Setup (%s)",
    async (role) => {
      open(
        "/findings",
        [],
        {
          repos: () =>
            json(200, {
              repos: [
                {
                  asset: { kind: "repo", ref: "https://github.com/acme/web" },
                  installation_id: 42,
                  listed_at: "2026-11-25T09:00:00.000Z",
                  last_scan: null,
                },
              ],
            }),
        },
        role,
      );
      await screen.findByText("No Findings yet: they appear after the first Scan or Spot run.");

      await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(1));
      // The repos' answer is read and rendered before the line is looked for: the call alone proves nothing.
      await settle();
      // Any case: an Admin's line starts "Connect GitHub on".
      expect(screen.queryByText(/connects? GitHub on/i)).not.toBeInTheDocument();
    },
  );

  it("with Findings, has no Connect GitHub line", async () => {
    open("/findings", demoFindings, noRepos);
    await screen.findByRole("table");
    expect(screen.queryByText(/connects? GitHub on/)).not.toBeInTheDocument();
  });
});

/** GET /api/repos' body for a Team with one linked repo. */
const LINKED = {
  repos: [
    {
      asset: { kind: "repo", ref: "https://github.com/acme/web" },
      installation_id: 42,
      listed_at: "2026-11-25T09:00:00.000Z",
      last_scan: null,
    },
  ],
};

describe("the Scan now line (#342)", () => {
  const scanNow = () => screen.queryByRole("link", { name: "Scan now" });
  const linkedRepos = { repos: () => json(200, LINKED) };

  /** Waits for the one GET /api/repos, then for its answer to be read and rendered: the call alone proves nothing. */
  const reposAnswered = async () => {
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(1));
    await settle();
  };

  it.each(["lead", "admin"] as const)(
    "with Findings and linked repos, shows a %s 'Scan now on Setup.' under the summary line, linking to Setup's repos, once the repos answer",
    async (role) => {
      open("/findings", demoFindings, linkedRepos, role);
      const summary = await screen.findByRole("heading", { level: 1 });
      const link = await screen.findByRole("link", { name: "Scan now" });

      expect(link).toHaveAttribute("href", "/setup#setup-repos");
      const line = link.closest("p");
      expect(line).toHaveTextContent(/^Scan now on Setup\.$/);
      expect(line).toHaveClass("setup-line");
      expect(summary.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(callsTo("/api/repos")).toHaveLength(1);
    },
  );

  it.each(["lead", "admin"] as const)(
    "with Findings and no linked repos, shows a %s no Scan now line: Setup has nothing to Scan (#349)",
    async (role) => {
      open("/findings", demoFindings, { repos: () => json(200, { repos: [] }) }, role);
      await screen.findByRole("table");
      // The repos' answer is read and rendered before the line is looked for; the call is checked after, so a page that
      // shows the line without asking fails on the line.
      await settle();

      expect(scanNow()).not.toBeInTheDocument();
      expect(screen.queryByText(/Scan now/)).not.toBeInTheDocument();
      expect(callsTo("/api/repos")).toHaveLength(1);
    },
  );

  it("with Findings, shows the table and summary but no Scan now while the repos haven't answered", async () => {
    // The page waits for the repos at most READ_WAIT_MS (#1297): the clock is moved past it, not waited out.
    fakeTimeouts();
    const held = deferred<Response>();
    open("/findings", demoFindings, { repos: () => held.promise }, "admin");
    await answersRead();
    await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(callsTo("/api/repos")).toHaveLength(1);
    expect(scanNow()).not.toBeInTheDocument();
  });

  it.each([
    ["a 403", () => json(403, { error: "no team" })],
    ["a 409", () => json(409, { error: "team not opened" })],
    ["a body that doesn't parse", () => json(200, { repos: "not a list" })],
  ])(
    "with Findings, shows no Scan now and no notice when the repos answer %s",
    async (_, repos) => {
      open("/findings", demoFindings, { repos }, "admin");
      await screen.findByRole("table");
      await reposAnswered();

      expect(scanNow()).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("with Findings, shows a Member no Scan now, and doesn't ask for the repos", async () => {
    open("/findings", demoFindings, linkedRepos, "member");
    await screen.findByRole("table");
    // Long enough for a call the page made to be seen.
    await settle();
    expect(screen.queryByText(/Scan now/)).not.toBeInTheDocument();
    expect(callsTo("/api/repos")).toEqual([]);
  });

  it.each(["lead", "admin"] as const)(
    "with no Findings but linked repos, shows a %s the Scan now line once the repos answer",
    async (role) => {
      open("/findings", [], linkedRepos, role);
      expect(await screen.findByRole("link", { name: "Scan now" })).toHaveAttribute(
        "href",
        "/setup#setup-repos",
      );
    },
  );

  it("with no Findings but linked repos, shows a Member no Scan now", async () => {
    open("/findings", [], linkedRepos, "member");
    await vi.waitFor(() => expect(callsTo("/api/repos")).toHaveLength(1));
    // The repos' answer is read and rendered before the link is looked for: the call alone proves nothing.
    await settle();
    expect(scanNow()).not.toBeInTheDocument();
  });

  it.each(["lead", "admin"] as const)(
    "with no Findings and no linked repos, shows a %s no Scan now: Setup has nothing to Scan",
    async (role) => {
      open("/findings", [], { repos: () => json(200, { repos: [] }) }, role);
      // Any Role: an Admin's line starts "Connect GitHub on", its "Setup" a link.
      await screen.findByText(/connects? GitHub on/i);
      expect(scanNow()).not.toBeInTheDocument();
    },
  );
});

// The repos line joins the page's coverage wait, on the same bound (#1297): the page shows once the repos answer, so the
// line never lands above Start here later. Only the timeouts are fake, so the test holds each read and moves the wait.
describe("the repos line and the page's wait (#1297)", () => {
  beforeEach(fakeTimeouts);

  /** The line under the summary, read as one paragraph whatever links it holds. */
  const lineSaying = (words: string) =>
    screen.queryByText((_, element) => element?.tagName === "P" && element.textContent === words);

  const cases = [
    [
      "an Admin with no Findings",
      "admin",
      [],
      { repos: [] },
      "Connect GitHub on Setup to run the first Scan.",
    ],
    ["a Lead with Findings", "lead", demoFindings, LINKED, "Scan now on Setup."],
    [
      "a Member with no Findings",
      "member",
      [],
      { repos: [] },
      "An Admin connects GitHub on Setup to run the first Scan.",
    ],
  ] as const;

  it.each(cases)(
    "for %s, keeps loading until the repos answer, then shows the line with the summary",
    async (_, role, list, body, line) => {
      const held = deferred<Response>();
      open("/findings", [...list], { repos: () => held.promise }, role);
      await answersRead();
      expect(callsTo("/api/repos")).toHaveLength(1);
      expect(screen.getByText("Loading Findings…")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();

      held.resolve(json(200, body));
      await answersRead();

      const summary = screen.getByRole("heading", { level: 1 });
      const shown = lineSaying(line);
      expect(shown).toBeInTheDocument();
      expect(
        summary.compareDocumentPosition(shown!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.queryByText("Loading Findings…")).not.toBeInTheDocument();
    },
  );

  it.each(cases)(
    "for %s, shows the page with no line once the wait runs out, and no line comes with a later answer",
    async (_, role, list, body, line) => {
      const held = deferred<Response>();
      open("/findings", [...list], { repos: () => held.promise }, role);
      await answersRead();
      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));

      expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
      expect(screen.queryByText("Loading Findings…")).not.toBeInTheDocument();
      expect(lineSaying(line)).not.toBeInTheDocument();

      held.resolve(json(200, body));
      await answersRead();

      expect(lineSaying(line)).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    },
  );

  it("doesn't wait on the repos for a Member with Findings, who reads none", async () => {
    open("/findings", demoFindings, { repos: () => deferred<Response>().promise }, "member");
    await answersRead();

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(callsTo("/api/repos")).toEqual([]);
  });
});

describe("What Warden checked (spec #1275, story 10)", () => {
  const SHOP = { kind: "repo", ref: "https://github.com/acme/shop-web" };
  /** The demo seed's last Guard Scan: one Repo, three Rules, each found there. */
  const DEMO_SCAN = {
    id: "scan-1",
    started_at: "2026-12-08T09:00:00.000Z",
    repos: [SHOP],
    rules: [
      {
        rule_id: "guard/secret-in-repo",
        topic: "secrets",
        title: "A secret is committed to the repo",
        found: [SHOP],
        passed: [],
        not_checked: [],
      },
      {
        rule_id: "guard/blanket-bash-allow",
        topic: "agent_permissions",
        title: "A broad Bash allow gets round the agent's deny rules",
        found: [SHOP],
        passed: [],
        not_checked: [],
      },
      {
        rule_id: "guard/agent-can-read-env",
        topic: "agent_permissions",
        title: "The agent can read .env files",
        found: [SHOP],
        passed: [],
        not_checked: [],
      },
    ],
  };
  /** The same Scan, had it found nothing. */
  const CLEAN_SCAN = {
    ...DEMO_SCAN,
    rules: DEMO_SCAN.rules.map((rule) => ({ ...rule, found: [], passed: [SHOP] })),
  };
  const coverage =
    (last_scan: unknown, team = TEAM) =>
    () =>
      json(200, { team, last_scan });
  const block = () => screen.queryByRole("region", { name: "What Warden checked" });
  /** Waits for `count` GET /api/guard/coverage calls, then for the last answer to be read and rendered. */
  const coverageAnswered = async (count = 1) => {
    await vi.waitFor(() => expect(callsTo("/api/guard/coverage")).toHaveLength(count), {
      timeout: 3000,
    });
    await settle();
  };
  /** The page as it reads with the demo Findings, whatever the block does. */
  const expectRestOfPage = () => {
    expect(
      screen.getByRole("heading", { level: 1, name: "7 open Findings, 2 Critical" }),
    ).toBeInTheDocument();
    expect(cards()).toHaveLength(5);
    expect(rows()).toHaveLength(7);
  };

  it("asks for the coverage beside the Findings list, and shows the block with the list, never above it later", async () => {
    const list = deferred<Response>();
    const late = deferred<Response>();
    open("/findings", demoFindings, {
      findings: () => list.promise,
      guardCoverage: () => late.promise,
    });
    // Both reads start at once: the coverage doesn't wait for the list.
    await vi.waitFor(() => expect(callsTo("/api/guard/coverage")).toHaveLength(1));
    expect(callsTo("/api/findings")).toHaveLength(1);

    // The list answers first: the page keeps loading rather than show Start here, which the block would push down.
    list.resolve(answer());
    await settle();
    expect(screen.getByText("Loading Findings…")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2, name: "Start here" })).not.toBeInTheDocument();

    late.resolve(coverage(DEMO_SCAN)());
    const region = await screen.findByRole("region", { name: "What Warden checked" });
    const summary = screen.getByRole("heading", { level: 1 });
    const startHere = screen.getByRole("heading", { level: 2, name: "Start here" });
    expect(summary.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      region.compareDocumentPosition(startHere) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  // The page waits for the coverage read at most READ_WAIT_MS after the list answers (#1293): only the timeouts are
  // fake, so the reads' answers still arrive at once, and the wait moves only when the test moves it.
  describe("a coverage read slower than the wait (#1293)", () => {
    beforeEach(fakeTimeouts);

    it("shows the summary, Start here and the table, with no block, alert or Retry, once the wait runs out", async () => {
      open("/findings", demoFindings, { guardCoverage: coverageNeverAnswers });
      await answersRead();
      expect(screen.getByText("Loading Findings…")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));

      expectRestOfPage();
      expect(screen.queryByText("Loading Findings…")).not.toBeInTheDocument();
      expect(block()).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    });

    it("shows no block for an answer that comes after the wait, so Start here stays where it was", async () => {
      const late = deferred<Response>();
      open("/findings", demoFindings, { guardCoverage: () => late.promise });
      await answersRead();
      await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));
      const startHere = screen.getByRole("heading", { level: 2, name: "Start here" });

      late.resolve(coverage(DEMO_SCAN)());
      await answersRead();

      expect(block()).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: "Start here" })).toBe(startHere);
      expectRestOfPage();
    });
  });

  it("shows no block before the first Guard Scan, and the summary, Start here and the table still show", async () => {
    open("/findings", demoFindings, { guardCoverage: coverage(null) });
    await screen.findByRole("table");
    await coverageAnswered();

    expect(block()).not.toBeInTheDocument();
    expect(screen.queryByText(/^Last Scan:/)).not.toBeInTheDocument();
    expectRestOfPage();
  });

  it.each<[string, () => Response]>([
    ["a 500", () => json(500, { error: "Internal Server Error" })],
    ["a body that doesn't parse", () => json(200, { team: TEAM, last_scan: { id: "scan-1" } })],
  ])(
    "shows no block when the coverage read answers %s, and the rest of the page is unchanged",
    async (_, guardCoverage) => {
      open("/findings", demoFindings, { guardCoverage });
      await screen.findByRole("table");
      await coverageAnswered();

      expect(block()).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expectRestOfPage();
    },
  );

  it("shows no block for an answer about another Team", async () => {
    open("/findings", demoFindings, { guardCoverage: coverage(DEMO_SCAN, "org_b") });
    await screen.findByRole("table");
    // Asked again three times, as every read on the page is, then counted as not answering.
    await coverageAnswered(4);

    expect(block()).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expectRestOfPage();
  });

  it("ends the session when the coverage read answers 401", async () => {
    const { onSessionEnded } = open("/findings", demoFindings, {
      guardCoverage: () => json(401, { error: "Unauthorized" }),
    });
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });

  it("shows a Team with no Findings, whose last Guard Scan found nothing, the block with 0 found something", async () => {
    open("/findings", [], {
      guardCoverage: coverage(CLEAN_SCAN),
      repos: () => json(200, { repos: [] }),
    });
    const region = await screen.findByRole("region", { name: "What Warden checked" });

    // The four cells (spec #1448, story 8), each a name over its figure, then the Scan's line under them.
    const cells = region.querySelectorAll("dl > div");
    expect(
      [...cells].map((cell) => [
        cell.querySelector("dt")?.textContent,
        cell.querySelector("dd")?.textContent,
      ]),
    ).toEqual([
      ["Repos", "1"],
      ["Rules", "3"],
      ["Passed", "3"],
      ["Found something", "0"],
    ]);
    expect(
      within(region).getByText("Last Scan: 1 Repo, 3 Rules in secrets and agent permissions."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("No Findings yet: they appear after the first Scan or Spot run."),
    ).toBeInTheDocument();
  });

  it("opens the Rules by topic with Show the Rules by topic, which becomes Hide the Rules, aria-expanded following it", async () => {
    open("/findings", demoFindings, { guardCoverage: coverage(DEMO_SCAN) });
    const region = await screen.findByRole("region", { name: "What Warden checked" });
    const toggle = within(region).getByRole("button", { name: "Show the Rules by topic" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveClass("secondary");
    expect(within(region).queryByRole("list")).not.toBeInTheDocument();

    await userEvent.click(toggle);

    expect(toggle).toHaveAccessibleName("Hide the Rules");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      within(region)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Secrets", "Agent permissions"]);
    const secrets = within(region).getByRole("list", { name: "Secrets" });
    expect(
      within(secrets)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["A secret is committed to the repo: found on https://github.com/acme/shop-web"]);
    expect(
      within(within(region).getByRole("list", { name: "Agent permissions" })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(2);

    await userEvent.click(toggle);

    expect(toggle).toHaveAccessibleName("Show the Rules by topic");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(region).queryByRole("list")).not.toBeInTheDocument();
  });
});

describe("the Level line", () => {
  it("reads Level: Quick · see the journey above the summary line, from /api/me's answer, with no call of its own", async () => {
    open();
    await screen.findByRole("table");
    const line = screen.getByText(/^Level:/);

    expect(line).toHaveTextContent(/^Level: Quick · see the journey$/);
    expect(line).toHaveClass("level-line");
    expect(within(line).getByRole("link", { name: "see the journey" })).toHaveAttribute(
      "href",
      "/overview#journey",
    );
    const summary = screen.getByRole("heading", { level: 1 });
    expect(line.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(callsTo("/api/overview")).toEqual([]);
  });
});

describe("the table", () => {
  it("lists the view's Findings with the Severity, Finding (title and Rule id), Asset and Status columns", async () => {
    open();
    await screen.findByRole("table");
    expect(
      within(table())
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual(["Severity", "Finding", "Asset", "Status"]);
    expect(rows()).toHaveLength(7);
    expect(rows()[0]).toEqual([
      "Critical",
      "A live Stripe secret key is committedguard/secret-in-repo · 3f2a1b9c",
      "https://github.com/acme/shop-webRepo",
      "Open",
    ]);
  });

  it("shows the Unconfirmed fix flag beside a Fixed Finding's Status", async () => {
    open("/findings?status=fixed");
    await screen.findByRole("table");
    expect(rows().map((cells) => cells[3])).toEqual(["FixedUnconfirmed fix", "Fixed"]);
  });

  it("says Nothing matches this view. when no Finding matches", async () => {
    open("/findings?status=accepted&severity=critical");
    await screen.findByRole("table");
    expect(rows()).toEqual([["Nothing matches this view."]]);
  });
});

describe("the filter tabs", () => {
  it("offers each group's choices, the defaults chosen", async () => {
    open();
    await screen.findByRole("table");
    const names = (group: string) =>
      within(screen.getByRole("group", { name: group }))
        .getAllByRole("button")
        .map((b) => `${b.textContent}${b.getAttribute("aria-pressed") === "true" ? "*" : ""}`);
    expect(names("Status")).toEqual([
      "Open*",
      "Accepted",
      "Fixed",
      "False positive",
      "Every status",
    ]);
    expect(names("Severity")).toEqual(["Any severity*", "Critical", "High", "Medium", "Low"]);
    expect(names("Module")).toEqual(["Any module*", "Guard", "Patch", "Vouch"]);
  });

  it("swaps the table and pushes the URL at once, and shows the new view path at the right", async () => {
    open();
    await screen.findByRole("table");
    const entries = history.length;

    await userEvent.click(tab("Severity", "High"));

    expect(address()).toBe("/findings?severity=high");
    expect(history.length).toBe(entries + 1);
    expect(tab("Severity", "High")).toHaveAttribute("aria-pressed", "true");
    expect(rows().map((cells) => cells[0])).toEqual(["High", "High", "High"]);
    expect(screen.getByText("/findings?severity=high")).toHaveClass("view-path");
  });

  it("adds no history entry for a tab that's already chosen, so Back still steps to the last view", async () => {
    open();
    await screen.findByRole("table");
    const entries = history.length;

    await userEvent.click(tab("Status", "Fixed"));
    await userEvent.click(tab("Status", "Fixed"));

    expect(history.length).toBe(entries + 1);
    expect(address()).toBe("/findings?status=fixed");
  });

  it("follows Back to the last view", async () => {
    open();
    await screen.findByRole("table");
    await userEvent.click(tab("Severity", "High"));
    await userEvent.click(tab("Severity", "Low"));

    history.back();
    await vi.waitFor(() => expect(address()).toBe("/findings?severity=high"));
    await vi.waitFor(() => expect(tab("Severity", "High")).toHaveAttribute("aria-pressed", "true"));
    expect(rows()).toHaveLength(3);
  });
});

describe("a view in the URL", () => {
  it("opens the view it names", async () => {
    open("/findings?status=fixed&severity=high");
    await screen.findByRole("table");
    expect(tab("Status", "Fixed")).toHaveAttribute("aria-pressed", "true");
    expect(tab("Severity", "High")).toHaveAttribute("aria-pressed", "true");
    expect(rows()).toHaveLength(2);
    expect(address()).toBe("/findings?status=fixed&severity=high");
  });

  it("shows Open for an unknown status, and rewrites the address without adding to history", async () => {
    window.history.replaceState(null, "", "/findings?status=nope");
    const entries = history.length;
    open("/findings?status=nope");
    await screen.findByRole("table");
    expect(tab("Status", "Open")).toHaveAttribute("aria-pressed", "true");
    expect(address()).toBe("/findings");
    expect(history.length).toBe(entries);
  });
});

describe("selecting a Finding", () => {
  it("by a click on a card: the card and its row's button are current, and finding=<id> replaces the URL", async () => {
    open();
    await screen.findByRole("table");
    const entries = history.length;

    await userEvent.click(cardOf("lodash 4.17.20 has a known vulnerability"));

    expect(current()).toEqual([
      cardOf("lodash 4.17.20 has a known vulnerability"),
      rowButton("lodash 4.17.20 has a known vulnerability"),
    ]);
    expect(rowButton("lodash 4.17.20").closest("tr")).toHaveClass("selected");
    expect(address()).toBe(`/findings?finding=${ID.lodash}`);
    expect(history.length).toBe(entries);
  });

  it("by a click anywhere on a row", async () => {
    open();
    await screen.findByRole("table");

    // The disk's Asset cell: a Device the Member's page doesn't name, "a Device" (#897).
    const diskAsset = rowButton("The disk isn't encrypted")
      .closest("tr")
      ?.querySelector(".asset-ref");
    await userEvent.click(diskAsset as HTMLElement);
    expect(current()).toEqual([rowButton("The disk isn't encrypted")]);
    expect(address()).toBe(`/findings?finding=${ID.disk}`);
    // A real <button>, so Enter and Space on it are the browser's.
    expect(rowButton("The disk isn't encrypted").tagName).toBe("BUTTON");
  });

  it("keeps the selection when the page opens again at its URL (a reload or a shared link)", async () => {
    open(`/findings?severity=critical&finding=${ID.lodash}`);
    await screen.findByRole("table");
    expect(current()).toEqual([
      cardOf("lodash 4.17.20 has a known vulnerability"),
      rowButton("lodash 4.17.20"),
    ]);
    expect(address()).toBe(`/findings?severity=critical&finding=${ID.lodash}`);
  });

  it("selects nothing for an id the Team's list doesn't have, and drops it from the URL", async () => {
    const { panel } = open("/findings?severity=high&finding=not-ours");
    await screen.findByRole("table");
    await vi.waitFor(() => expect(address()).toBe("/findings?severity=high"));
    expect(current()).toEqual([]);
    expect(panel.open).not.toHaveBeenCalled();
  });
});

describe("a link that names a Finding", () => {
  it("opens the panel as selecting it does, once the Team's list holds it", async () => {
    const { panel } = open(`/findings?finding=${ID.lodash}`);
    expect(panel.open).not.toHaveBeenCalled();
    await screen.findByRole("table");
    // The page opens the panel in a passive effect, which React runs after the commit that put the table in, in a
    // later task under load: wait for the effect, not only for the table.
    await vi.waitFor(() => expect(panel.open).toHaveBeenCalledTimes(1));
  });

  it("opens it only on the page's load, not again when the list comes back", async () => {
    const { panel } = open(`/findings?finding=${ID.lodash}`);
    await screen.findByRole("table");
    lastContext(panel)!.onFindingChanged();
    await vi.waitFor(() => expect(callsTo("/api/findings")).toHaveLength(2));
    await screen.findByRole("table");

    expect(panel.open).toHaveBeenCalledTimes(1);
  });

  it("with the coverage read never answering, selects its row and opens the panel once the wait runs out (#1293)", async () => {
    fakeTimeouts();
    const { panel } = open(`/findings?finding=${ID.lodash}`, demoFindings, {
      guardCoverage: coverageNeverAnswers,
    });
    await answersRead();
    await act(() => vi.advanceTimersByTimeAsync(READ_WAIT_MS));

    expect(current()).toEqual([
      cardOf("lodash 4.17.20 has a known vulnerability"),
      rowButton("lodash 4.17.20"),
    ]);
    expect(rowButton("lodash 4.17.20").closest("tr")).toHaveClass("selected");
    expect(panel.open).toHaveBeenCalledTimes(1);
    expect(address()).toBe(`/findings?finding=${ID.lodash}`);
  });
});

// The panel's card says a Finding is gone (a decision answered 404); the page says it too, past the card. Which shown
// states the panel's "uncover" closes is the reducer's, in panel.test.ts; the notice in a real browser is e2e's.
describe("a Finding the Team no longer has (#452)", () => {
  /** GET /api/findings answers the demo list, then the list without lodash: the Finding has left the Team. */
  function openThenGone() {
    let asked = 0;
    return open("/findings", demoFindings, {
      findings: () =>
        answer(++asked === 1 ? demoFindings : demoFindings.filter((f) => f.id !== ID.lodash)),
    });
  }
  const goneFrom = (panel: ReturnType<typeof open>["panel"]) =>
    act(() => lastContext(panel)!.onFindingGone());

  it("shows the gone notice and uncovers the panel once, so a floating or full-screen panel doesn't hide it", async () => {
    const { panel } = openThenGone();
    await screen.findByRole("table");
    await userEvent.click(cardOf("lodash 4.17.20 has a known vulnerability"));
    expect(panel.uncover).not.toHaveBeenCalled();

    goneFrom(panel);

    expect(screen.getByRole("alert")).toHaveTextContent(FINDING_GONE);
    await vi.waitFor(() => expect(callsTo("/api/findings")).toHaveLength(2));
    await vi.waitFor(() => expect(address()).toBe("/findings"));
    await settle();
    expect(panel.uncover).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent(FINDING_GONE);
  });

  it("selecting another Finding after the notice drops the notice and opens the panel again", async () => {
    const { panel } = openThenGone();
    await screen.findByRole("table");
    await userEvent.click(cardOf("lodash 4.17.20 has a known vulnerability"));
    goneFrom(panel);
    await vi.waitFor(() => expect(address()).toBe("/findings"));
    panel.open.mockClear();

    await userEvent.click(cardOf("minimist 1.2.5 has a known vulnerability"));

    expect(panel.open).toHaveBeenCalledTimes(1);
    expect(address()).toBe(`/findings?finding=${ID.minimist}`);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(panel.uncover).toHaveBeenCalledTimes(1);
  });

  // #491: focus in a panel the notice closes would fall to <body>, and the next Tab start again at the top of the page.
  describe("where focus goes, in the whole App (#491)", () => {
    beforeEach(() => {
      resetClerk();
      clerk.auth.isSignedIn = true;
      clerk.auth.sessionId = "sess_1";
      clerk.auth.orgId = TEAM;
      clerk.orgNames = { [TEAM]: "Acme" };
    });

    const LODASH = "lodash 4.17.20 has a known vulnerability";
    const askWarden = () => screen.queryByRole("complementary", { name: "Ask Warden" });

    /**
     * At `width`, with the panel stored as `mode`, opens lodash's card from a link as a Lead and sends Mark False
     * positive, which `decided` answers; the list asked for again doesn't hold lodash.
     */
    async function decideOnLodash(
      width: number,
      mode: "floating" | "pinned",
      decided: () => Response | Promise<Response> = () => json(404, { error: "No such Finding" }),
    ) {
      window.innerWidth = width;
      onTestFinished(() => {
        window.innerWidth = 1024;
      });
      localStorage.setItem("warden.askWardenPanel", JSON.stringify({ mode, width: 400 }));
      let asked = 0;
      window.history.replaceState(null, "", `/findings?finding=${ID.lodash}`);
      serve({
        me: meIn(TEAM, "lead"),
        findings: () =>
          answer(++asked === 1 ? demoFindings : demoFindings.filter((f) => f.id !== ID.lodash)),
        members: () => json(200, { members: [] }),
        proposals: () => json(200, { team: TEAM, proposals: [] }),
        findingAction: decided,
      });
      render(<App />);
      const card = within(await screen.findByRole("region", { name: LODASH }));
      await userEvent.click(await card.findByRole("button", { name: "Mark False positive" }));
      const form = within(card.getByRole("form"));
      await userEvent.type(form.getByRole("textbox", { name: "Reason" }), "A test fixture");
      await userEvent.click(form.getByRole("button", { name: "Mark False positive" }));
    }

    it.each<[number, string]>([
      [390, "closes the full-screen panel and takes focus"],
      [1024, "closes the floating panel and takes focus"],
    ])("at %ipx, with focus in the card, the notice %s", async (width) => {
      await decideOnLodash(width, "floating");
      const notice = await screen.findByText(FINDING_GONE, { selector: "p.notice" });
      await vi.waitFor(() => expect(askWarden()).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(notice));

      await userEvent.tab();
      expect(document.activeElement).toBe(
        await screen.findByRole("link", { name: "see the journey" }),
      );
      // Focusable from script only: the notice isn't in the Tab order.
      expect(notice).toHaveAttribute("tabindex", "-1");
    });

    it("with focus on the page, not in the panel, the notice closes the panel and leaves focus where it was", async () => {
      const late = deferred<Response>();
      await decideOnLodash(1024, "floating", () => late.promise);
      await vi.waitFor(() =>
        expect(callsTo(`/api/findings/${ID.lodash}/false-positive`)).toHaveLength(1),
      );
      const row = rowButton("minimist 1.2.5 has a known vulnerability");
      row.focus();

      late.resolve(json(404, { error: "No such Finding" }));
      await screen.findByText(FINDING_GONE, { selector: "p.notice" });
      await vi.waitFor(() => expect(askWarden()).toBeNull());
      await settle();
      expect(document.activeElement).toBe(row);
    });

    // #492: a pinned panel stays, but the card that had focus goes with its Finding, so focus would fall to <body>.
    it("at 1600px, with focus in the card, the pinned panel stays pinned and the notice takes focus", async () => {
      await decideOnLodash(1600, "pinned");
      const notice = await screen.findByText(FINDING_GONE, { selector: "p.notice" });
      await vi.waitFor(() => expect(callsTo("/api/findings")).toHaveLength(2));
      await vi.waitFor(() => expect(screen.queryByRole("region", { name: LODASH })).toBeNull());
      await settle();
      expect(askWarden()?.dataset.shown).toBe("pinned");
      expect(document.activeElement).toBe(notice);

      await userEvent.tab();
      expect(document.activeElement).toBe(
        await screen.findByRole("link", { name: "see the journey" }),
      );
    });

    it.each<[string, () => HTMLElement]>([
      [
        "the panel's chat input",
        () => within(askWarden()!).getByRole("textbox", { name: "Message" }),
      ],
      ["the page", () => rowButton("minimist 1.2.5 has a known vulnerability")],
    ])(
      "at 1600px, pinned, with focus in %s, the notice leaves focus where it was",
      async (_, target) => {
        const late = deferred<Response>();
        await decideOnLodash(1600, "pinned", () => late.promise);
        await vi.waitFor(() =>
          expect(callsTo(`/api/findings/${ID.lodash}/false-positive`)).toHaveLength(1),
        );
        const focused = target();
        focused.focus();

        late.resolve(json(404, { error: "No such Finding" }));
        await screen.findByText(FINDING_GONE, { selector: "p.notice" });
        await vi.waitFor(() => expect(callsTo("/api/findings")).toHaveLength(2));
        await settle();
        expect(askWarden()?.dataset.shown).toBe("pinned");
        expect(document.activeElement).toBe(focused);
      },
    );
  });
});

describe("a Product Asset's name", () => {
  // The lodash Finding on a saved Product (its ref the Product's id); minimist keeps the demo seed's made-up "shop".
  const onProduct = demoFindings.map((f) =>
    f.id === ID.lodash ? { ...f, asset: { kind: "product" as const, ref: PRODUCT_ID } } : f,
  );
  const products = (team = TEAM) => json(200, { team, products: [SHOP_WEB] });
  const LODASH = "lodash 4.17.20 has a known vulnerability";
  const MINIMIST = "minimist 1.2.5 has a known vulnerability";
  /** The Asset cell of the row titled `title`. */
  const assetCell = (title: string) =>
    rowButton(title).closest("tr")?.querySelector(".asset-col")?.textContent;
  /** The table's link on Shop web's name, once the table and the Products have come. */
  const shopWebLink = async () =>
    within(await screen.findByRole("table", { name: "All Findings" })).findByRole("link", {
      name: "Shop web",
    });

  it("shows the Product's name and Product in its row and card, not the id; a ref no Product has stays", async () => {
    open("/findings", onProduct, { products: () => products() });
    await vi.waitFor(() => expect(assetCell(LODASH)).toBe("Shop webProduct"));
    expect(within(cardOf(LODASH)).getByText("Shop web")).toHaveClass("asset-ref");
    expect(within(cardOf(LODASH)).getByText("Product")).toBeInTheDocument();
    expect(screen.queryByText(PRODUCT_ID)).not.toBeInTheDocument();
    expect(assetCell(MINIMIST)).toBe("shopProduct");
  });

  it("links the Product's name in its row to its entry on Products; a ref no Product has, and a card, link nothing", async () => {
    open("/findings", onProduct, { products: () => products() });
    const link = await shopWebLink();
    expect(link).toHaveAttribute("href", `/products#product-${PRODUCT_ID}`);
    expect(link).toHaveClass("asset-ref");
    expect(within(table()).getAllByRole("link")).toEqual([link]);
    // A Start here card is a button: it holds no link.
    expect(within(cardOf(LODASH)).queryByRole("link")).toBeNull();
  });

  it("follows the link without selecting its row", async () => {
    const { panel } = open("/findings", onProduct, { products: () => products() });
    const link = await shopWebLink();
    // jsdom doesn't load another page: the link's own way there is stopped before it starts.
    const stay = (event: Event) => event.preventDefault();
    window.addEventListener("click", stay, true);
    try {
      await userEvent.click(link);
    } finally {
      window.removeEventListener("click", stay, true);
    }
    expect(panel.open).not.toHaveBeenCalled();
    expect(current()).toEqual([]);
  });

  it.each<[string, Routes]>([
    ["isn't answering", {}],
    ["answers 403", { products: () => json(403, { error: "no Team" }) }],
  ])("shows each ref, and no refusal, when GET /api/products %s", async (_case, routes) => {
    open("/findings", onProduct, routes);
    await vi.waitFor(() => expect(callsTo("/api/products")).toHaveLength(1));
    await screen.findByRole("table");
    expect(assetCell(LODASH)).toBe(`${PRODUCT_ID}Product`);
    expect(within(cardOf(LODASH)).getByText(PRODUCT_ID)).toHaveClass("asset-ref");
    expect(within(table()).queryAllByRole("link")).toEqual([]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("names nothing from an answer about another Team", async () => {
    open("/findings", onProduct, { products: () => products("org_b") });
    await vi.waitFor(() => expect(callsTo("/api/products")).toHaveLength(4), { timeout: 3000 });
    expect(assetCell(LODASH)).toBe(`${PRODUCT_ID}Product`);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("gives the panel the focused Finding's Product name, or null when no Product has its ref", async () => {
    const { panel } = open(`/findings?finding=${ID.lodash}`, onProduct, {
      products: () => products(),
    });
    const productName = () => lastContext(panel)?.productName;
    await vi.waitFor(() => expect(productName()).toBe("Shop web"));

    await userEvent.click(rowButton(MINIMIST));
    expect(productName()).toBeNull();
  });
});

describe("a Device Asset's name (#897)", () => {
  const DEVICE_ID = "6b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
  const FINDING_ID = "de71ce00-0000-4000-8000-0000000000dd";
  const TITLE = "Claude Code is signed in outside the Team's orgs";
  const NAME = "Ada Lovelace's Company device";
  // Critical and Open, so it's among Start here's cards too.
  const onDevice = [
    finding(FINDING_ID, {
      asset: { kind: "device", ref: DEVICE_ID },
      rule_id: "guard/device-login-outside-org",
      title: TITLE,
      severity: "critical",
    }),
    ...demoFindings,
  ];
  const adasLaptop = {
    id: DEVICE_ID,
    userId: "user_ada",
    kind: "company",
    createdAt: "2026-11-20T09:00:00.000Z",
    lastSeenAt: null,
    latestReport: null,
  };
  const devices = (listed = [adasLaptop]) => json(200, { devices: listed });
  /** The page as a person of `role`, /api/me confirming the Team, with the Devices answered by `answer`. */
  const openAs = (role: Role, answer?: () => Response | Promise<Response>, url = "/findings") =>
    open(url, onDevice, { me: meIn(TEAM, role), ...(answer && { devices: answer }) }, role);
  const assetCell = () => rowButton(TITLE).closest("tr")?.querySelector(".asset-col");
  /** The card's Asset line: its name, and no kind word for a Device, as the table's cell. */
  const cardAsset = () => cardOf(TITLE).querySelector(".card-asset")?.textContent;
  /** Nowhere in the page's text: the Asset cell, the card, anything. */
  const uuidShown = () => document.body.textContent?.includes(DEVICE_ID);

  beforeEach(() => {
    resetClerk();
    clerk.auth.orgId = TEAM;
    clerk.memberships = [
      {
        publicUserData: {
          userId: "user_ada",
          firstName: "Ada",
          lastName: "Lovelace",
          identifier: "ada@example.com",
        },
      },
    ];
  });

  it.each(["lead", "admin"] as const)(
    "names it on a %s's page in its row and card, as text with no link and no kind word, and gives the panel the name while it's focused",
    async (role) => {
      const { panel } = openAs(role, () => devices(), `/findings?finding=${FINDING_ID}`);
      await vi.waitFor(() => expect(assetCell()?.textContent).toBe(NAME));
      expect(assetCell()?.querySelector("a")).toBeNull();
      expect(cardAsset()).toBe(NAME);
      await vi.waitFor(() => expect(lastContext(panel)?.deviceName).toBe(NAME));
      expect(uuidShown()).toBe(false);
      expect(callsTo("/api/team/devices")).toHaveLength(1);

      // Focus moved to a Finding on another Asset: the panel gets no Device name.
      await userEvent.click(rowButton("lodash 4.17.20 has a known vulnerability"));
      expect(lastContext(panel)?.deviceName).toBeNull();
    },
  );

  it("says a Device while Clerk's memberships are still loading, never the person's user id, then names it", async () => {
    const memberships = deferred<void>();
    clerk.firstMembershipsRead = memberships.promise;
    openAs("admin", () => devices());
    await screen.findByRole("table");
    await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(1));
    await settle();
    expect(assetCell()?.textContent).toBe("a Device");
    expect(cardAsset()).toBe("a Device");
    expect(document.body.textContent).not.toContain("user_ada");

    memberships.resolve();
    await vi.waitFor(() => expect(assetCell()?.textContent).toBe(NAME));
    expect(cardAsset()).toBe(NAME);
  });

  it("names the person by user id once Clerk's memberships are read without them", async () => {
    clerk.memberships = [];
    openAs("admin", () => devices());
    await vi.waitFor(() => expect(assetCell()?.textContent).toBe("user_ada's Company device"));
  });

  it("never asks a Member's page for the Devices, and says a Device", async () => {
    const { panel } = openAs("member", () => devices(), `/findings?finding=${FINDING_ID}`);
    await screen.findByRole("table");
    await settle();
    expect(callsTo("/api/team/devices")).toEqual([]);
    expect(assetCell()?.textContent).toBe("a Device");
    expect(cardAsset()).toBe("a Device");
    expect(lastContext(panel)?.deviceName).toBeNull();
    expect(uuidShown()).toBe(false);
  });

  it("says a Device while the Devices are loading", async () => {
    const late = deferred<Response>();
    openAs("admin", () => late.promise);
    await screen.findByRole("table");
    await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(1));
    expect(assetCell()?.textContent).toBe("a Device");
    expect(cardAsset()).toBe("a Device");
    expect(uuidShown()).toBe(false);

    late.resolve(devices());
    await vi.waitFor(() => expect(assetCell()?.textContent).toBe(NAME));
  });

  it.each<[string, (() => Response) | undefined]>([
    ["answers 403", () => json(403, { error: "Only a Lead or an Admin" })],
    ["isn't answering", undefined],
  ])(
    "says a Device, with no line on the page, and asks nothing again, when GET /api/team/devices %s",
    async (_case, answer) => {
      openAs("lead", answer);
      await screen.findByRole("table");
      await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(1));
      await settle();
      expect(assetCell()?.textContent).toBe("a Device");
      expect(cardAsset()).toBe("a Device");
      expect(uuidShown()).toBe(false);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
      expect(callsTo("/api/team/devices")).toHaveLength(1);
    },
  );

  it("says a Device for a Device the list doesn't hold (deleted since)", async () => {
    openAs("admin", () => devices([]));
    await screen.findByRole("table");
    await vi.waitFor(() => expect(callsTo("/api/team/devices")).toHaveLength(1));
    await settle();
    expect(assetCell()?.textContent).toBe("a Device");
    expect(cardAsset()).toBe("a Device");
    expect(uuidShown()).toBe(false);
  });

  it("shows the name in the detail card, as text, in the whole App", async () => {
    clerk.auth.isSignedIn = true;
    clerk.auth.sessionId = "sess_1";
    clerk.orgNames = { [TEAM]: "Acme" };
    window.history.replaceState(null, "", `/findings?finding=${FINDING_ID}`);
    serve({
      me: meIn(TEAM, "admin"),
      findings: () => answer(onDevice),
      devices: () => devices(),
      members: () => json(200, { members: [] }),
      proposals: () => json(200, { team: TEAM, proposals: [] }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: TITLE });
    const asset = within(card).getByText("Asset", { selector: "dt" }).nextElementSibling;
    await vi.waitFor(() => expect(asset?.textContent).toBe(NAME));
    expect(within(card).queryByRole("link", { name: NAME })).toBeNull();
    expect(card.textContent).not.toContain(DEVICE_ID);
  });
});

describe("waiting and refusals", () => {
  it("shows Loading Findings… until the answer arrives, asking with the session token", async () => {
    const late = deferred<Response>();
    open("/findings", demoFindings, { findings: () => late.promise });
    expect(screen.getByText("Loading Findings…")).toBeInTheDocument();
    late.resolve(answer());
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.queryByText("Loading Findings…")).not.toBeInTheDocument();
    expect(callsTo("/api/findings")[0]?.[1]).toEqual({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });
  });

  it("asks again when the answer is about another Team, and shows the one about this Team", async () => {
    const answers = [answer(demoFindings, "org_b"), answer()];
    open("/findings", demoFindings, { findings: () => answers.shift() ?? answer() });
    expect(await screen.findByRole("table", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(callsTo("/api/findings")).toHaveLength(2);
  });

  it("after three more answers about another Team, says the server isn't answering", async () => {
    open("/findings", demoFindings, { findings: () => answer(demoFindings, "org_b") });
    expect(
      await screen.findByText("Warden's server isn't answering", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(callsTo("/api/findings")).toHaveLength(4);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("says the server isn't answering when it can't be reached, and Retry asks again", async () => {
    let answered = 0;
    open("/findings", demoFindings, {
      findings: () => {
        answered += 1;
        if (answered === 1) throw new TypeError("Failed to fetch");
        return answer();
      },
    });
    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  it("says the server isn't answering, with Retry, without waiting for a coverage read that never answers (#1293)", async () => {
    fakeTimeouts();
    open("/findings", demoFindings, {
      findings: () => json(500, { error: "Internal Server Error" }),
      guardCoverage: coverageNeverAnswers,
    });
    await answersRead();

    expect(screen.getByText("Warden's server isn't answering")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText("Loading Findings…")).not.toBeInTheDocument();
  });

  it("counts a body that doesn't parse as not answering", async () => {
    open("/findings", demoFindings, {
      findings: () => json(200, { team: TEAM, findings: [{ ...demoFindings[0], status: "gone" }] }),
    });
    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
  });

  it("shows the too-many-attempts notice on a 429", async () => {
    open("/findings", demoFindings, {
      findings: () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "12" }),
    });
    expect(
      await screen.findByText("Too many sign-in attempts. Try again in 12 seconds."),
    ).toBeInTheDocument();
  });

  it("ends the session on a 401", async () => {
    const props = open("/findings", demoFindings, {
      findings: () => json(401, { error: "Not signed in" }),
    });
    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
  });

  it("asks to choose a Team on a 403", async () => {
    open("/findings", demoFindings, {
      findings: () => json(403, { error: "Choose a Team first" }),
    });
    expect(
      await screen.findByText("Choose a Team first, from the switcher above."),
    ).toBeInTheDocument();
  });

  it("says the Team wasn't created on Warden on a 409", async () => {
    open("/findings", demoFindings, { findings: () => json(409, { error: "Open it first" }) });
    expect(
      await screen.findByText(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      ),
    ).toBeInTheDocument();
  });
});

// #1533: opening the page while the person's first day shows tells the server they saw the Team's Findings, once per
// page load and only after the Team's first Scan, so a Member's and a Lead's step 1 is done by them, not by the Scan.
describe("the first day's Findings seen (#1533)", () => {
  const START: FirstDayStartBody = {
    productAdded: false,
    hasFinding: true,
    githubConnected: true,
    reposChosen: true,
    scanRun: true,
    invited: false,
    findingsSeen: false,
    inviteSkipped: false,
  };

  function openWith(
    start: Partial<FirstDayStartBody> | null,
    {
      reads = true,
      setFirstDay = () => json(200, { dismissed: false, privacyTier: "metadata" }),
      findings = () => answer(),
      ownStart,
    }: {
      reads?: boolean;
      setFirstDay?: (body: unknown) => Response;
      findings?: () => Response;
      /** The page's own start read, while the shell doesn't read it (the first day hidden, #1553). */
      ownStart?: () => Response;
    } = {},
  ) {
    window.history.replaceState(null, "", "/findings");
    serve({
      findings,
      me: meIn(TEAM, "member"),
      setFirstDay: (body: unknown) => setFirstDay(body),
      ...(ownStart ? { firstDayStart: ownStart } : {}),
    });
    const props = {
      getToken: vi.fn(async () => "session-token" as string | null),
      me: { userId: "user_1", team: TEAM, role: "member" as const, level: "quick" as const },
      onSessionEnded: vi.fn(),
      refreshMe: vi.fn(),
      panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
      refreshStart: vi.fn(),
      firstDayStart: start === null ? null : { ...START, ...start },
      readsFirstDayStart: reads,
    };
    const view = render(<FindingsPage {...props} />);
    return { props, view };
  }

  const sent = () => callsTo("/api/me/first-day").map(([, init]) => JSON.parse(String(init?.body)));

  it("sends findingsSeen once, after a Scan, then reads the start again", async () => {
    const { props, view } = openWith({});
    await vi.waitFor(() => expect(props.refreshStart).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual([{ findingsSeen: true }]);

    // The shell's start moves on, or the same start comes again: nothing more is sent on this page load.
    view.rerender(<FindingsPage {...props} firstDayStart={{ ...START }} />);
    view.rerender(<FindingsPage {...props} firstDayStart={{ ...START, findingsSeen: true }} />);
    await screen.findByRole("table", { name: "All Findings" });
    expect(sent()).toEqual([{ findingsSeen: true }]);
  });

  it.each([
    ["before the Team's first Scan", { scanRun: false }],
    ["once Findings were seen", { findingsSeen: true }],
  ] as const)("sends nothing %s", async (_, start) => {
    const { props } = openWith(start);
    await screen.findByRole("table", { name: "All Findings" });
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
    expect(props.refreshStart).not.toHaveBeenCalled();
  });

  // #1553: with the first day hidden the shell reads no start, so the page reads the person's own facts itself, and a
  // hidden path's Findings visit still counts when they show it again.
  describe("with the first day hidden", () => {
    const hidden = (start: Partial<FirstDayStartBody>, findings?: () => Response) =>
      openWith(null, {
        reads: false,
        ownStart: () => json(200, { ...START, ...start }),
        ...(findings ? { findings } : {}),
      });

    it("sends findingsSeen once, once the list loads", async () => {
      const { view, props } = hidden({});
      await vi.waitFor(() => expect(sent()).toEqual([{ findingsSeen: true }]));
      expect(callsTo("/api/me/first-day/start")).toHaveLength(1);

      // Nothing more on this page load.
      view.rerender(<FindingsPage {...props} />);
      await screen.findByRole("table", { name: "All Findings" });
      expect(sent()).toEqual([{ findingsSeen: true }]);
      expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
    });

    it.each([
      ["once Findings were seen", { findingsSeen: true }],
      ["before the Team's first Scan", { scanRun: false }],
    ] as const)("sends nothing %s", async (_, start) => {
      hidden(start);
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
      await screen.findByRole("table", { name: "All Findings" });
      expect(callsTo("/api/me/first-day")).toHaveLength(0);
    });

    // The Team check is the send's: with nothing due, the start read is the page's only extra call.
    it("makes no Team check for a send that isn't due", async () => {
      hidden({ findingsSeen: true });
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
      await screen.findByRole("table", { name: "All Findings" });
      expect(callsTo("/api/me")).toHaveLength(0);
    });

    it("sends nothing, and reads no start, when the Findings read fails", async () => {
      hidden({}, () => json(500, { error: "Internal Server Error" }));
      expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
      expect(callsTo("/api/me/first-day/start")).toHaveLength(0);
      expect(callsTo("/api/me/first-day")).toHaveLength(0);
    });

    it("sends nothing when its start read doesn't answer", async () => {
      openWith(null, { reads: false, ownStart: () => json(500, { error: "Down" }) });
      await vi.waitFor(() => expect(callsTo("/api/me/first-day/start")).toHaveLength(1));
      expect(await screen.findByRole("table", { name: "All Findings" })).toBeInTheDocument();
      expect(callsTo("/api/me/first-day")).toHaveLength(0);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  // Seen means the list answered: a read that fails or is refused showed no Findings, so it sends nothing.
  it.each([
    [
      "fails (500)",
      () => json(500, { error: "Internal Server Error" }),
      "Warden's server isn't answering",
    ],
    [
      "is refused (403)",
      () => json(403, { error: "Choose a Team first" }),
      "Choose a Team first, from the switcher above.",
    ],
  ] as const)("sends nothing when the Findings read %s", async (_, findings, says) => {
    const { props } = openWith({}, { findings });
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
    expect(props.refreshStart).not.toHaveBeenCalled();
  });

  it("sends nothing before the start answers", async () => {
    openWith(null);
    await screen.findByRole("table", { name: "All Findings" });
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
  });

  it("changes nothing when the send fails: the page stays, no refresh, no second try", async () => {
    const { props } = openWith({}, { setFirstDay: () => json(500, { error: "Down" }) });
    await vi.waitFor(() => expect(callsTo("/api/me/first-day")).toHaveLength(1));
    expect(await screen.findByRole("table", { name: "All Findings" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(props.refreshStart).not.toHaveBeenCalled();
  });
});
