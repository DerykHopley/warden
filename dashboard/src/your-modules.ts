// Your modules on Me (#945, the owner's preview): an Admin's started modules, apart from the conversation, so "Guard: Set
// up" stays after the conversation moves on, ends or is hidden. A module is started once the Admin started it in the
// conversation (the saved place's `started`) or the Team has done any of its steps.
import {
  FIRST_DAY_MODULES,
  FirstDayPlace,
  type FirstDayStep,
  type Module,
} from "@warden/contracts";
import { firstDaySteps, type Step, type TeamStart } from "./first-day.ts";
import { turnAt } from "./first-day-conversation.ts";

/** What each module gives, in one line, as its card says it. */
const GIVES: Record<Module, string> = {
  guard: "See what your AI coding agents and Repos are exposed to.",
  patch: "Know which shipped software has known vulnerabilities.",
  vouch: "See how ready you are for an audit.",
};

/** One started module: its steps as the Team's start shows them, how many are done, and the conversation's step on it. */
export type ModuleCard = {
  module: Module;
  name: string;
  gives: string;
  steps: Step[];
  done: number;
  /** Every step but the optional ones is done. */
  setUp: boolean;
  /** The step the conversation is on, while it shows and is on this module; else null. */
  current: FirstDayStep | null;
};

/** The Admin's started modules, in Guard, Patch, Vouch order; none started, none. A place the script no longer has is none. */
export function yourModules(
  start: TeamStart,
  savedPlace: unknown,
  conversationShows: boolean,
): ModuleCard[] {
  const parsed = FirstDayPlace.safeParse(savedPlace);
  const place = parsed.success ? parsed.data : null;
  const on = place !== null && conversationShows ? turnAt(place, start).onModule : null;
  const { cards } = firstDaySteps(start);
  return FIRST_DAY_MODULES.flatMap((module) => {
    const { name, steps } = cards.find((card) => card.module === module)!;
    const done = steps.filter((step) => step.done).length;
    if (done === 0 && !place?.started.includes(module)) return [];
    return [
      {
        module,
        name,
        gives: GIVES[module],
        steps,
        done,
        setUp: steps.every((step) => step.done || step.optional),
        current: on?.module === module ? on.current : null,
      },
    ];
  });
}
