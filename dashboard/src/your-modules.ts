// Your modules on Me (#945, the owner's preview): an Admin's started modules, so "Guard: Set up" stays once the first
// day is done or hidden. A module is started once the Team has done any of its steps, read from the Team's data alone
// (#1358): no saved place starts one. Its facts come from two reads (#1391): the first-day start read, and the
// Overview for each module's last Scan, the agent hook and the audit answer. Guard's card adds a 5th step, the Admin's
// own laptop (#1214): it isn't the Team's step.
import {
  FIRST_DAY_MODULES,
  type FirstDayStartBody,
  type Module,
  type OverviewBody,
} from "@warden/contracts";
import type { GetToken } from "./api.ts";
import { moduleWithTag } from "./finding-words.ts";
import { GITHUB_ANCHOR, REPOS_ANCHOR } from "./github-setup.ts";
import { HOOK_ANCHOR } from "./hook.ts";
import { LAPTOP_PROFILES_ANCHOR } from "./laptop-profiles.ts";
import { CONNECT_LAPTOP_ANCHOR, fetchFirstDayStart } from "./me.ts";
import { AUDIT_ANCHOR, fetchOverview } from "./overview.ts";
import { CATALOGUES_ANCHOR } from "./vouch.ts";

/** What the Team has started, for its modules' steps, each true once done. */
export type TeamStart = {
  githubConnected: boolean;
  reposChosen: boolean;
  /** Each module's own Scan: saving a Product runs a Patch Scan, which isn't Guard's first. */
  guardScanRun: boolean;
  patchScanRun: boolean;
  /** The agent hook has sent an event in the Overview's period. */
  hookSending: boolean;
  productAdded: boolean;
  catalogueOn: boolean;
};

/**
 * The Team's start from the two reads' answers, each null when it was refused, not answered or answered in a shape it
 * doesn't know: its facts then count as not done, so their steps still show, as links.
 */
export function modulesStart(
  start: FirstDayStartBody | null,
  overview: OverviewBody | null,
): TeamStart {
  return {
    githubConnected: start?.githubConnected === true,
    reposChosen: start?.reposChosen === true,
    guardScanRun: overview?.last_scan_at_by_module.guard != null,
    patchScanRun: overview?.last_scan_at_by_module.patch != null,
    hookSending: overview?.agent_sessions.hook_active === true,
    productAdded: start?.productAdded === true,
    catalogueOn: overview != null && overview.audit.answer !== "no_catalogue",
  };
}

/** A read that answered the session ended, so the shell signs the person out. */
type SessionEnded = { kind: "session-ended" };

/**
 * The Team's start for Your modules, from the first-day start read and the Overview, both at once. Either read that
 * answers the session ended answers that.
 */
export async function readModulesStart(getToken: GetToken): Promise<TeamStart | SessionEnded> {
  const [start, overview] = await Promise.all([
    fetchFirstDayStart(getToken),
    fetchOverview(getToken),
  ]);
  if (start.kind === "session-ended" || overview.kind === "session-ended") {
    return { kind: "session-ended" };
  }
  return modulesStart(
    start.kind === "first-day-start" ? start.body : null,
    overview.kind === "overview" ? overview.body : null,
  );
}

/** A module's step: its id, its words and link, whether the Team has done it, and whether it's optional. */
export type Step = { id: string; words: string; href: string; done: boolean; optional: boolean };

const step = (id: string, words: string, href: string, done: boolean, optional = false): Step => ({
  id,
  words,
  href,
  done,
  optional,
});

/** Each module's name and steps, in order. */
function moduleSteps(start: TeamStart): Record<Module, { name: string; steps: Step[] }> {
  const connect = step(
    "connect-github",
    "Connect GitHub",
    `/setup#${GITHUB_ANCHOR}`,
    start.githubConnected,
  );
  const chooseRepos = step(
    "choose-repos",
    "Choose Repos",
    `/setup#${REPOS_ANCHOR}`,
    start.reposChosen,
  );
  // A Product is linked to its Repos: until one is chosen, Patch first shows the GitHub step the Team needs next.
  const patchGitHub = start.reposChosen ? [] : start.githubConnected ? [chooseRepos] : [connect];
  return {
    guard: {
      name: "Guard",
      steps: [
        connect,
        chooseRepos,
        step(
          "first-scan",
          "See the first Scan's Findings",
          "/findings?module=guard",
          start.guardScanRun,
        ),
        step(
          "agent-hook",
          "Turn on the agent hook",
          `/setup#${HOOK_ANCHOR}`,
          start.hookSending,
          true,
        ),
      ],
    },
    patch: {
      name: "Patch",
      steps: [
        ...patchGitHub,
        step("add-product", "Add a Product", "/products", start.productAdded),
        step(
          "product-findings",
          "See its vulnerability Findings",
          "/findings?module=patch",
          start.productAdded && start.patchScanRun,
        ),
      ],
    },
    vouch: {
      name: "Vouch",
      steps: [
        step("catalogue", "Turn on a Catalogue", `/setup#${CATALOGUES_ANCHOR}`, start.catalogueOn),
        step(
          "audit-ready",
          'See "Are we ready for the audit?" and its Gaps',
          `/overview#${AUDIT_ANCHOR}`,
          start.catalogueOn,
        ),
      ],
    },
  };
}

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
  if (hasLaptopProfile)
    return step(
      "connect-laptop",
      "Connect your laptop",
      `/me#${CONNECT_LAPTOP_ANCHOR}`,
      hasDevice,
      true,
    );
  // Both go to Setup's Laptop profiles: there an Admin adds one, or uses one on their own laptop in place, as that
  // page's "Use on my laptop" says it (#1248, #1312).
  const profiles = `/setup#${LAPTOP_PROFILES_ANCHOR}`;
  return teamHasProfiles
    ? step("use-laptop-profile", "Use a Laptop profile on your laptop", profiles, false, true)
    : step("add-laptop-profile", "Add a Laptop profile", profiles, false, true);
}

/** What each module gives, in one line, as its card says it. */
const GIVES: Record<Module, string> = {
  guard: "See what your AI coding agents and Repos are exposed to.",
  patch: "Know which shipped software has known vulnerabilities.",
  vouch: "See how ready you are for an audit.",
};

/** One started module: its steps as the Team's start shows them, and how many are done. */
export type ModuleCard = {
  module: Module;
  name: string;
  /** Its h3: the name and the module's tag (#1527). */
  heading: string;
  gives: string;
  steps: Step[];
  done: number;
  /** Every step but the optional ones is done. */
  setUp: boolean;
};

/** The Admin's started modules, in Guard, Patch, Vouch order: each with a step done; none started, none. */
export function yourModules(start: TeamStart, ownLaptop: OwnLaptop): ModuleCard[] {
  const cards = moduleSteps(start);
  return FIRST_DAY_MODULES.flatMap((module) => {
    const { name, steps: teamSteps } = cards[module];
    const steps = module === "guard" ? [...teamSteps, laptopStep(ownLaptop)] : teamSteps;
    const done = steps.filter((s) => s.done).length;
    if (done === 0) return [];
    return [
      {
        module,
        name,
        heading: moduleWithTag(module),
        gives: GIVES[module],
        steps,
        done,
        setUp: steps.every((s) => s.done || s.optional),
      },
    ];
  });
}
