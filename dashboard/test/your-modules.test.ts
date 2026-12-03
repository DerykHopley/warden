// Your modules on Me (#945, the owner's preview): which modules an Admin has started, from the first day's saved place
// and the Team's data, and each one's state: Set up, or how many of its steps are done. How Me shows them is Me.test.tsx's.
import type { FirstDayPlace } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { NOTHING_STARTED as NOTHING, type TeamStart } from "../src/first-day.ts";
import { yourModules } from "../src/your-modules.ts";

const at = (position: FirstDayPlace["at"], more: Partial<FirstDayPlace> = {}): FirstDayPlace => ({
  at: position,
  asked: [],
  started: [],
  ...more,
});
const STARTED_GUARD = at({ at: "offer", module: "patch" }, { started: ["guard"] });

/** Each card as "<name>: <state>", the state "Set up" or "n of m done". */
const states = (start: Partial<TeamStart>, place: unknown = null, conversationShows = false) =>
  yourModules({ ...NOTHING, ...start }, place, conversationShows).map(
    (card) =>
      `${card.name}: ${card.setUp ? "Set up" : `${card.done} of ${card.steps.length} done`}`,
  );

describe("yourModules", () => {
  it.each<[string, Partial<TeamStart>, unknown, string[]]>([
    ["nothing started, no place", {}, null, []],
    ["nothing started, a place with none started", {}, at({ at: "ask", module: "patch" }), []],
    ["Guard started in the conversation, nothing done", {}, STARTED_GUARD, ["Guard: 0 of 4 done"]],
    [
      "GitHub connected: Guard has a step done",
      { githubConnected: true },
      null,
      ["Guard: 1 of 4 done"],
    ],
    [
      "Guard's steps done but the optional hook: Set up",
      { githubConnected: true, reposChosen: true, guardScanRun: true },
      null,
      ["Guard: Set up"],
    ],
    [
      "a Catalogue on: Vouch Set up, and Guard started in the conversation, in Guard, Patch, Vouch order",
      { catalogueOn: true },
      at({ at: "end" }, { started: ["vouch", "guard"] }),
      ["Guard: 0 of 4 done", "Vouch: Set up"],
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
      ["Guard: 2 of 4 done", "Patch: Set up"],
    ],
    ["only someone invited: no module", { invited: true }, null, []],
    ["a place the script no longer has reads as none", {}, { at: "nowhere" }, []],
  ])("%s", (_, start, place, expected) => {
    expect(states(start, place)).toEqual(expected);
  });

  it("gives each card its one line and its steps as links, without the invite", () => {
    const [guard] = yourModules({ ...NOTHING, githubConnected: true }, null, false);

    expect(guard?.gives).toBe("See what your AI coding agents and Repos are exposed to.");
    expect(guard?.steps.map(({ words, done }) => [words, done])).toEqual([
      ["Connect GitHub", true],
      ["Choose Repos", false],
      ["See the first Scan's Findings", false],
      ["Turn on the agent hook", false],
    ]);
  });

  it("marks the step the conversation is on, only while it shows and only on that module", () => {
    const place = at(
      { at: "step", module: "guard", step: "choose-repos" },
      { started: ["guard", "vouch"] },
    );
    const current = (shows: boolean) =>
      yourModules(NOTHING, place, shows).map((card) => [card.name, card.current]);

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
      yourModules(NOTHING, at({ at: "invite" }, { started: ["guard"] }), true)[0]?.current,
    ).toBeNull();
  });
});
