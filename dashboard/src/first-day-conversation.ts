// An Admin's first day on Me (#945): Warden asks what the Admin wants to do, need first, and walks them through
// the matching module's steps. Click-only for now, and built so typing can join later: the script below is data, the
// view only renders messages and choices, and one pure reducer (`converse`) turns an answer, with the Team's start, into
// the next place and messages. The place is saved per person per Team, so a returning Admin carries on.
import {
  FIRST_DAY_MODULES,
  FirstDayPlace,
  type Module,
  type FirstDayStep,
  type FirstDayStop,
} from "@warden/contracts";
import { firstDaySteps, type Step, type TeamStart } from "./first-day.ts";

/** A page Just show me around names, with what it's for. */
export type PageNote = { name: string; href: string; words: string };

/** One message in the conversation: Warden's, or the person's answer. Just show me around's message lists the pages. */
export type FirstDayMessage = { from: "warden" | "person"; text: string; pages?: PageNote[] };

/**
 * One way the person can answer: an answer moves the conversation (`to` is where), a link opens a page and leaves the conversation
 * where it is, and hide hides the first day, which Me does.
 */
export type FirstDayChoice =
  | { kind: "answer"; id: string; label: string; to: FirstDayPlace }
  | { kind: "link"; id: string; label: string; href: string }
  | { kind: "hide"; id: string; label: string };

/**
 * What the conversation shows at a place: Warden's messages, the answers (as tiles), the side ways out (quietly under them),
 * and the module the checklist beside the chat follows, with the step the conversation is at, or null with no module chosen.
 */
export type FirstDayTurn = {
  says: FirstDayMessage[];
  choices: FirstDayChoice[];
  besides: FirstDayChoice[];
  checklist: { module: Module; current: FirstDayStep | null } | null;
};

/** The conversation: where it is, and the conversation so far (this visit's; a saved place keeps only where it is). */
export type ConversationState = { place: FirstDayPlace; log: FirstDayMessage[] };

/** The person answered with a choice's id, or asked to start over. A typed message would join here. */
export type ConversationEvent = { type: "answer"; id: string } | { type: "start-over" };

// ---------------------------------------------------------------------------------------------------------- script

const OPENING = "Hi, I'm Warden. I'll help you get your Team started, with a few quick questions.";
const WELCOME_BACK = "Welcome back. Let's carry on where you left off.";

/** Each module's question, by the person's need; what it gives, named only after a yes; and its offer. */
const MODULES: Record<
  Module,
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
const HINTS: Record<FirstDayStep, string> = {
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

const PAGE_NOTES: PageNote[] = [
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

// ------------------------------------------------------------------------------------------------------- the conversation

/** Where the conversation starts: Guard's question, nothing asked or started. */
export const FIRST_DAY_START: FirstDayPlace = {
  at: { at: "ask", module: "guard" },
  asked: [],
  started: [],
};

export const startConversation = (): ConversationState => ({
  place: FIRST_DAY_START,
  log: [{ from: "warden", text: OPENING }],
});

/** Whether the conversation is where it starts, so Start over has nothing to do. */
export const atStart = (place: FirstDayPlace) => samePlace(place, FIRST_DAY_START);

/** A saved place back into a conversation; one the script no longer has (or none) starts again. */
export function resumeConversation(saved: unknown): ConversationState {
  const parsed = FirstDayPlace.safeParse(saved);
  if (!parsed.success || atStart(parsed.data)) return startConversation();
  return { place: parsed.data, log: [{ from: "warden", text: WELCOME_BACK }] };
}

/** The one place an answer moves the conversation: what Warden said and the answer join the conversation. */
export function converse(
  state: ConversationState,
  event: ConversationEvent,
  start: TeamStart,
): ConversationState {
  if (event.type === "start-over") return startConversation();
  const turn = turnAt(state.place, start);
  const choice = [...turn.choices, ...turn.besides].find(({ id }) => id === event.id);
  if (choice?.kind !== "answer") return state;
  return {
    place: choice.to,
    log: [...state.log, ...turn.says, { from: "person", text: choice.label }],
  };
}

/** What Warden says and offers at a place, with the Team's start. */
export function turnAt(place: FirstDayPlace, start: TeamStart): FirstDayTurn {
  const position = place.at;
  const go = (at: FirstDayPlace["at"], more: Partial<FirstDayPlace> = {}): FirstDayPlace => ({
    ...place,
    ...more,
    at,
  });
  const answer = (id: string, label: string, to: FirstDayPlace): FirstDayChoice => ({
    kind: "answer",
    id,
    label,
    to,
  });
  const warden = (...lines: string[]): FirstDayMessage[] =>
    lines.map((text) => ({ from: "warden", text }));
  const showAround = answer(
    "pages",
    "Just show me around",
    go({ at: "pages", back: stopOf(position) }),
  );
  const straightTo = (except: Module | null) =>
    FIRST_DAY_MODULES.filter((module) => module !== except).map((module) =>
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
        besides: [...straightTo(module), showAround],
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
              { at: "step", module, step: first.id as FirstDayStep },
              { started: withModule(place.started, module) },
            ),
          ),
          answer("not-now", "Not now", nextQuestion(place)),
        ],
        besides: [...straightTo(module), showAround],
        checklist: { module, current: null },
      };
    }
    case "step": {
      const { module } = position;
      const steps = stepsOf(module, start);
      // A step the Team's steps no longer list (Patch's Connect GitHub once it's connected, or Choose Repos once Repos
      // are chosen) is the module's first.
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
          step.done ? "Your Team has done this already." : HINTS[step.id as FirstDayStep],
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
                go({ at: "step", module, step: next.id as FirstDayStep }),
              )
            : answer("next", `I'm done with ${name}`, nextQuestion(place)),
        ],
        besides: [...straightTo(module), showAround],
        checklist: { module, current: step.id as FirstDayStep },
      };
    }
    case "pages":
      return {
        says: [
          { from: "warden", text: "Here's what each page is for:", pages: PAGE_NOTES },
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
        besides: [...straightTo(null), showAround],
        checklist: checklistOf(position, lastStarted),
      };
    }
    case "end":
      return {
        says: warden("What next?"),
        choices: [
          ...FIRST_DAY_MODULES.filter((module) => !place.started.includes(module)).map((module) =>
            answer(
              `start-${module}`,
              `Start ${MODULES[module].name}`,
              go({ at: "offer", module }, { asked: withModule(place.asked, module) }),
            ),
          ),
          { kind: "hide", id: "hide", label: "I know my way around: hide this" },
        ],
        besides: [showAround],
        checklist: checklistOf(position, lastStarted),
      };
  }
}

/** The module's steps as the Team's start shows them, done marks and all. */
export function stepsOf(module: Module, start: TeamStart): Step[] {
  return firstDaySteps(start).cards.find((card) => card.module === module)!.steps;
}

export const moduleName = (module: Module) => MODULES[module].name;

/** After a module: the first question not yet asked, or the invite once all three are. */
function nextQuestion(place: FirstDayPlace): FirstDayPlace {
  const module = FIRST_DAY_MODULES.find((each) => !place.asked.includes(each));
  return { ...place, at: module ? { at: "ask", module } : { at: "invite" } };
}

/** The checklist follows the module a stop is about, or else the last one started. */
function checklistOf(stop: FirstDayStop, lastStarted: Module | null): FirstDayTurn["checklist"] {
  if (stop.at === "offer") return { module: stop.module, current: null };
  if (stop.at === "step") return { module: stop.module, current: stop.step };
  return lastStarted ? { module: lastStarted, current: null } : null;
}

/** The stop Carry on goes back to: the place itself, as the pages are never offered from the pages. */
const stopOf = (position: FirstDayPlace["at"]): FirstDayStop =>
  position.at === "pages" ? position.back : position;

const withModule = (modules: Module[], module: Module) =>
  modules.includes(module) ? modules : [...modules, module];

const samePlace = (a: FirstDayPlace, b: FirstDayPlace) => JSON.stringify(a) === JSON.stringify(b);

/** "Guard", "Guard and Vouch", "Guard, Patch and Vouch". */
const listed = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
