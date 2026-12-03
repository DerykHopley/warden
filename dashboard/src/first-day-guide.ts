// An Admin's first-day guide on Me (#945): Warden asks what the Admin wants to do, need first, and walks them through
// the matching module's steps. Click-only for now, and built so typing can join later: the script below is data, the
// view only renders messages and choices, and one pure reducer (`guide`) turns an answer, with the Team's start, into
// the next place and messages. The place is saved per person per Team, so a returning Admin carries on.
import {
  GUIDE_MODULES,
  GuidePlace,
  type GuideModule,
  type GuideStep,
  type GuideStop,
} from "@warden/contracts";
import { firstDaySteps, type Step, type TeamStart } from "./first-day.ts";

/** A page the tour names, with what it's for. */
export type TourPage = { name: string; href: string; words: string };

/** One message in the conversation: Warden's, or the person's answer. The tour's message lists the pages. */
export type GuideMessage = { from: "warden" | "person"; text: string; pages?: TourPage[] };

/**
 * One way the person can answer: an answer moves the guide (`to` is where), a link opens a page and leaves the guide
 * where it is, and hide hides the first day, which Me does.
 */
export type GuideChoice =
  | { kind: "answer"; id: string; label: string; to: GuidePlace }
  | { kind: "link"; id: string; label: string; href: string }
  | { kind: "hide"; id: string; label: string };

/**
 * What the guide shows at a place: Warden's messages, the answers (as tiles), the side ways out (quietly under them),
 * and the module the checklist beside the chat follows, with the step the guide is at, or null with no module chosen.
 */
export type GuideTurn = {
  says: GuideMessage[];
  choices: GuideChoice[];
  besides: GuideChoice[];
  checklist: { module: GuideModule; current: GuideStep | null } | null;
};

/** The guide: where it is, and the conversation so far (this visit's; a saved place keeps only where it is). */
export type GuideState = { place: GuidePlace; log: GuideMessage[] };

/** The person answered with a choice's id, or asked to start over. A typed message would join here. */
export type GuideEvent = { type: "answer"; id: string } | { type: "start-over" };

// ---------------------------------------------------------------------------------------------------------- script

const OPENING = "Hi, I'm Warden. I'll help you get your Team started, with a few quick questions.";
const WELCOME_BACK = "Welcome back. Let's carry on where you left off.";

/** Each module's question, by the person's need; what it gives, named only after a yes; and its offer. */
const MODULES: Record<
  GuideModule,
  { name: string; question: string; gives: string; offer: string; take: string }
> = {
  guard: {
    name: "Guard",
    question: "Do you build with AI coding agents?",
    gives:
      "Then Guard can secure how you build: it watches your Repos and your coding agents for what they're exposed to.",
    offer: "Shall we install it?",
    take: "Yes, install Guard",
  },
  patch: {
    name: "Patch",
    question:
      "Do you ship software others use, and want to know when it has a known vulnerability?",
    gives:
      "Then Patch can watch your Products, the software you ship, for known vulnerabilities in their Dependencies.",
    offer: "Shall we set it up?",
    take: "Yes, set up Patch",
  },
  vouch: {
    name: "Vouch",
    question: "Do you need to show an auditor you meet a standard, like TISAX or ISO 27001?",
    gives:
      "Then Vouch can show how ready your Team is for an audit, against the Catalogue you choose, such as ISA 2027.1 for TISAX.",
    offer: "Shall we set it up?",
    take: "Yes, set up Vouch",
  },
};

/** What to do on each step's page, shown until the Team has done it. */
const HINTS: Record<GuideStep, string> = {
  "connect-github":
    "On Setup, install Warden's GitHub App on your Organization. Warden only reads.",
  "choose-repos": "Pick the Repos Warden should watch. You can change them any time.",
  "first-scan": "Once the first Scan runs, its Findings show here, worst first.",
  "agent-hook":
    "Add the hook to your coding agents' settings, so Warden sees what they do. You can skip it.",
  "add-product": "Name a Product you ship and the Repos it's built from.",
  "product-findings": "Warden checks the Product's Dependencies against known vulnerabilities.",
  catalogue: "Choose the Catalogue you'll be audited against.",
  "audit-ready": "Overview answers it, with each Gap to close.",
};

const TOUR: TourPage[] = [
  {
    name: "Overview",
    href: "/overview",
    words: "where your Team is, and whether you're ready for an audit.",
  },
  {
    name: "Findings",
    href: "/findings",
    words: "what's open in your Repos, coding agents and Products, worst first.",
  },
  { name: "Products", href: "/products", words: "the software you ship, for Patch." },
  { name: "People", href: "/people", words: "who's in your Team, and inviting more." },
  { name: "Setup", href: "/setup", words: "GitHub, Repos, the agent hook and Catalogues." },
  { name: "Me", href: "/me", words: "your own first day and sessions. You're here." },
];

// ------------------------------------------------------------------------------------------------------- the guide

/** Where the guide starts: Guard's question, nothing asked or started. */
export const GUIDE_START: GuidePlace = {
  at: { at: "ask", module: "guard" },
  asked: [],
  started: [],
};

export const startGuide = (): GuideState => ({
  place: GUIDE_START,
  log: [{ from: "warden", text: OPENING }],
});

/** Whether the guide is where it starts, so Start over has nothing to do. */
export const atStart = (place: GuidePlace) => samePlace(place, GUIDE_START);

/** A saved place back into a guide; one the script no longer has (or none) starts again. */
export function resumeGuide(saved: unknown): GuideState {
  const parsed = GuidePlace.safeParse(saved);
  if (!parsed.success || atStart(parsed.data)) return startGuide();
  return { place: parsed.data, log: [{ from: "warden", text: WELCOME_BACK }] };
}

/** The one place an answer moves the guide: what Warden said and the answer join the conversation. */
export function guide(state: GuideState, event: GuideEvent, start: TeamStart): GuideState {
  if (event.type === "start-over") return startGuide();
  const turn = turnAt(state.place, start);
  const choice = [...turn.choices, ...turn.besides].find(({ id }) => id === event.id);
  if (choice?.kind !== "answer") return state;
  return {
    place: choice.to,
    log: [...state.log, ...turn.says, { from: "person", text: choice.label }],
  };
}

/** What Warden says and offers at a place, with the Team's start. */
export function turnAt(place: GuidePlace, start: TeamStart): GuideTurn {
  const position = place.at;
  const go = (at: GuidePlace["at"], more: Partial<GuidePlace> = {}): GuidePlace => ({
    ...place,
    ...more,
    at,
  });
  const answer = (id: string, label: string, to: GuidePlace): GuideChoice => ({
    kind: "answer",
    id,
    label,
    to,
  });
  const warden = (...lines: string[]): GuideMessage[] =>
    lines.map((text) => ({ from: "warden", text }));
  const tour = answer("tour", "Just show me around", go({ at: "tour", back: stopOf(position) }));
  const straightTo = (except: GuideModule | null) =>
    GUIDE_MODULES.filter((module) => module !== except).map((module) =>
      answer(
        `straight-${module}`,
        `Go straight to ${MODULES[module].name}`,
        go({ at: "offer", module }, { asked: withModule(place.asked, module) }),
      ),
    );
  const lastStarted = place.started.at(-1) ?? null;

  switch (position.at) {
    case "ask": {
      const { module } = position;
      const asked = withModule(place.asked, module);
      return {
        says: warden(MODULES[module].question),
        choices: [
          answer("yes", "Yes", go({ at: "offer", module }, { asked })),
          answer("not-now", "Not now", nextQuestion({ ...place, asked })),
        ],
        besides: [...straightTo(module), tour],
        checklist: null,
      };
    }
    case "offer": {
      const { module } = position;
      const steps = stepsOf(module, start);
      const done = steps.filter((step) => step.done).length;
      const first = steps.find((step) => !step.done) ?? steps[0]!;
      return {
        says: warden(
          MODULES[module].gives,
          MODULES[module].offer,
          done > 0
            ? `Your Team has done ${done} of its ${steps.length} steps already.`
            : `It's ${steps.length} short steps, and none waits on another.`,
        ),
        choices: [
          answer(
            "take",
            MODULES[module].take,
            go(
              { at: "step", module, step: first.id as GuideStep },
              { started: withModule(place.started, module) },
            ),
          ),
          answer("not-now", "Not now", nextQuestion(place)),
        ],
        besides: [...straightTo(module), tour],
        checklist: { module, current: null },
      };
    }
    case "step": {
      const { module } = position;
      const steps = stepsOf(module, start);
      // A step the Team's steps no longer list (Patch's GitHub, once Repos are chosen) is the module's first.
      const index = Math.max(
        0,
        steps.findIndex(({ id }) => id === position.step),
      );
      const step = steps[index]!;
      const next = steps[index + 1];
      const name = MODULES[module].name;
      return {
        says: warden(
          `${name}, step ${index + 1} of ${steps.length}: ${step.words}${step.optional ? " (optional)" : ""}`,
          step.done ? "Your Team has done this already." : HINTS[step.id as GuideStep],
        ),
        choices: [
          {
            kind: "link",
            id: "there",
            label: step.done ? "Open it again" : "Take me there",
            href: step.href,
          },
          next
            ? answer(
                "next",
                step.done ? "Next step" : "Skip to the next step",
                go({ at: "step", module, step: next.id as GuideStep }),
              )
            : answer("next", `I'm done with ${name}`, nextQuestion(place)),
        ],
        besides: [...straightTo(module), tour],
        checklist: { module, current: step.id as GuideStep },
      };
    }
    case "tour":
      return {
        says: [
          { from: "warden", text: "Here's what each page is for:", pages: TOUR },
          ...warden("Shall we carry on with the questions?"),
        ],
        choices: [answer("carry-on", "Carry on", go(position.back))],
        besides: [],
        checklist: checklistOf(position.back, lastStarted),
      };
    case "invite": {
      const invite = firstDaySteps(start).invite;
      return {
        says: warden(
          place.started.length > 0
            ? `That's ${listed(place.started.map((module) => MODULES[module].name))} started.`
            : "That's the questions. You can start any of them later, from here or from Setup.",
          "Invite your Team?",
          invite.done
            ? "Your Team already has others in it. You can invite more on People."
            : "Warden works best with your Team in it.",
        ),
        choices: [
          {
            kind: "link",
            id: "invite",
            label: invite.done ? "Open People" : "Invite on People",
            href: invite.href,
          },
          answer("not-now", invite.done ? "Next" : "Not now", go({ at: "end" })),
        ],
        besides: [...straightTo(null), tour],
        checklist: checklistOf(position, lastStarted),
      };
    }
    case "end":
      return {
        says: warden("What next?"),
        choices: [
          ...GUIDE_MODULES.filter((module) => !place.started.includes(module)).map((module) =>
            answer(
              `start-${module}`,
              `Start ${MODULES[module].name}`,
              go({ at: "offer", module }, { asked: withModule(place.asked, module) }),
            ),
          ),
          { kind: "hide", id: "hide", label: "I know my way around: hide this" },
        ],
        besides: [tour],
        checklist: checklistOf(position, lastStarted),
      };
  }
}

/** The module's steps as the Team's start shows them, done marks and all. */
export function stepsOf(module: GuideModule, start: TeamStart): Step[] {
  return firstDaySteps(start).cards.find((card) => card.module === module)!.steps;
}

export const moduleName = (module: GuideModule) => MODULES[module].name;

/** After a module: the first question not yet asked, or the invite once all three are. */
function nextQuestion(place: GuidePlace): GuidePlace {
  const module = GUIDE_MODULES.find((each) => !place.asked.includes(each));
  return { ...place, at: module ? { at: "ask", module } : { at: "invite" } };
}

/** The checklist follows the module a stop is about, or else the last one started. */
function checklistOf(stop: GuideStop, lastStarted: GuideModule | null): GuideTurn["checklist"] {
  if (stop.at === "offer") return { module: stop.module, current: null };
  if (stop.at === "step") return { module: stop.module, current: stop.step };
  return lastStarted ? { module: lastStarted, current: null } : null;
}

/** The stop the tour goes back to: the place itself, as the tour is never offered from the tour. */
const stopOf = (position: GuidePlace["at"]): GuideStop =>
  position.at === "tour" ? position.back : position;

const withModule = (modules: GuideModule[], module: GuideModule) =>
  modules.includes(module) ? modules : [...modules, module];

const samePlace = (a: GuidePlace, b: GuidePlace) => JSON.stringify(a) === JSON.stringify(b);

/** "Guard", "Guard and Vouch", "Guard, Patch and Vouch". */
const listed = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
