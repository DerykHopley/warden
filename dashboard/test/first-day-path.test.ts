// Every Role's first day as one path (spec #1275, slice 5b, #1337): its numbered steps, each step's done-check read
// from the start read, the current step, the step Me opens at, and the header pages the path has reached. How Me shows
// the path and how the header follows it are Me.test.tsx's and AppShell.test.tsx's; which pages the header shows over
// the start read is here too (adminHeaderShows, firstDayHeaderShows).
import type { FirstDayStartBody, Role } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import {
  adminHeaderShows,
  firstDayPath,
  firstDayHeaderShows,
  pageReached,
  stepsBeside,
  type FirstDayPath,
  type PathStepId,
} from "../src/first-day-path.ts";
import { GITHUB_ANCHOR } from "../src/github-setup.ts";

const NOTHING: FirstDayStartBody = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
  findingsSeen: false,
  inviteSkipped: false,
};
const start = (facts: Partial<FirstDayStartBody> = {}): FirstDayStartBody => ({
  ...NOTHING,
  ...facts,
});

const ADMIN_DONE = start({
  githubConnected: true,
  reposChosen: true,
  scanRun: true,
  invited: true,
});

describe("firstDayPath's steps for a Team that has started nothing", () => {
  const memberSteps = [
    {
      id: "see-findings",
      number: 1,
      title: "See your Team's Findings",
      page: "/findings",
      href: "/findings",
      done: false,
      optional: false,
      waiting: true,
      skipped: false,
    },
    {
      id: "link-laptop",
      number: 2,
      title: "Link your laptop",
      page: "/me",
      href: "/me#connect-laptop",
      done: false,
      optional: true,
      waiting: false,
      skipped: false,
    },
  ];
  const adminStep = { waiting: false, skipped: false };

  it.each<[Role, object[]]>([
    [
      "admin",
      [
        {
          id: "connect-github",
          number: 1,
          title: "Connect GitHub",
          page: "/setup",
          href: `/setup#${GITHUB_ANCHOR}`,
          done: false,
          optional: false,
          ...adminStep,
        },
        {
          id: "choose-repos",
          number: 2,
          title: "Choose Repos",
          page: "/setup",
          href: "/setup#setup-repos",
          done: false,
          optional: false,
          ...adminStep,
        },
        {
          id: "first-scan",
          number: 3,
          title: "Run your first Scan",
          page: "/setup",
          href: "/setup#setup-repos",
          done: false,
          optional: false,
          ...adminStep,
        },
        {
          id: "invite",
          number: 4,
          title: "Invite your Team",
          page: "/people",
          href: "/people",
          done: false,
          optional: false,
          ...adminStep,
        },
      ],
    ],
    // A Lead's steps are a Member's: the Lead's Overview line is the Next list's (slice 8), not the path's.
    ["lead", memberSteps],
    ["member", memberSteps],
  ])("%s", (role, steps) => {
    expect(firstDayPath(role, NOTHING).steps).toEqual(steps);
  });
});

describe("firstDayPath's state over the Team's start", () => {
  it.each<
    [
      string,
      Role,
      Partial<FirstDayStartBody>,
      boolean,
      PathStepId[],
      PathStepId | null,
      PathStepId | null,
      boolean,
    ]
  >([
    // who, role, start, laptopLinked, the steps done, current, opensAt, done
    [
      "an Admin, nothing started",
      "admin",
      {},
      false,
      [],
      "connect-github",
      "connect-github",
      false,
    ],
    [
      "an Admin, GitHub connected",
      "admin",
      { githubConnected: true },
      false,
      ["connect-github"],
      "choose-repos",
      "choose-repos",
      false,
    ],
    [
      "an Admin, Repos chosen",
      "admin",
      { githubConnected: true, reposChosen: true },
      false,
      ["connect-github", "choose-repos"],
      "first-scan",
      "first-scan",
      false,
    ],
    [
      "an Admin, a Scan run",
      "admin",
      { githubConnected: true, reposChosen: true, scanRun: true },
      false,
      ["connect-github", "choose-repos", "first-scan"],
      "invite",
      "invite",
      false,
    ],
    // A required step done out of order doesn't move the current step.
    [
      "an Admin, invited but no Scan",
      "admin",
      { githubConnected: true, reposChosen: true, invited: true },
      false,
      ["connect-github", "choose-repos", "invite"],
      "first-scan",
      "first-scan",
      false,
    ],
    // GitHub uninstalled after a Scan: the done-checks read today's data.
    [
      "an Admin, a Scan but no GitHub link",
      "admin",
      { scanRun: true },
      false,
      ["first-scan"],
      "connect-github",
      "connect-github",
      false,
    ],
    // A Finding alone isn't a Scan run; only scanRun is the check.
    [
      "an Admin, a Finding and a Product but no Scan",
      "admin",
      { githubConnected: true, reposChosen: true, hasFinding: true, productAdded: true },
      false,
      ["connect-github", "choose-repos"],
      "first-scan",
      "first-scan",
      false,
    ],
    [
      "an Admin, every step done",
      "admin",
      ADMIN_DONE,
      false,
      ["connect-github", "choose-repos", "first-scan", "invite"],
      null,
      null,
      true,
    ],
    // #1533: an Admin who skipped inviting is done with step 4, as one who invited is.
    [
      "an Admin who skipped inviting after a Scan",
      "admin",
      { githubConnected: true, reposChosen: true, scanRun: true, inviteSkipped: true },
      false,
      ["connect-github", "choose-repos", "first-scan", "invite"],
      null,
      null,
      true,
    ],
    [
      "an Admin who skipped inviting before a Scan",
      "admin",
      { githubConnected: true, reposChosen: true, inviteSkipped: true },
      false,
      ["connect-github", "choose-repos", "invite"],
      "first-scan",
      "first-scan",
      false,
    ],
    // #1533: before the Team's first Scan, step 1 waits: still current, but Me opens at step 2.
    ["a Member before a Scan", "member", {}, false, [], "see-findings", "link-laptop", false],
    ["a Lead before a Scan", "lead", {}, false, [], "see-findings", "link-laptop", false],
    // The optional step done first: the waiting step still holds the path, and is the one left to open at.
    [
      "a Member before a Scan, laptop linked",
      "member",
      {},
      true,
      ["link-laptop"],
      "see-findings",
      "see-findings",
      false,
    ],
    // #1533: a Scan the person hasn't seen yet isn't step 1 done; the path opens there.
    [
      "a Member after a Scan, Findings not opened",
      "member",
      { scanRun: true },
      false,
      [],
      "see-findings",
      "see-findings",
      false,
    ],
    [
      "a Lead after a Scan, Findings not opened",
      "lead",
      { scanRun: true },
      false,
      [],
      "see-findings",
      "see-findings",
      false,
    ],
    [
      "a Lead after a Scan, Findings not opened, laptop linked",
      "lead",
      { scanRun: true },
      true,
      ["link-laptop"],
      "see-findings",
      "see-findings",
      false,
    ],
    // The optional step never holds `done`, but Me still opens at it.
    [
      "a Member who opened Findings",
      "member",
      { scanRun: true, findingsSeen: true },
      false,
      ["see-findings"],
      null,
      "link-laptop",
      true,
    ],
    [
      "a Lead who opened Findings",
      "lead",
      { scanRun: true, findingsSeen: true },
      false,
      ["see-findings"],
      null,
      "link-laptop",
      true,
    ],
    [
      "a Member who opened Findings, laptop linked",
      "member",
      { scanRun: true, findingsSeen: true },
      true,
      ["see-findings", "link-laptop"],
      null,
      null,
      true,
    ],
    [
      "a Lead who opened Findings, laptop linked",
      "lead",
      { scanRun: true, findingsSeen: true },
      true,
      ["see-findings", "link-laptop"],
      null,
      null,
      true,
    ],
  ])("%s", (_who, role, facts, laptopLinked, doneIds, current, opensAt, done) => {
    const path = firstDayPath(role, start(facts), laptopLinked);

    expect(path.steps.filter((step) => step.done).map(({ id }) => id)).toEqual(doneIds);
    expect(path.current?.id ?? null).toBe(current);
    expect(path.opensAt?.id ?? null).toBe(opensAt);
    expect(path.done).toBe(done);
    // current and opensAt are the path's own steps, not copies.
    if (path.current) expect(path.steps).toContain(path.current);
    if (path.opensAt) expect(path.steps).toContain(path.opensAt);
  });

  it("takes laptopLinked as false when Me doesn't pass it", () => {
    const path = firstDayPath("member", start({ scanRun: true, findingsSeen: true }));

    expect(path.steps.find(({ id }) => id === "link-laptop")?.done).toBe(false);
    expect(path.opensAt?.id).toBe("link-laptop");
  });
});

// #1533: which step waits on the Admin's first Scan, and which was skipped rather than done.
describe("waiting and skipped steps", () => {
  const step = (role: Role, facts: Partial<FirstDayStartBody>, id: PathStepId) =>
    firstDayPath(role, start(facts)).steps.find((s) => s.id === id);

  it.each<[string, Role, Partial<FirstDayStartBody>, boolean]>([
    ["a Member before a Scan", "member", {}, true],
    ["a Lead before a Scan", "lead", {}, true],
    ["a Lead after a Scan", "lead", { scanRun: true }, false],
    ["a Lead who opened Findings", "lead", { scanRun: true, findingsSeen: true }, false],
  ])("step 1 waits for %s: %s", (_who, role, facts, waiting) => {
    expect(step(role, facts, "see-findings")?.waiting).toBe(waiting);
  });

  it("never marks an Admin's step waiting, nor a Member's optional one", () => {
    const steps = [
      ...firstDayPath("admin", NOTHING).steps,
      ...firstDayPath("member", NOTHING).steps.slice(1),
    ];
    expect(steps.map(({ waiting }) => waiting)).toEqual([false, false, false, false, false]);
  });

  it.each<[string, Partial<FirstDayStartBody>, boolean, boolean]>([
    ["skipped, no one invited", { inviteSkipped: true }, true, true],
    ["skipped, then someone joined", { inviteSkipped: true, invited: true }, true, false],
    ["invited, never skipped", { invited: true }, true, false],
    ["neither", {}, false, false],
  ])("the Admin's step 4, %s", (_what, facts, done, skipped) => {
    expect(step("admin", facts, "invite")).toMatchObject({ done, skipped });
  });
});

describe("the Admin's step 3", () => {
  const firstScan = (facts: Partial<FirstDayStartBody>) =>
    firstDayPath("admin", start(facts)).steps.find(({ id }) => id === "first-scan");

  it("runs the first Scan on Setup before a Scan", () => {
    expect(firstScan({ githubConnected: true, reposChosen: true })).toMatchObject({
      title: "Run your first Scan",
      page: "/setup",
      href: "/setup#setup-repos",
      done: false,
    });
  });

  it("sees the Findings once a Scan ran", () => {
    expect(firstScan({ githubConnected: true, reposChosen: true, scanRun: true })).toMatchObject({
      title: "See your Findings",
      page: "/findings",
      href: "/findings",
      done: true,
    });
  });
});

describe("pageReached", () => {
  const PAGES = ["/findings", "/overview", "/products", "/people", "/setup", "/me"];
  const EVERY_PAGE = PAGES;

  it.each<[string, FirstDayPath | null, boolean, string[]]>([
    ["the start isn't read yet", null, true, ["/me"]],
    ["a new Team's Admin", firstDayPath("admin", NOTHING), true, ["/setup", "/me"]],
    [
      "an Admin at step 4",
      firstDayPath("admin", start({ githubConnected: true, reposChosen: true, scanRun: true })),
      true,
      ["/findings", "/people", "/setup", "/me"],
    ],
    // Step 3 before a Scan is done on Setup, so Findings waits for the Scan.
    [
      "an Admin at step 3",
      firstDayPath("admin", start({ githubConnected: true, reposChosen: true, invited: true })),
      true,
      ["/setup", "/me"],
    ],
    ["a Member before a Scan", firstDayPath("member", NOTHING), true, ["/findings", "/me"]],
    ["a Lead before a Scan", firstDayPath("lead", NOTHING), true, ["/findings", "/me"]],
    ["an Admin whose path is done", firstDayPath("admin", ADMIN_DONE), true, EVERY_PAGE],
    // #1533: a Lead whose Team has a Scan but who hasn't opened Findings is still at step 1. Their header doesn't follow
    // it: it shows every page once the Team has a Scan (firstDayHeaderShows, below).
    [
      "a Lead after a Scan, Findings not opened",
      firstDayPath("lead", start({ scanRun: true })),
      true,
      ["/findings", "/me"],
    ],
    [
      "a Member whose path is done",
      firstDayPath("member", start({ scanRun: true, findingsSeen: true })),
      true,
      EVERY_PAGE,
    ],
    [
      "an Admin who skipped inviting",
      firstDayPath(
        "admin",
        start({ githubConnected: true, reposChosen: true, scanRun: true, inviteSkipped: true }),
      ),
      true,
      EVERY_PAGE,
    ],
    // Hidden ("show every page"): every page, wherever the path is, read or not.
    ["a new Team's Admin who hid the first day", firstDayPath("admin", NOTHING), false, EVERY_PAGE],
    ["a hidden first day before the start is read", null, false, EVERY_PAGE],
  ])("%s", (_who, path, firstDayShown, reached) => {
    expect(PAGES.filter((page) => pageReached(page, path, firstDayShown))).toEqual(reached);
  });
});

// The pages the path reaches are pageReached's (above); here, what the header adds to them.
describe("adminHeaderShows", () => {
  const PAGES = ["/findings", "/overview", "/products", "/people", "/setup", "/me"];

  it.each<[string, FirstDayStartBody | null, string[]]>([
    ["the start isn't read yet", null, ["/me"]],
    ["a new Team's Admin, with no Finding", NOTHING, ["/setup", "/me"]],
    // #951: a Spot run's Finding, before any Scan, keeps the Findings link the path hasn't reached yet.
    [
      "an Admin whose Team's only Finding came from a Spot run",
      start({ hasFinding: true }),
      ["/findings", "/setup", "/me"],
    ],
    // A solo Admin who has scanned is mid-path by design: a Scan or a Finding alone doesn't make the Team established.
    [
      "an Admin who connected GitHub, chose Repos and scanned, with no one invited",
      start({ githubConnected: true, reposChosen: true, scanRun: true, hasFinding: true }),
      ["/findings", "/people", "/setup", "/me"],
    ],
    // #1376: an established Team (a Product, or a second person) isn't trimmed, whatever step the path is at.
    ["an Admin whose Team has a Product and nothing else", start({ productAdded: true }), PAGES],
    [
      "an Admin whose Team has a second person, GitHub connected and Repos chosen, but no Scan",
      start({ githubConnected: true, reposChosen: true, invited: true }),
      PAGES,
    ],
    [
      "an Admin whose Team has Scans, Findings and a second person, but no GitHub installation",
      start({ scanRun: true, hasFinding: true, invited: true }),
      PAGES,
    ],
  ])("%s", (_who, read, shown) => {
    expect(PAGES.filter((page) => adminHeaderShows(page, read))).toEqual(shown);
  });
});

// A Member's and a Lead's header trims on the Team's first Scan, not on their own step 1 (#1533 review): opening the
// Findings moves their path on, but never adds a header page, so no one loses one they had before #1533.
describe("firstDayHeaderShows for a Member and a Lead", () => {
  const PAGES = ["/findings", "/overview", "/products", "/people", "/setup", "/me"];

  it.each<[string, Role | null, FirstDayStartBody | null, string[]]>([
    ["no Role yet", null, start({ scanRun: true }), ["/me"]],
    ["the start isn't read yet", "member", null, ["/me"]],
    ["a Member before a Scan", "member", NOTHING, ["/findings", "/me"]],
    ["a Lead before a Scan", "lead", NOTHING, ["/findings", "/me"]],
    ["a Lead whose Team has a Scan, Findings not opened", "lead", start({ scanRun: true }), PAGES],
    [
      "a Member whose Team has a Scan, Findings not opened",
      "member",
      start({ scanRun: true }),
      PAGES,
    ],
    ["a Lead who opened the Findings", "lead", start({ scanRun: true, findingsSeen: true }), PAGES],
  ])("%s", (_who, role, read, shown) => {
    expect(PAGES.filter((page) => firstDayHeaderShows(page, role, read))).toEqual(shown);
  });
});

describe("stepsBeside", () => {
  const path = firstDayPath("admin", start({ githubConnected: true }));
  const ids = (id: PathStepId) => {
    const { previous, next } = stepsBeside(path, id);
    return [previous?.id ?? null, next?.id ?? null];
  };

  it("gives no previous step before step 1 and no next step after the last", () => {
    expect(ids("connect-github")).toEqual([null, "choose-repos"]);
    expect(ids("invite")).toEqual(["first-scan", null]);
  });

  it("gives the neighbours in between", () => {
    expect(ids("choose-repos")).toEqual(["connect-github", "first-scan"]);
    expect(ids("first-scan")).toEqual(["choose-repos", "invite"]);
  });

  it("works on a Member's path too", () => {
    const member = firstDayPath("member", NOTHING);
    expect(stepsBeside(member, "see-findings")).toEqual({ previous: null, next: member.steps[1] });
    expect(stepsBeside(member, "link-laptop")).toEqual({ previous: member.steps[0], next: null });
  });

  it("gives no neighbours for a step that isn't on this Role's path", () => {
    expect(stepsBeside(firstDayPath("member", NOTHING), "invite")).toEqual({
      previous: null,
      next: null,
    });
  });

  it("never moves the current step: looking at a step isn't stored", () => {
    const before = structuredClone(path);
    for (const { id } of path.steps) stepsBeside(path, id);

    expect(path.current?.id).toBe("choose-repos");
    expect(path).toEqual(before);
  });
});
