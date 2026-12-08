// An Admin's first day by module (#945): each step's link, and whether it's done, read from the Team's data the way a
// Level is. No step waits on another. How Me shows them is Me.test.tsx's; the header's pages, AppShell.test.tsx's.
import { FIRST_DAY_MODULES, type OverviewBody } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  firstDaySteps,
  NOTHING_STARTED as NOTHING,
  readHeaderStart,
  readTeamStart,
  type Step,
  type TeamStart,
} from "../src/first-day.ts";
import { NO_CATALOGUE, isaOn, overviewBody } from "./audit-fixture.ts";
import { callsTo, fetchMock, json, serve, type Routes } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** Each step as "<card>: <words>", with " (done)" once done; the invite step's card is "Team". */
const steps = (start: TeamStart) => {
  const { cards, invite } = firstDaySteps(start);
  const named: [string, Step][] = [
    ...cards.flatMap((card) => card.steps.map((step): [string, Step] => [card.name, step])),
    ["Team", invite],
  ];
  return named.map(([card, step]) => `${card}: ${step.words}${step.done ? " (done)" : ""}`);
};

describe("firstDaySteps", () => {
  it("gives a new Team each module's steps, by their ids, every step a link and none done", () => {
    const { cards, invite } = firstDaySteps(NOTHING);

    // Each module's step ids, in order. Patch shows one of GitHub's two steps, or neither, by how far the Team is, so
    // across those starts it shows each of its own.
    const idsAcross = (...starts: Partial<TeamStart>[]) =>
      Object.fromEntries(
        FIRST_DAY_MODULES.map((module) => [
          module,
          [
            ...new Set(
              starts.flatMap(
                (start) =>
                  firstDaySteps({ ...NOTHING, ...start })
                    .cards.find((card) => card.module === module)
                    ?.steps.map(({ id }) => id) ?? [],
              ),
            ),
          ].sort(),
        ]),
      );
    expect(
      idsAcross({}, { githubConnected: true }, { githubConnected: true, reposChosen: true }),
    ).toEqual({
      guard: ["agent-hook", "choose-repos", "connect-github", "first-scan"],
      patch: ["add-product", "choose-repos", "connect-github", "product-findings"],
      vouch: ["audit-ready", "catalogue"],
    });
    expect(
      cards.map((card) => card.steps.map(({ words, href, optional }) => [words, href, optional])),
    ).toEqual([
      [
        ["Connect GitHub", "/setup#setup-github", false],
        ["Choose Repos", "/setup#setup-repos", false],
        ["See the first Scan's Findings", "/findings?module=guard", false],
        ["Turn on the agent hook", "/setup#setup-hook", true],
      ],
      [
        ["Connect GitHub", "/setup#setup-github", false],
        ["Add a Product", "/products", false],
        ["See its vulnerability Findings", "/findings?module=patch", false],
      ],
      [
        ["Turn on a Catalogue", "/setup#setup-catalogues", false],
        ['See "Are we ready for the audit?" and its Gaps', "/overview#audit", false],
      ],
    ]);
    expect(invite).toEqual({
      id: "invite",
      words: "Invite your Team",
      href: "/people",
      done: false,
      optional: false,
    });
    expect(steps(NOTHING).filter((step) => step.endsWith("(done)"))).toEqual([]);
  });

  it.each<[string, Partial<TeamStart>, string[]]>([
    // Connected with no Repo chosen, Patch asks for Repos next: a Product is linked to its Repos.
    ["GitHub connected", { githubConnected: true }, ["Guard: Connect GitHub"]],
    // With a Repo to build from, Patch no longer offers GitHub first.
    [
      "Repos chosen",
      { githubConnected: true, reposChosen: true },
      ["Guard: Connect GitHub", "Guard: Choose Repos"],
    ],
    ["a Scan run", { guardScanRun: true }, ["Guard: See the first Scan's Findings"]],
    ["the agent hook sending", { hookSending: true }, ["Guard: Turn on the agent hook"]],
    // Out of order: a Product before GitHub is connected.
    ["a Product added", { productAdded: true }, ["Patch: Add a Product"]],
    [
      "a Product added and a Scan run",
      { productAdded: true, guardScanRun: true, patchScanRun: true },
      [
        "Guard: See the first Scan's Findings",
        "Patch: Add a Product",
        "Patch: See its vulnerability Findings",
      ],
    ],
    // Saving a Product runs a Patch Scan: it's Patch's, never Guard's first Scan.
    [
      "a Product added and only its Patch Scan run",
      { productAdded: true, patchScanRun: true },
      ["Patch: Add a Product", "Patch: See its vulnerability Findings"],
    ],
    [
      "a Product added and only a Guard Scan run",
      { productAdded: true, guardScanRun: true },
      ["Guard: See the first Scan's Findings", "Patch: Add a Product"],
    ],
    [
      "a Catalogue on",
      { catalogueOn: true },
      ["Vouch: Turn on a Catalogue", 'Vouch: See "Are we ready for the audit?" and its Gaps'],
    ],
    ["someone invited", { invited: true }, ["Team: Invite your Team"]],
  ])(
    "with %s, shows just those steps done, and every other step still open",
    (_state, facts, done) => {
      const shown = steps({ ...NOTHING, ...facts });

      expect(shown.filter((step) => step.endsWith(" (done)"))).toEqual(
        done.map((step) => `${step} (done)`),
      );
      // Nothing done hides or blocks a step: each still shows, done or not (Patch's GitHub step aside).
      expect(shown.length).toBe(facts.reposChosen ? 9 : 10);
    },
  );

  it.each<[string, Partial<TeamStart>, string[]]>([
    ["nothing", {}, ["Patch: Connect GitHub", "Patch: Add a Product"]],
    [
      "GitHub connected",
      { githubConnected: true },
      ["Patch: Choose Repos", "Patch: Add a Product"],
    ],
    [
      "Repos chosen",
      { githubConnected: true, reposChosen: true },
      ["Patch: Add a Product", "Patch: See its vulnerability Findings"],
    ],
  ])("with %s, Patch starts with the GitHub step the Team needs next", (_state, facts, first) => {
    expect(
      steps({ ...NOTHING, ...facts })
        .filter((step) => step.startsWith("Patch: "))
        .slice(0, 2),
    ).toEqual(first);
  });
});

const getToken = async () => "session-token" as string | null;
const AT = "2026-12-01T09:00:00.000Z";
const NO_SCAN = { guard: null, patch: null, vouch: null };
const overview =
  (fields: Partial<OverviewBody> = {}) =>
  () =>
    json(
      200,
      overviewBody("org_a", {
        audit: NO_CATALOGUE,
        last_scan_at: null,
        last_scan_at_by_module: NO_SCAN,
        ...fields,
      }),
    );
const admin = { userId: "user_1", role: "admin", joinedAt: AT };
const product = { id: "prod_search", name: "Search", repo_urls: [], dependencies: [] };

/** A Team that has started nothing, as each read answers it. */
const nothingStarted: Routes = {
  installations: () => json(200, { installations: [] }),
  repos: () => json(200, { repos: [] }),
  overview: overview(),
  products: () => json(200, { team: "org_a", products: [] }),
  members: () => json(200, { members: [admin], notOpened: [] }),
  invitations: () => json(200, { invitations: [] }),
};

describe("readTeamStart", () => {
  it.each<[string, Routes, Partial<TeamStart>]>([
    ["nothing started", {}, {}],
    [
      "a GitHub installation linked",
      {
        installations: () => json(200, { installations: [{ installation_id: 42, linked_at: AT }] }),
      },
      { githubConnected: true },
    ],
    [
      "a Repo listed",
      {
        repos: () =>
          json(200, {
            repos: [
              {
                asset: { kind: "repo", ref: "https://github.com/acme/app" },
                installation_id: 42,
                listed_at: AT,
                last_scan: null,
              },
            ],
          }),
      },
      { reposChosen: true },
    ],
    [
      "a Guard Scan run",
      {
        overview: overview({ last_scan_at: AT, last_scan_at_by_module: { ...NO_SCAN, guard: AT } }),
      },
      { guardScanRun: true },
    ],
    [
      "only a Patch Scan run, as saving a Product runs",
      {
        overview: overview({ last_scan_at: AT, last_scan_at_by_module: { ...NO_SCAN, patch: AT } }),
      },
      { patchScanRun: true },
    ],
    [
      "the agent hook sending",
      {
        overview: overview({
          agent_sessions: { hook_active: true, judged: 0, needs_human_review: 0 },
        }),
      },
      { hookSending: true },
    ],
    [
      "a Product added",
      { products: () => json(200, { team: "org_a", products: [product] }) },
      { productAdded: true },
    ],
    ["a Catalogue on", { overview: overview({ audit: isaOn() }) }, { catalogueOn: true }],
    [
      "a second person in the Team",
      {
        members: () =>
          json(200, {
            members: [admin, { userId: "user_2", role: "member", joinedAt: AT }],
            notOpened: [],
          }),
      },
      { invited: true },
    ],
    [
      "someone in the Organization who hasn't opened Warden yet",
      { members: () => json(200, { members: [admin], notOpened: [{ userId: "user_2" }] }) },
      { invited: true },
    ],
    [
      "a pending Invitation",
      {
        invitations: () =>
          json(200, {
            invitations: [
              { id: "inv_1", emailAddress: "sam@example.com", role: "member", invitedAt: AT },
            ],
          }),
      },
      { invited: true },
    ],
  ])("with %s, reads just that as started", async (_, routes, started) => {
    serve({ ...nothingStarted, ...routes });

    expect(await readTeamStart(getToken)).toEqual({ ...NOTHING, ...started });
  });

  it("counts a read that's refused as not done, so its step still shows as a link", async () => {
    const refused = () => json(500, { error: "down" });
    serve({
      installations: refused,
      repos: refused,
      overview: refused,
      products: refused,
      members: refused,
      invitations: refused,
    });

    expect(await readTeamStart(getToken)).toEqual(NOTHING);
  });

  it("answers session-ended when any read's session ended, so the shell signs out", async () => {
    serve({ ...nothingStarted, members: () => json(401, { error: "signed out" }) });

    expect(await readTeamStart(getToken)).toEqual({ kind: "session-ended" });
  });
});

describe("readHeaderStart", () => {
  it("reads only the first day's start: GitHub connected, Repos chosen, invited, a Product, a Scan and a Finding", async () => {
    const start = {
      productAdded: true,
      scanRun: false,
      hasFinding: true,
      githubConnected: true,
      reposChosen: false,
      invited: true,
    };
    serve({ ...nothingStarted, firstDayStart: () => json(200, start) });

    expect(await readHeaderStart(getToken)).toEqual(start);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  // Refused, never nothing started: the header then shows every page (#1360), and Me's path opens at step 1
  // (useFirstDayStart's forPath).
  it.each([
    ["refused", () => json(500, {})],
    ["answered in a shape it doesn't know", () => json(200, { productAdded: "yes" })],
    ["refused as no Team", () => json(403, { error: "No team" })],
    [
      "not answered",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("answers not-answering for a read that's %s", async (_, firstDayStart) => {
    serve({ firstDayStart });

    expect(await readHeaderStart(getToken)).toEqual({ kind: "not-answering" });
  });

  it("answers session-ended when its session ended", async () => {
    serve({ firstDayStart: () => json(401, { error: "signed out" }) });

    expect(await readHeaderStart(getToken)).toEqual({ kind: "session-ended" });
  });
});
