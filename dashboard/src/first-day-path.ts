// Every Role's first day as one recommended path (spec #1275, slice 5b, #1337): its numbered steps, each step's
// done-check read from the first-day start read (`FirstDayStartBody`, #1336), the current step, the step Me opens at,
// and the header pages the path has reached. Pure: Me (slices 6 and 7) and the header (slice 6) build on it, and the
// words around each step (why it matters, hints) are theirs. No step is locked: every page still opens by its address.
import type { FirstDayStartBody, Role } from "@warden/contracts";
import { GITHUB_ANCHOR, REPOS_ANCHOR } from "./github-setup.ts";
import { ME_PAGE } from "./landing.ts";
import { CONNECT_LAPTOP_ANCHOR } from "./me.ts";

/** An Admin's four steps, then a Member's and a Lead's two. */
export type PathStepId =
  "connect-github" | "choose-repos" | "first-scan" | "invite" | "see-findings" | "link-laptop";

export type PathStep = {
  id: PathStepId;
  /** 1-based, as the column shows it. */
  number: number;
  /** "See your Findings" for first-scan once a Scan ran. */
  title: string;
  /** The header page the step is done on. */
  page: string;
  /** Its one button's link. */
  href: string;
  done: boolean;
  optional: boolean;
  /**
   * Not done, and nothing the person can do yet (#1533): a Member's and a Lead's step 1 before the Team's first Scan.
   * It stays current, but Me doesn't open at it while another step is left.
   */
  waiting: boolean;
  /** Done by skipping it, not by doing it (#1533): an Admin's step 4 after "It's just me for now", no one invited. */
  skipped: boolean;
};

export type FirstDayPath = {
  steps: PathStep[];
  /** The first required step not done, or null once every required step is. */
  current: PathStep | null;
  /**
   * The step Me shows first: current, else the first optional step not done, else null. A waiting current step gives
   * way to the next required step not done, then the first optional one, and is shown only when it's all that's left.
   */
  opensAt: PathStep | null;
  /** Every required step is done; an optional step never holds it. */
  done: boolean;
};

const FINDINGS = "/findings";
const SETUP = "/setup";

type StepFacts = Omit<PathStep, "number" | "waiting" | "skipped"> &
  Partial<Pick<PathStep, "waiting" | "skipped">>;

/** Connect GitHub, choose Repos, run the first Scan (then see its Findings), invite the Team. */
const adminSteps = (start: FirstDayStartBody): StepFacts[] => [
  {
    id: "connect-github",
    title: "Connect GitHub",
    page: SETUP,
    href: `${SETUP}#${GITHUB_ANCHOR}`,
    done: start.githubConnected,
    optional: false,
  },
  {
    id: "choose-repos",
    title: "Choose Repos",
    page: SETUP,
    href: `${SETUP}#${REPOS_ANCHOR}`,
    done: start.reposChosen,
    optional: false,
  },
  start.scanRun
    ? {
        id: "first-scan",
        title: "See your Findings",
        page: FINDINGS,
        href: FINDINGS,
        done: true,
        optional: false,
      }
    : {
        id: "first-scan",
        title: "Run your first Scan",
        page: SETUP,
        href: `${SETUP}#${REPOS_ANCHOR}`,
        done: false,
        optional: false,
      },
  {
    id: "invite",
    title: "Invite your Team",
    page: "/people",
    href: "/people",
    done: start.invited || start.inviteSkipped,
    optional: false,
    skipped: start.inviteSkipped && !start.invited,
  },
];

/**
 * A Member's and a Lead's: open the Team's Findings once a Scan ran (their own fact, #1533: the Team's Scan alone
 * doesn't do it), and link a laptop if they like.
 */
const memberSteps = (start: FirstDayStartBody, laptopLinked: boolean): StepFacts[] => [
  {
    id: "see-findings",
    title: "See your Team's Findings",
    page: FINDINGS,
    href: FINDINGS,
    done: start.findingsSeen,
    optional: false,
    waiting: !start.findingsSeen && !start.scanRun,
  },
  {
    id: "link-laptop",
    title: "Link your laptop",
    page: ME_PAGE,
    href: `${ME_PAGE}#${CONNECT_LAPTOP_ANCHOR}`,
    done: laptopLinked,
    optional: true,
  },
];

/**
 * The Role's path over today's start read. The done-checks read today's data, so data that drops after a step was done
 * (an uninstalled app) moves `current` back to that step. `invited` is the exception: once a second person has joined,
 * it stays done even after they leave (#1343), so the invite step never moves back. `laptopLinked` is Me's to supply
 * (slice 7).
 */
export function firstDayPath(
  role: Role,
  start: FirstDayStartBody,
  laptopLinked = false,
): FirstDayPath {
  const facts = role === "admin" ? adminSteps(start) : memberSteps(start, laptopLinked);
  const steps = facts.map((step, index): PathStep => ({
    waiting: false,
    skipped: false,
    ...step,
    number: index + 1,
  }));
  const current = steps.find((step) => !step.optional && !step.done) ?? null;
  const opensAt =
    steps.find((step) => !step.optional && !step.done && !step.waiting) ??
    steps.find((step) => step.optional && !step.done) ??
    current;
  return { steps, current, opensAt, done: current === null };
}

/**
 * Whether the header shows `page`: every page once the first day is hidden or its path is done (established Teams
 * aren't trimmed); Me only before the start is read, so links are only ever added as the shell opens; otherwise Me
 * and the page of each step up to and including the current one.
 */
export function pageReached(
  page: string,
  path: FirstDayPath | null,
  firstDayShown: boolean,
): boolean {
  if (!firstDayShown) return true;
  if (page === ME_PAGE) return true;
  if (path === null) return false;
  if (path.done || path.current === null) return true;
  const reached = path.steps.slice(0, path.current.number);
  return reached.some((step) => step.page === page);
}

/**
 * A Team already in use: it has a Product, or a second person has joined it. A Scan or a Finding alone doesn't count,
 * so a solo Admin who has scanned is still mid-path (#1376).
 */
const established = (start: FirstDayStartBody): boolean => start.productAdded || start.invited;

/**
 * Whether an Admin's header shows `page` while their first day shows, over the start read (null until it answers):
 * every page for an established Team, whatever step its path is at (#1376); otherwise the pages their path has
 * reached (`pageReached`), and Findings once the Team has one, as a Spot run's Finding can come before any Scan (#951).
 */
export function adminHeaderShows(page: string, start: FirstDayStartBody | null): boolean {
  if (start !== null && established(start)) return true;
  if (page === FINDINGS && start?.hasFinding === true) return true;
  return pageReached(page, start === null ? null : firstDayPath("admin", start), true);
}

/**
 * Whether the header shows `page` while the person's first day shows, over the start read (null until it answers):
 * an Admin's by `adminHeaderShows`; a Member's and a Lead's, Findings and Me until the Team's first Scan, then every
 * page (#1379), as #1376's established rule would never trim a Team that always has a second person. Their path's step
 * 1 waits on them opening the Findings (#1533), but the header still trims on the Team's Scan alone, so no one loses a
 * page they had (#1533 review). With no Role yet, Me only.
 */
export function firstDayHeaderShows(
  page: string,
  role: Role | null,
  start: FirstDayStartBody | null,
): boolean {
  if (role === null) return page === ME_PAGE;
  if (role === "member" || role === "lead") {
    if (page === ME_PAGE) return true;
    return start !== null && (start.scanRun || page === FINDINGS);
  }
  return adminHeaderShows(page, start);
}

/** The steps before and after `id`, or null at either end. Looking at a step changes nothing on the path. */
export function stepsBeside(
  path: FirstDayPath,
  id: PathStepId,
): { previous: PathStep | null; next: PathStep | null } {
  const index = path.steps.findIndex((step) => step.id === id);
  if (index === -1) return { previous: null, next: null };
  return { previous: path.steps[index - 1] ?? null, next: path.steps[index + 1] ?? null };
}
