// Your modules on Me (#945, the owner's preview): which modules an Admin has started, from the first day's saved place
// and the Team's data, and each one's state: Set up, or how many of its steps are done. Guard's 5th step is the Admin's
// own laptop (#1214): Connect your laptop with a Laptop profile, else where to get one. How Me shows them is Me.test.tsx's.
import type { FirstDayPlace } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { NOTHING_STARTED as NOTHING, type TeamStart } from "../src/first-day.ts";
import { yourModules, type OwnLaptop } from "../src/your-modules.ts";

const at = (position: FirstDayPlace["at"], more: Partial<FirstDayPlace> = {}): FirstDayPlace => ({
  at: position,
  asked: [],
  started: [],
  ...more,
});
const STARTED_GUARD = at({ at: "offer", module: "patch" }, { started: ["guard"] });

/** An Admin with no Laptop profile, in a Team that has none. */
const NO_PROFILE: OwnLaptop = { hasLaptopProfile: false, hasDevice: false, teamHasProfiles: false };
const PROFILE_NO_DEVICE: OwnLaptop = {
  hasLaptopProfile: true,
  hasDevice: false,
  teamHasProfiles: true,
};
const PROFILE_AND_DEVICE: OwnLaptop = { ...PROFILE_NO_DEVICE, hasDevice: true };
const TEAM_HOLDS_ONE: OwnLaptop = { ...NO_PROFILE, teamHasProfiles: true };

/** Each card as "<name>: <state>", the state "Set up" or "n of m done". */
const states = (
  start: Partial<TeamStart>,
  place: unknown = null,
  conversationShows = false,
  laptop: OwnLaptop = NO_PROFILE,
) =>
  yourModules({ ...NOTHING, ...start }, place, conversationShows, laptop).map(
    (card) =>
      `${card.name}: ${card.setUp ? "Set up" : `${card.done} of ${card.steps.length} done`}`,
  );

/** Guard's 5th step: its words, its link, whether it's Done and whether it's optional. */
const laptopStep = (laptop: OwnLaptop, start: Partial<TeamStart> = { githubConnected: true }) => {
  const step = yourModules({ ...NOTHING, ...start }, null, false, laptop)[0]?.steps[4];
  return step && [step.words, step.href, step.done, step.optional];
};

describe("yourModules", () => {
  it.each<[string, Partial<TeamStart>, unknown, string[]]>([
    ["nothing started, no place", {}, null, []],
    ["nothing started, a place with none started", {}, at({ at: "ask", module: "patch" }), []],
    ["Guard started in the conversation, nothing done", {}, STARTED_GUARD, ["Guard: 0 of 5 done"]],
    [
      "GitHub connected: Guard has a step done",
      { githubConnected: true },
      null,
      ["Guard: 1 of 5 done"],
    ],
    [
      "Guard's steps done but the optional hook: Set up",
      { githubConnected: true, reposChosen: true, guardScanRun: true },
      null,
      ["Guard: Set up"],
    ],
    [
      "Guard's steps and the hook done, the optional laptop step not: Set up",
      { githubConnected: true, reposChosen: true, guardScanRun: true, hookSending: true },
      null,
      ["Guard: Set up"],
    ],
    [
      "a Catalogue on: Vouch Set up, and Guard started in the conversation, in Guard, Patch, Vouch order",
      { catalogueOn: true },
      at({ at: "end" }, { started: ["vouch", "guard"] }),
      ["Guard: 0 of 5 done", "Vouch: Set up"],
    ],
    [
      "a Product with its Scan and Repos chosen: Patch Set up, Guard part done",
      {
        githubConnected: true,
        reposChosen: true,
        productAdded: true,
        patchScanRun: true,
      },
      null,
      ["Guard: 2 of 5 done", "Patch: Set up"],
    ],
    ["only someone invited: no module", { invited: true }, null, []],
    ["a place the script no longer has reads as none", {}, { at: "nowhere" }, []],
  ])("%s", (_, start, place, expected) => {
    expect(states(start, place)).toEqual(expected);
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
      "no profile, and the Team holds one: Give yourself a Laptop profile, on Setup, never Done",
      TEAM_HOLDS_ONE,
      ["Give yourself a Laptop profile", "/setup#setup-laptop-profiles", false, true],
    ],
  ])("Guard's 5th step, with %s", (_, laptop, expected) => {
    expect(laptopStep(laptop)).toEqual(expected);
  });

  it.each<[string, OwnLaptop, string]>([
    ["a profile and no Device", PROFILE_NO_DEVICE, "Guard: 1 of 5 done"],
    ["a profile and a Device", PROFILE_AND_DEVICE, "Guard: 2 of 5 done"],
  ])("counts the laptop step among Guard's 5, with %s", (_, laptop, expected) => {
    expect(states({ githubConnected: true }, null, false, laptop)).toEqual([expected]);
  });

  it("starts Guard's card on the Admin's own Device alone: the step is Done", () => {
    expect(states({}, null, false, PROFILE_AND_DEVICE)).toEqual(["Guard: 1 of 5 done"]);
    expect(states({}, null, false, PROFILE_NO_DEVICE)).toEqual([]);
  });

  it("adds no step to Patch or Vouch", () => {
    const cards = yourModules(
      { ...NOTHING, productAdded: true, catalogueOn: true },
      null,
      false,
      PROFILE_AND_DEVICE,
    );
    expect(cards.map((card) => [card.name, card.steps.length])).toEqual([
      ["Guard", 5],
      ["Patch", 3],
      ["Vouch", 2],
    ]);
  });

  it("gives each card its one line and its steps as links, without the invite", () => {
    const [guard] = yourModules({ ...NOTHING, githubConnected: true }, null, false, NO_PROFILE);

    expect(guard?.gives).toBe("See what your AI coding agents and Repos are exposed to.");
    expect(guard?.steps.map(({ words, done }) => [words, done])).toEqual([
      ["Connect GitHub", true],
      ["Choose Repos", false],
      ["See the first Scan's Findings", false],
      ["Turn on the agent hook", false],
      ["Add a Laptop profile", false],
    ]);
  });

  it("marks the step the conversation is on, only while it shows and only on that module", () => {
    const place = at(
      { at: "step", module: "guard", step: "choose-repos" },
      { started: ["guard", "vouch"] },
    );
    const current = (shows: boolean) =>
      yourModules(NOTHING, place, shows, NO_PROFILE).map((card) => [card.name, card.current]);

    expect(current(true)).toEqual([
      ["Guard", "choose-repos"],
      ["Vouch", null],
    ]);
    expect(current(false)).toEqual([
      ["Guard", null],
      ["Vouch", null],
    ]);
    // Past the modules, the conversation is on none.
    expect(
      yourModules(NOTHING, at({ at: "invite" }, { started: ["guard"] }), true, NO_PROFILE)[0]
        ?.current,
    ).toBeNull();
  });
});
