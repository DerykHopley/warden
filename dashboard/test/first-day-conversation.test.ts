// An Admin's first day on Me (#945): the one pure reducer that turns an answer, with the Team's start, into the
// conversation's next place and messages, and a saved place back into a conversation. How Me shows it is Me.test.tsx's.
import type { FirstDayPlace } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { NOTHING_STARTED as NOTHING, type TeamStart } from "../src/first-day.ts";
import {
  converse,
  FIRST_DAY_START,
  resumeConversation,
  startConversation,
  turnAt,
  type ConversationState,
} from "../src/first-day-conversation.ts";

const at = (position: FirstDayPlace["at"], more: Partial<FirstDayPlace> = {}): FirstDayPlace => ({
  at: position,
  asked: [],
  started: [],
  ...more,
});
const stateAt = (place: FirstDayPlace): ConversationState => ({ place, log: [] });

/** The turn's answers and links, as "<id>: <label>", the side ways out after a "|". */
const choices = (place: FirstDayPlace, start: TeamStart = NOTHING) => {
  const turn = turnAt(place, start);
  return [
    ...turn.choices.map(({ id, label }) => `${id}: ${label}`),
    "|",
    ...turn.besides.map(({ id, label }) => `${id}: ${label}`),
  ];
};
const says = (place: FirstDayPlace, start: TeamStart = NOTHING) =>
  turnAt(place, start).says.map(({ text }) => text);

describe("turnAt: what Warden says and offers at each place", () => {
  it("asks about Guard first, by the person's need, with the side ways out under it", () => {
    expect(says(FIRST_DAY_START)).toEqual(["Do you build with AI coding agents?"]);
    expect(choices(FIRST_DAY_START)).toEqual([
      "yes: Yes",
      "not-now: Not now",
      "|",
      "straight-patch: Go straight to Patch",
      "straight-vouch: Go straight to Vouch",
      "pages: Just show me around",
    ]);
  });

  it.each<[string, FirstDayPlace, string[]]>([
    [
      "Patch's question",
      at({ at: "ask", module: "patch" }),
      ["Do you ship software others use, and want to know when it has a known vulnerability?"],
    ],
    [
      "Vouch's question",
      at({ at: "ask", module: "vouch" }),
      ["Do you need to show an auditor you meet a standard, like TISAX or ISO 27001?"],
    ],
    [
      "Guard's offer, for a Team that has started nothing",
      at({ at: "offer", module: "guard" }),
      [
        "Then Guard can secure how you build: it watches your Repos and your coding agents for what they're exposed to.",
        "Shall we install it?",
        "It's 4 short steps, and none waits on another.",
      ],
    ],
    [
      "Vouch's offer",
      at({ at: "offer", module: "vouch" }),
      [
        "Then Vouch can show how ready your Team is for an audit, against the Catalogue you choose, such as ISA 2027.1 for TISAX.",
        "Shall we set it up?",
        "It's 2 short steps, and none waits on another.",
      ],
    ],
    [
      "a step",
      at({ at: "step", module: "guard", step: "choose-repos" }),
      [
        "Guard, step 2 of 4: Choose Repos",
        "Pick the Repos Warden should watch. You can change them any time.",
      ],
    ],
    [
      "an optional step",
      at({ at: "step", module: "guard", step: "agent-hook" }),
      [
        "Guard, step 4 of 4: Turn on the agent hook (optional)",
        "Add the hook to your coding agents' settings, so Warden sees what they do. You can skip it.",
      ],
    ],
    [
      "the invite, with no module started",
      at({ at: "invite" }),
      [
        "That's the questions. You can start any of them later, from here or from Setup.",
        "Invite your Team?",
        "Warden works best with your Team in it.",
      ],
    ],
    [
      "the invite, with two modules started",
      at({ at: "invite" }, { started: ["guard", "vouch"] }),
      [
        "That's Guard and Vouch started.",
        "Invite your Team?",
        "Warden works best with your Team in it.",
      ],
    ],
  ])("at %s", (_name, place, lines) => {
    expect(says(place)).toEqual(lines);
  });

  it("counts the Team's done steps under an offer, from the Team's data", () => {
    const start = { ...NOTHING, githubConnected: true, reposChosen: true };

    expect(says(at({ at: "offer", module: "guard" }), start)).toContain(
      "Your Team has done 2 of its 4 steps already.",
    );
  });

  it("says a done step is done, and offers it again rather than skipping it", () => {
    const place = at({ at: "step", module: "guard", step: "connect-github" });
    const start = { ...NOTHING, githubConnected: true };

    expect(says(place, start)).toEqual([
      "Guard, step 1 of 4: Connect GitHub",
      "Your Team has done this already.",
    ]);
    expect(choices(place, start).slice(0, 2)).toEqual(["there: Open it again", "next: Next step"]);
  });

  it("links each step to its page, and ends a module's last step with the module", () => {
    const place = at({ at: "step", module: "patch", step: "product-findings" });

    expect(turnAt(place, NOTHING).choices[0]).toMatchObject({
      kind: "link",
      href: "/findings?module=patch",
      label: "Take me there",
    });
    expect(choices(place)).toEqual([
      "there: Take me there",
      "next: I'm done with Patch",
      "|",
      "straight-guard: Go straight to Guard",
      "straight-vouch: Go straight to Vouch",
      "pages: Just show me around",
    ]);
  });

  it("names the invite's link for a Team that already has others in it", () => {
    const start = { ...NOTHING, invited: true };

    expect(says(at({ at: "invite" }), start)).toContain(
      "Your Team already has others in it. You can invite more on People.",
    );
    expect(turnAt(at({ at: "invite" }), start).choices[0]).toMatchObject({
      kind: "link",
      href: "/people",
      label: "Open People",
    });
  });

  it("ends by offering each module not started, and hiding the first day", () => {
    expect(choices(at({ at: "end" }, { started: ["patch"] }))).toEqual([
      "start-guard: Start Guard",
      "start-vouch: Start Vouch",
      "hide: I know my way around: hide this",
      "|",
      "pages: Just show me around",
    ]);
  });

  it("shows each page, then asks to carry on", () => {
    const turn = turnAt(at({ at: "pages", back: { at: "ask", module: "guard" } }), NOTHING);

    expect(turn.says.map(({ text }) => text)).toEqual([
      "Here's what each page is for:",
      "Shall we carry on with the questions?",
    ]);
    expect(turn.says[0]!.pages?.map(({ name, href }) => [name, href])).toEqual([
      ["Overview", "/overview"],
      ["Findings", "/findings"],
      ["Products", "/products"],
      ["People", "/people"],
      ["Setup", "/setup"],
      ["Me", "/me"],
    ]);
    expect(choices(at({ at: "pages", back: { at: "ask", module: "guard" } }))).toEqual([
      "carry-on: Carry on",
      "|",
    ]);
  });

  it("says which module it's on, and the step it's at", () => {
    expect(turnAt(FIRST_DAY_START, NOTHING).onModule).toBeNull();
    expect(turnAt(at({ at: "offer", module: "patch" }), NOTHING).onModule).toEqual({
      module: "patch",
      current: null,
    });
    expect(
      turnAt(at({ at: "step", module: "vouch", step: "audit-ready" }), NOTHING).onModule,
    ).toEqual({ module: "vouch", current: "audit-ready" });
    // Showing the pages, it's still on the module it'll carry on with; past the modules, it's on none.
    expect(
      turnAt(
        at({ at: "pages", back: { at: "step", module: "guard", step: "first-scan" } }),
        NOTHING,
      ).onModule,
    ).toEqual({ module: "guard", current: "first-scan" });
    expect(
      turnAt(at({ at: "invite" }, { started: ["guard", "vouch"] }), NOTHING).onModule,
    ).toBeNull();
  });
});

describe("converse: the person answered, so the conversation moves on", () => {
  it.each<[string, FirstDayPlace, string, TeamStart, FirstDayPlace]>([
    [
      "yes to a question gives its module's offer",
      FIRST_DAY_START,
      "yes",
      NOTHING,
      at({ at: "offer", module: "guard" }, { asked: ["guard"] }),
    ],
    [
      "not now to a question asks the next",
      FIRST_DAY_START,
      "not-now",
      NOTHING,
      at({ at: "ask", module: "patch" }, { asked: ["guard"] }),
    ],
    [
      "not now to an offer asks the next",
      at({ at: "offer", module: "patch" }, { asked: ["guard", "patch"] }),
      "not-now",
      NOTHING,
      at({ at: "ask", module: "vouch" }, { asked: ["guard", "patch"] }),
    ],
    [
      "not now to the last question goes to the invite",
      at({ at: "ask", module: "vouch" }, { asked: ["guard", "patch"] }),
      "not-now",
      NOTHING,
      at({ at: "invite" }, { asked: ["guard", "patch", "vouch"] }),
    ],
    [
      "taking an offer starts the module at its first step",
      at({ at: "offer", module: "guard" }, { asked: ["guard"] }),
      "take",
      NOTHING,
      at(
        { at: "step", module: "guard", step: "connect-github" },
        { asked: ["guard"], started: ["guard"] },
      ),
    ],
    [
      "taking an offer starts at the first step the Team hasn't done",
      at({ at: "offer", module: "guard" }, { asked: ["guard"] }),
      "take",
      { ...NOTHING, githubConnected: true, reposChosen: true },
      at(
        { at: "step", module: "guard", step: "first-scan" },
        { asked: ["guard"], started: ["guard"] },
      ),
    ],
    [
      "next step goes to the module's next step, done or not",
      at({ at: "step", module: "guard", step: "connect-github" }, { started: ["guard"] }),
      "next",
      { ...NOTHING, reposChosen: true },
      at({ at: "step", module: "guard", step: "choose-repos" }, { started: ["guard"] }),
    ],
    [
      "done with a module asks the next question not yet asked",
      at(
        { at: "step", module: "guard", step: "agent-hook" },
        { asked: ["guard"], started: ["guard"] },
      ),
      "next",
      NOTHING,
      at({ at: "ask", module: "patch" }, { asked: ["guard"], started: ["guard"] }),
    ],
    [
      "done with the last module asked goes to the invite",
      at(
        { at: "step", module: "vouch", step: "audit-ready" },
        { asked: ["guard", "patch", "vouch"], started: ["vouch"] },
      ),
      "next",
      NOTHING,
      at({ at: "invite" }, { asked: ["guard", "patch", "vouch"], started: ["vouch"] }),
    ],
    [
      "go straight to a module gives its offer, without its question",
      FIRST_DAY_START,
      "straight-vouch",
      NOTHING,
      at({ at: "offer", module: "vouch" }, { asked: ["vouch"] }),
    ],
    [
      "after a module gone straight to, the questions carry on from the first not asked",
      at({ at: "step", module: "vouch", step: "audit-ready" }, { asked: ["vouch"] }),
      "next",
      NOTHING,
      at({ at: "ask", module: "guard" }, { asked: ["vouch"] }),
    ],
    [
      "just show me around shows the pages, keeping the place it left",
      at({ at: "step", module: "patch", step: "add-product" }, { asked: ["guard", "patch"] }),
      "pages",
      NOTHING,
      at(
        { at: "pages", back: { at: "step", module: "patch", step: "add-product" } },
        { asked: ["guard", "patch"] },
      ),
    ],
    [
      "carry on goes back to the place the pages left",
      at({ at: "pages", back: { at: "ask", module: "vouch" } }, { asked: ["guard", "patch"] }),
      "carry-on",
      NOTHING,
      at({ at: "ask", module: "vouch" }, { asked: ["guard", "patch"] }),
    ],
    [
      "not now to the invite ends the conversation",
      at({ at: "invite" }, { asked: ["guard", "patch", "vouch"] }),
      "not-now",
      NOTHING,
      at({ at: "end" }, { asked: ["guard", "patch", "vouch"] }),
    ],
    [
      "starting a module from the end gives its offer",
      at({ at: "end" }, { asked: ["guard", "patch", "vouch"], started: ["guard"] }),
      "start-patch",
      NOTHING,
      at(
        { at: "offer", module: "patch" },
        { asked: ["guard", "patch", "vouch"], started: ["guard"] },
      ),
    ],
    [
      "a module started again isn't listed twice",
      at({ at: "offer", module: "guard" }, { asked: ["guard"], started: ["guard"] }),
      "take",
      NOTHING,
      at(
        { at: "step", module: "guard", step: "connect-github" },
        { asked: ["guard"], started: ["guard"] },
      ),
    ],
  ])("%s", (_name, from, id, start, to) => {
    expect(converse(stateAt(from), { type: "answer", id }, start).place).toEqual(to);
  });

  it("adds what Warden said and the person's answer to the conversation", () => {
    const next = converse(startConversation(), { type: "answer", id: "yes" }, NOTHING);

    expect(next.log.map(({ from, text }) => `${from}: ${text}`)).toEqual([
      "warden: Hi, I'm Warden. I'll help you get your Team started, with a few quick questions.",
      "warden: Do you build with AI coding agents?",
      "person: Yes",
    ]);
  });

  it.each([
    [
      "a link, which only navigates",
      at({ at: "step", module: "guard", step: "first-scan" }),
      "there",
    ],
    ["hide, which Me does", at({ at: "end" }), "hide"],
    ["an answer this place doesn't offer", FIRST_DAY_START, "carry-on"],
  ])("changes nothing for %s", (_name, place, id) => {
    const state = stateAt(place);

    expect(converse(state, { type: "answer", id }, NOTHING)).toBe(state);
  });

  it("starts over from the first question, with a fresh conversation", () => {
    const state: ConversationState = {
      place: at({ at: "invite" }, { asked: ["guard", "patch", "vouch"], started: ["patch"] }),
      log: [{ from: "person", text: "Not now" }],
    };

    expect(converse(state, { type: "start-over" }, NOTHING)).toEqual(startConversation());
  });

  it("takes a step the Team's steps no longer list as the module's first", () => {
    // With Repos chosen, Patch drops Connect GitHub: a saved place on it shows Add a Product.
    const place = at({ at: "step", module: "patch", step: "connect-github" });
    const start = { ...NOTHING, githubConnected: true, reposChosen: true };

    expect(says(place, start)[0]).toBe("Patch, step 1 of 2: Add a Product");
    expect(turnAt(place, start).onModule).toEqual({ module: "patch", current: "add-product" });
    expect(converse(stateAt(place), { type: "answer", id: "next" }, start).place.at).toEqual({
      at: "step",
      module: "patch",
      step: "product-findings",
    });
  });
});

describe("resumeConversation: a returning Admin carries on", () => {
  it("starts with Warden's greeting and the first question when nothing is saved", () => {
    expect(resumeConversation(null)).toEqual(startConversation());
    expect(startConversation()).toEqual({
      place: FIRST_DAY_START,
      log: [
        {
          from: "warden",
          text: "Hi, I'm Warden. I'll help you get your Team started, with a few quick questions.",
        },
      ],
    });
  });

  it("carries on from a saved place, welcoming the person back", () => {
    const saved = at(
      { at: "step", module: "patch", step: "add-product" },
      { asked: ["guard", "patch"] },
    );

    expect(resumeConversation(saved)).toEqual({
      place: saved,
      log: [{ from: "warden", text: "Welcome back. Let's carry on where you left off." }],
    });
  });

  it.each([
    ["a position the script no longer has", { ...FIRST_DAY_START, at: { at: "welcome" } }],
    [
      "a step the module no longer has",
      at({ at: "step", module: "vouch", step: "connect-github" } as never),
    ],
    ["something that isn't a place", "guard"],
  ])("starts again from %s", (_name, saved) => {
    expect(resumeConversation(saved)).toEqual(startConversation());
  });
});
