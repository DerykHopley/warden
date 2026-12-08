// Your modules on Me (#945, the owner's preview): an Admin's started modules, apart from the conversation, so "Guard: Set
// up" stays after the conversation moves on, ends or is hidden. A module is started once the Admin started it in the
// conversation (the saved place's `started`) or the Team has done any of its steps. Guard's card adds a 5th step, the
// Admin's own laptop (#1214), which the conversation doesn't walk: it isn't the Team's step, so `firstDaySteps` and
// the saved place's steps don't have it.
import {
  FIRST_DAY_MODULES,
  FirstDayPlace,
  type FirstDayStep,
  type Module,
} from "@warden/contracts";
import { firstDaySteps, type Step, type TeamStart } from "./first-day.ts";
import { turnAt } from "./first-day-conversation.ts";
import { LAPTOP_PROFILES_ANCHOR } from "./laptop-profiles.ts";
import { CONNECT_LAPTOP_ANCHOR } from "./me.ts";

/** The Admin's own laptop, for Guard's 5th step. */
export type OwnLaptop = {
  /** The Admin holds a Laptop profile in the Team (Me's own read). */
  hasLaptopProfile: boolean;
  /** The Admin has at least one Device in the Team: their laptop is linked. */
  hasDevice: boolean;
  /** The Team has at least one Laptop profile, to give themselves on Setup's Laptop profiles ("Use on my laptop", #1248). */
  teamHasProfiles: boolean;
};

/**
 * Guard's 5th step, optional like the agent hook, so it never stops "Set up": with a Laptop profile, Connect your laptop
 * (Done once they have a Device); without one, where to get one, never Done.
 */
function laptopStep({ hasLaptopProfile, hasDevice, teamHasProfiles }: OwnLaptop): Step {
  const step = (id: string, words: string, href: string, done: boolean): Step => ({
    id,
    words,
    href,
    done,
    optional: true,
  });
  if (hasLaptopProfile)
    return step("connect-laptop", "Connect your laptop", `/me#${CONNECT_LAPTOP_ANCHOR}`, hasDevice);
  // Both go to Setup's Laptop profiles: there an Admin adds one, or gives one to themselves in place (#1248).
  const profiles = `/setup#${LAPTOP_PROFILES_ANCHOR}`;
  return teamHasProfiles
    ? step("give-laptop-profile", "Give yourself a Laptop profile", profiles, false)
    : step("add-laptop-profile", "Add a Laptop profile", profiles, false);
}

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
  ownLaptop: OwnLaptop,
): ModuleCard[] {
  const parsed = FirstDayPlace.safeParse(savedPlace);
  const place = parsed.success ? parsed.data : null;
  const on = place !== null && conversationShows ? turnAt(place, start).onModule : null;
  const { cards } = firstDaySteps(start);
  return FIRST_DAY_MODULES.flatMap((module) => {
    const card = cards.find((c) => c.module === module)!;
    const { name } = card;
    const steps = module === "guard" ? [...card.steps, laptopStep(ownLaptop)] : card.steps;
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
