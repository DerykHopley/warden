// An Admin's first day on Me, by module (#945): what each of Guard, Patch and Vouch gives, its steps, and which are
// done, read from the Team's data the way a Level is. Every step is a link; none is required or waits on another.
// While it shows, the header adds Products and Findings as the Admin starts them.
import type { GetToken } from "./api.ts";
import { fetchInstallations, fetchRepos, REPOS_ANCHOR } from "./github-setup.ts";
import { fetchInvitations, fetchMembers } from "./members.ts";
import { fetchOverview } from "./overview.ts";
import { fetchProducts } from "./products.ts";
import { CATALOGUES_ANCHOR } from "./vouch.ts";

/** What the Team has started, each true once done. */
export type TeamStart = {
  githubConnected: boolean;
  reposChosen: boolean;
  scanRun: boolean;
  /** The agent hook has sent an event in the Overview's period. */
  hookSending: boolean;
  productAdded: boolean;
  catalogueOn: boolean;
  /** Someone besides the Admin is in the Team, or has a pending Invitation. */
  invited: boolean;
};

/** A Team that has started nothing, or whose start isn't read yet. */
export const NOTHING_STARTED: TeamStart = {
  githubConnected: false,
  reposChosen: false,
  scanRun: false,
  hookSending: false,
  productAdded: false,
  catalogueOn: false,
  invited: false,
};

export type Step = { words: string; href: string; done: boolean; optional: boolean };
export type ModuleCard = { name: "Guard" | "Patch" | "Vouch"; gives: string; steps: Step[] };

const step = (words: string, href: string, done: boolean, optional = false): Step => ({
  words,
  href,
  done,
  optional,
});

/** The module cards, in order, and the step for any module, last: inviting the Team. */
export function firstDaySteps(start: TeamStart): { cards: ModuleCard[]; invite: Step } {
  const connect = step("Connect GitHub", "/setup#setup-github", start.githubConnected);
  return {
    cards: [
      {
        name: "Guard",
        gives: "See what your AI coding agents and repos are exposed to.",
        steps: [
          connect,
          step("Choose Repos", `/setup#${REPOS_ANCHOR}`, start.reposChosen),
          step("See the first Scan's Findings", "/findings?module=guard", start.scanRun),
          step("Turn on the agent hook", "/setup#setup-hook", start.hookSending, true),
        ],
      },
      {
        name: "Patch",
        gives: "Know which shipped software has known vulnerabilities.",
        steps: [
          // A Product is linked to its Repos: with none yet, GitHub comes first.
          ...(start.reposChosen ? [] : [connect]),
          step("Add a Product", "/products", start.productAdded),
          step(
            "See its vulnerability Findings",
            "/findings?module=patch",
            start.productAdded && start.scanRun,
          ),
        ],
      },
      {
        name: "Vouch",
        gives: "See how ready you are for an audit.",
        steps: [
          step("Turn on a Catalogue", `/setup#${CATALOGUES_ANCHOR}`, start.catalogueOn),
          step(
            'See "Are we ready for the audit?" and its Gaps',
            "/overview#audit",
            start.catalogueOn,
          ),
        ],
      },
    ],
    invite: step("Invite your Team", "/people", start.invited),
  };
}

/**
 * The Team's start, from the pages' own reads, all at once. A fact that couldn't be read counts as not done: the step
 * still shows, as a link.
 */
export async function readTeamStart(getToken: GetToken): Promise<TeamStart> {
  const [installations, repos, overview, products, members, invitations] = await Promise.all([
    fetchInstallations(getToken),
    fetchRepos(getToken),
    fetchOverview(getToken),
    fetchProducts(getToken),
    fetchMembers(getToken),
    fetchInvitations(getToken),
  ]);
  const body = overview.kind === "overview" ? overview.body : null;
  return {
    githubConnected:
      installations.kind === "installations" && installations.installations.length > 0,
    reposChosen: repos.kind === "repos" && repos.repos.length > 0,
    scanRun: body !== null && body.last_scan_at !== null,
    hookSending: body?.agent_sessions.hook_active === true,
    productAdded: products.kind === "products" && products.products.length > 0,
    catalogueOn: body !== null && body.audit.answer !== "no_catalogue",
    invited:
      (members.kind === "members" && members.members.length > 1) ||
      (invitations.kind === "invitations" && invitations.invitations.length > 0),
  };
}

/**
 * Whether the header shows the page at `path` while an Admin's first day shows: Products once a Product exists,
 * Findings once a Scan has run, every other page always. Before the Team's start is read (`null`), neither.
 */
export function shownOnFirstDay(path: string, start: TeamStart | null): boolean {
  if (path === "/products") return start?.productAdded === true;
  if (path === "/findings") return start?.scanRun === true;
  return true;
}
