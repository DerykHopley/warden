// Your modules on Me (#945; #1358): which modules an Admin has started, from the Team's data alone, and each one's
// state: Set up, or how many of its steps are done. The chat's saved place no longer starts a module (#1358). Guard's
// 5th step is the Admin's own laptop (#1214): Connect your laptop with a Laptop profile, else where to get one. Its
// facts come from two reads (#1391): the first-day start read and the Overview (`readModulesStart`). How Me shows them
// is Me.test.tsx's.
import type { FirstDayStartBody, OverviewBody } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  modulesStart,
  readModulesStart,
  yourModules,
  type OwnLaptop,
  type TeamStart,
} from "../src/your-modules.ts";
import { NO_CATALOGUE, isaOn, overviewBody } from "./audit-fixture.ts";
import { fetchMock, json, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** An Admin with no Laptop profile, in a Team that has none. */
const NO_PROFILE: OwnLaptop = { hasLaptopProfile: false, hasDevice: false, teamHasProfiles: false };
const PROFILE_NO_DEVICE: OwnLaptop = {
  hasLaptopProfile: true,
  hasDevice: false,
  teamHasProfiles: true,
};
const PROFILE_AND_DEVICE: OwnLaptop = { ...PROFILE_NO_DEVICE, hasDevice: true };
const TEAM_HOLDS_ONE: OwnLaptop = { ...NO_PROFILE, teamHasProfiles: true };

const AT = "2026-12-01T09:00:00.000Z";
const NO_SCAN = { guard: null, patch: null, vouch: null };

/** The first-day start read of a Team that has started nothing. */
const NO_START: FirstDayStartBody = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
};

/** The Overview of a Team that has started nothing, with `fields` over it. */
const overview = (fields: Partial<OverviewBody> = {}): OverviewBody =>
  overviewBody("org_a", {
    audit: NO_CATALOGUE,
    last_scan_at: null,
    last_scan_at_by_module: NO_SCAN,
    ...fields,
  });

/** The Overview's parts each module's steps read. */
const GUARD_SCAN: Partial<OverviewBody> = {
  last_scan_at: AT,
  last_scan_at_by_module: { ...NO_SCAN, guard: AT },
};
const PATCH_SCAN: Partial<OverviewBody> = {
  last_scan_at: AT,
  last_scan_at_by_module: { ...NO_SCAN, patch: AT },
};
const HOOK_SENDING: Partial<OverviewBody> = {
  agent_sessions: { hook_active: true, judged: 0, needs_human_review: 0 },
};
const CATALOGUE_ON: Partial<OverviewBody> = { audit: isaOn() };

/** The two reads' answers: the start read's facts, and the Overview's (null: refused or not answering). */
type Reads = { start?: Partial<FirstDayStartBody>; overview?: Partial<OverviewBody> | null };

const startOf = ({ start = {}, overview: fields = {} }: Reads): TeamStart =>
  modulesStart({ ...NO_START, ...start }, fields === null ? null : overview(fields));

/** Each card as "<name>: <state>", the state "Set up" or "n of m done". */
const states = (reads: Reads, laptop: OwnLaptop = NO_PROFILE) =>
  yourModules(startOf(reads), laptop).map(
    (card) =>
      `${card.name}: ${card.setUp ? "Set up" : `${card.done} of ${card.steps.length} done`}`,
  );

/** Each card's steps as "<card>: <words>", with " (done)" once done. */
const doneSteps = (reads: Reads, laptop: OwnLaptop = NO_PROFILE) =>
  yourModules(startOf(reads), laptop).flatMap((card) =>
    card.steps.filter((step) => step.done).map((step) => `${card.name}: ${step.words}`),
  );

/** Guard's 5th step: its words, its link, whether it's Done and whether it's optional. */
const laptopStep = (laptop: OwnLaptop, reads: Reads = { start: { githubConnected: true } }) => {
  const step = yourModules(startOf(reads), laptop)[0]?.steps[4];
  return step && [step.words, step.href, step.done, step.optional];
};

describe("yourModules", () => {
  it.each<[string, Reads, string[]]>([
    ["nothing started: no module", {}, []],
    [
      "GitHub connected: Guard has a step done",
      { start: { githubConnected: true } },
      ["Guard: 1 of 5 done"],
    ],
    [
      "Guard's steps done but the optional hook: Set up",
      { start: { githubConnected: true, reposChosen: true }, overview: GUARD_SCAN },
      ["Guard: Set up"],
    ],
    [
      "Guard's steps and the hook done, the optional laptop step not: Set up",
      {
        start: { githubConnected: true, reposChosen: true },
        overview: { ...GUARD_SCAN, ...HOOK_SENDING },
      },
      ["Guard: Set up"],
    ],
    ["a Catalogue on: Vouch Set up alone", { overview: CATALOGUE_ON }, ["Vouch: Set up"]],
    [
      "a Product with its Scan and Repos chosen: Patch Set up, Guard part done, in Guard, Patch, Vouch order",
      {
        start: { githubConnected: true, reposChosen: true, productAdded: true },
        overview: PATCH_SCAN,
      },
      ["Guard: 2 of 5 done", "Patch: Set up"],
    ],
    // The start read's own Scan and Finding facts aren't a module's: each module's Scan is the Overview's.
    [
      "only the start read's Scan and Finding: no module",
      { start: { scanRun: true, hasFinding: true } },
      [],
    ],
    ["only someone invited: no module", { start: { invited: true } }, []],
  ])("%s", (_, reads, expected) => {
    expect(states(reads)).toEqual(expected);
  });

  it.each<[string, Reads, string[]]>([
    ["GitHub connected", { start: { githubConnected: true } }, ["Guard: Connect GitHub"]],
    [
      "Repos chosen",
      { start: { githubConnected: true, reposChosen: true } },
      ["Guard: Connect GitHub", "Guard: Choose Repos"],
    ],
    ["a Guard Scan run", { overview: GUARD_SCAN }, ["Guard: See the first Scan's Findings"]],
    ["the agent hook sending", { overview: HOOK_SENDING }, ["Guard: Turn on the agent hook"]],
    ["a Product added", { start: { productAdded: true } }, ["Patch: Add a Product"]],
    // Saving a Product runs a Patch Scan: it's Patch's, never Guard's first Scan.
    [
      "a Product added and only its Patch Scan run",
      { start: { productAdded: true }, overview: PATCH_SCAN },
      ["Patch: Add a Product", "Patch: See its vulnerability Findings"],
    ],
    [
      "a Product added and only a Guard Scan run",
      { start: { productAdded: true }, overview: GUARD_SCAN },
      ["Guard: See the first Scan's Findings", "Patch: Add a Product"],
    ],
    [
      "a Catalogue on",
      { overview: CATALOGUE_ON },
      ["Vouch: Turn on a Catalogue", 'Vouch: See "Are we ready for the audit?" and its Gaps'],
    ],
  ])("with %s, marks just those steps Done", (_, reads, done) => {
    expect(doneSteps(reads)).toEqual(done);
  });

  it("counts a refused Overview's facts as not Done: the hook, the Scans and the Catalogue, the start read's as read", () => {
    const start = { githubConnected: true, reposChosen: true, productAdded: true };
    expect(doneSteps({ start, overview: null })).toEqual([
      "Guard: Connect GitHub",
      "Guard: Choose Repos",
      "Patch: Add a Product",
    ]);
    expect(modulesStart(null, null)).toEqual({
      githubConnected: false,
      reposChosen: false,
      guardScanRun: false,
      patchScanRun: false,
      hookSending: false,
      productAdded: false,
      catalogueOn: false,
    });
  });

  it.each<[string, Reads, string[]]>([
    ["nothing", {}, ["Connect GitHub", "Add a Product", "See its vulnerability Findings"]],
    [
      "GitHub connected",
      { start: { githubConnected: true } },
      ["Choose Repos", "Add a Product", "See its vulnerability Findings"],
    ],
    [
      "Repos chosen",
      { start: { githubConnected: true, reposChosen: true } },
      ["Add a Product", "See its vulnerability Findings"],
    ],
  ])("with %s, Patch starts with the GitHub step the Team needs next", (_, reads, words) => {
    const patch = yourModules(
      modulesStart({ ...NO_START, ...reads.start, productAdded: true }, overview()),
      NO_PROFILE,
    ).find((card) => card.module === "patch");
    expect(patch?.steps.map((step) => step.words)).toEqual(words);
  });

  it.each<[string, OwnLaptop, [string, string, boolean, boolean]]>([
    [
      "a profile and no Device: Connect your laptop, not Done, to Me's Connect step",
      PROFILE_NO_DEVICE,
      ["Connect your laptop", "/me#connect-laptop", false, true],
    ],
    [
      "a profile and a Device: Connect your laptop, Done",
      PROFILE_AND_DEVICE,
      ["Connect your laptop", "/me#connect-laptop", true, true],
    ],
    [
      "no profile, and the Team has none: Add a Laptop profile, on Setup, never Done",
      NO_PROFILE,
      ["Add a Laptop profile", "/setup#setup-laptop-profiles", false, true],
    ],
    [
      "no profile, and a Device somehow: still Add a Laptop profile, never Done",
      { ...NO_PROFILE, hasDevice: true },
      ["Add a Laptop profile", "/setup#setup-laptop-profiles", false, true],
    ],
    [
      "no profile, and the Team holds one: Use a Laptop profile on your laptop, on Setup, never Done",
      TEAM_HOLDS_ONE,
      ["Use a Laptop profile on your laptop", "/setup#setup-laptop-profiles", false, true],
    ],
  ])("Guard's 5th step, with %s", (_, laptop, expected) => {
    expect(laptopStep(laptop)).toEqual(expected);
  });

  it.each<[string, OwnLaptop, string]>([
    ["a profile and no Device", PROFILE_NO_DEVICE, "Guard: 1 of 5 done"],
    ["a profile and a Device", PROFILE_AND_DEVICE, "Guard: 2 of 5 done"],
  ])("counts the laptop step among Guard's 5, with %s", (_, laptop, expected) => {
    expect(states({ start: { githubConnected: true } }, laptop)).toEqual([expected]);
  });

  it("starts Guard's card on the Admin's own Device alone: the step is Done", () => {
    expect(states({}, PROFILE_AND_DEVICE)).toEqual(["Guard: 1 of 5 done"]);
    expect(states({}, PROFILE_NO_DEVICE)).toEqual([]);
  });

  it("adds no step to Patch or Vouch", () => {
    const cards = yourModules(
      startOf({ start: { productAdded: true }, overview: CATALOGUE_ON }),
      PROFILE_AND_DEVICE,
    );
    expect(cards.map((card) => [card.name, card.steps.length])).toEqual([
      ["Guard", 5],
      ["Patch", 3],
      ["Vouch", 2],
    ]);
  });

  it("gives each card its one line and its steps as links, without the invite, and marks no step current", () => {
    const [guard] = yourModules(startOf({ start: { githubConnected: true } }), NO_PROFILE);

    expect(guard?.gives).toBe("See what your AI coding agents and Repos are exposed to.");
    expect(guard?.steps.map(({ words, href, done }) => [words, href, done])).toEqual([
      ["Connect GitHub", "/setup#setup-github", true],
      ["Choose Repos", "/setup#setup-repos", false],
      ["See the first Scan's Findings", "/findings?module=guard", false],
      ["Turn on the agent hook", "/setup#setup-hook", false],
      ["Add a Laptop profile", "/setup#setup-laptop-profiles", false],
    ]);
    expect(guard).not.toHaveProperty("current");
  });

  it("gives Patch's and Vouch's steps their links", () => {
    const cards = yourModules(
      startOf({ start: { productAdded: true }, overview: CATALOGUE_ON }),
      NO_PROFILE,
    );
    expect(
      cards
        .filter((card) => card.module !== "guard")
        .map((card) => card.steps.map(({ words, href }) => [words, href])),
    ).toEqual([
      [
        ["Connect GitHub", "/setup#setup-github"],
        ["Add a Product", "/products"],
        ["See its vulnerability Findings", "/findings?module=patch"],
      ],
      [
        ["Turn on a Catalogue", "/setup#setup-catalogues"],
        ['See "Are we ready for the audit?" and its Gaps', "/overview#audit"],
      ],
    ]);
  });
});

const getToken = async () => "session-token" as string | null;

describe("readModulesStart", () => {
  it("reads only the first-day start read and the Overview, once each", async () => {
    serve({
      firstDayStart: () => json(200, { ...NO_START, githubConnected: true, productAdded: true }),
      overview: () => json(200, overview({ ...GUARD_SCAN, ...HOOK_SENDING, ...CATALOGUE_ON })),
    });

    expect(await readModulesStart(getToken)).toEqual({
      githubConnected: true,
      reposChosen: false,
      guardScanRun: true,
      patchScanRun: false,
      hookSending: true,
      productAdded: true,
      catalogueOn: true,
    } satisfies TeamStart);
    expect(fetchMock.mock.calls.map(([url]) => String(url)).sort()).toEqual([
      "/api/me/first-day/start",
      "/api/overview",
    ]);
  });

  it.each([
    ["refused", () => json(500, { error: "down" })],
    ["refused as no Team", () => json(403, { error: "No team" })],
    ["in a shape it doesn't know", () => json(200, { productAdded: "yes" })],
    [
      "not answered",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("counts both reads' facts as not done when each is %s", async (_, answer) => {
    serve({ firstDayStart: answer, overview: answer });

    expect(await readModulesStart(getToken)).toEqual(modulesStart(null, null));
  });

  it("keeps the start read's facts when only the Overview is refused", async () => {
    serve({
      firstDayStart: () => json(200, { ...NO_START, githubConnected: true }),
      overview: () => json(500, { error: "down" }),
    });

    expect(await readModulesStart(getToken)).toEqual({
      ...modulesStart(null, null),
      githubConnected: true,
    });
  });

  it.each(["firstDayStart", "overview"] as const)(
    "answers session-ended when the %s read's session ended, so the shell signs out",
    async (ended) => {
      serve({
        firstDayStart: () => json(200, NO_START),
        overview: () => json(200, overview()),
        [ended]: () => json(401, { error: "signed out" }),
      });

      expect(await readModulesStart(getToken)).toEqual({ kind: "session-ended" });
    },
  );
});
