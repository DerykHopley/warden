// An Admin's first day by module (#945): each step's link, and whether it's done, read from the Team's data the way a
// Level is. No step waits on another. How Me shows them is Me.test.tsx's; the header's pages, AppShell.test.tsx's.
import { describe, expect, it } from "vitest";
import {
  firstDaySteps,
  NOTHING_STARTED as NOTHING,
  type Step,
  type TeamStart,
} from "../src/first-day.ts";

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
  it("gives a new Team each module's line and steps, every step a link and none done", () => {
    const { cards, invite } = firstDaySteps(NOTHING);

    expect(cards.map(({ name, gives }) => [name, gives])).toEqual([
      ["Guard", "See what your AI coding agents and repos are exposed to."],
      ["Patch", "Know which shipped software has known vulnerabilities."],
      ["Vouch", "See how ready you are for an audit."],
    ]);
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
      words: "Invite your Team",
      href: "/people",
      done: false,
      optional: false,
    });
    expect(steps(NOTHING).filter((step) => step.endsWith("(done)"))).toEqual([]);
  });

  it.each<[string, Partial<TeamStart>, string[]]>([
    [
      "GitHub connected",
      { githubConnected: true },
      ["Guard: Connect GitHub", "Patch: Connect GitHub"],
    ],
    // With a Repo to build from, Patch no longer offers GitHub first.
    [
      "Repos chosen",
      { githubConnected: true, reposChosen: true },
      ["Guard: Connect GitHub", "Guard: Choose Repos"],
    ],
    ["a Scan run", { scanRun: true }, ["Guard: See the first Scan's Findings"]],
    ["the agent hook sending", { hookSending: true }, ["Guard: Turn on the agent hook"]],
    // Out of order: a Product before GitHub is connected.
    ["a Product added", { productAdded: true }, ["Patch: Add a Product"]],
    [
      "a Product added and a Scan run",
      { productAdded: true, scanRun: true },
      [
        "Guard: See the first Scan's Findings",
        "Patch: Add a Product",
        "Patch: See its vulnerability Findings",
      ],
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
});
