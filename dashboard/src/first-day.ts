// An Admin's first day on Me, by module (#945): each of Guard, Patch and Vouch's steps, and which are done, read from
// the Team's data the way a Level is. Every step is a link; none is required or waits on another. Me's conversation walks
// them (first-day-conversation.ts). While it shows, the header adds Products and Findings as the Admin starts them.
import type { FirstDayStartBody, Module } from "@warden/contracts";
import type { GetToken } from "./api.ts";
import { fetchInstallations, fetchRepos, REPOS_ANCHOR } from "./github-setup.ts";
import { fetchFirstDayStart } from "./me.ts";
import { fetchInvitations, fetchMembers } from "./members.ts";
import { AUDIT_ANCHOR, fetchOverview } from "./overview.ts";
import { fetchProducts } from "./products.ts";
import { CATALOGUES_ANCHOR } from "./vouch.ts";

/** What the Team has started, each true once done. */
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
  /** Someone besides the Admin is in the Team or its Organization, or has a pending Invitation. */
  invited: boolean;
};

/**
 * What the header needs while an Admin's first day shows: the first-day start read's answer as it comes, so a field
 * added to the contract reaches the header with no copy here (whether a Product exists, any module's Scan ran, the Team
 * has any Finding, a Spot run's too, #951, and GitHub connected, Repos chosen and invited, #1336).
 */
export type HeaderStart = FirstDayStartBody;

/** The header's start for a read that was refused or answered in a shape it doesn't know: nothing started. */
export const HEADER_NOTHING_STARTED: HeaderStart = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
};

/** A read that answered the session ended, so the shell signs the person out. */
type SessionEnded = { kind: "session-ended" };
const SESSION_ENDED: SessionEnded = { kind: "session-ended" };
const sessionEnded = (...answers: { kind: string }[]) =>
  answers.some(({ kind }) => kind === "session-ended");

/** A Team that has started nothing, or whose start isn't read yet. */
export const NOTHING_STARTED: TeamStart = {
  githubConnected: false,
  reposChosen: false,
  guardScanRun: false,
  patchScanRun: false,
  hookSending: false,
  productAdded: false,
  catalogueOn: false,
  invited: false,
};

/** A module's step, or the invite: its id in the first day's script, its words and link, and whether the Team has done it. */
export type Step = { id: string; words: string; href: string; done: boolean; optional: boolean };
export type ModuleSteps = { module: Module; name: string; steps: Step[] };

const step = (id: string, words: string, href: string, done: boolean, optional = false): Step => ({
  id,
  words,
  href,
  done,
  optional,
});

/** Each module's steps, in order, and the step for any module, last: inviting the Team. */
export function firstDaySteps(start: TeamStart): { cards: ModuleSteps[]; invite: Step } {
  const connect = step(
    "connect-github",
    "Connect GitHub",
    "/setup#setup-github",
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
    cards: [
      {
        module: "guard",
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
            "/setup#setup-hook",
            start.hookSending,
            true,
          ),
        ],
      },
      {
        module: "patch",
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
      {
        module: "vouch",
        name: "Vouch",
        steps: [
          step(
            "catalogue",
            "Turn on a Catalogue",
            `/setup#${CATALOGUES_ANCHOR}`,
            start.catalogueOn,
          ),
          step(
            "audit-ready",
            'See "Are we ready for the audit?" and its Gaps',
            `/overview#${AUDIT_ANCHOR}`,
            start.catalogueOn,
          ),
        ],
      },
    ],
    invite: step("invite", "Invite your Team", "/people", start.invited),
  };
}

/**
 * The Team's start, for Me's conversation, from the pages' own reads, all at once. A fact that couldn't be read counts
 * as not done: the step still shows, as a link. Any read that answers the session ended answers that.
 */
export async function readTeamStart(getToken: GetToken): Promise<TeamStart | SessionEnded> {
  const [installations, repos, overview, products, members, invitations] = await Promise.all([
    fetchInstallations(getToken),
    fetchRepos(getToken),
    fetchOverview(getToken),
    fetchProducts(getToken),
    fetchMembers(getToken),
    fetchInvitations(getToken),
  ]);
  if (sessionEnded(installations, repos, overview, products, members, invitations)) {
    return SESSION_ENDED;
  }
  const body = overview.kind === "overview" ? overview.body : null;
  return {
    githubConnected:
      installations.kind === "installations" && installations.installations.length > 0,
    reposChosen: repos.kind === "repos" && repos.repos.length > 0,
    guardScanRun: body?.last_scan_at_by_module.guard != null,
    patchScanRun: body?.last_scan_at_by_module.patch != null,
    hookSending: body?.agent_sessions.hook_active === true,
    productAdded: products.kind === "products" && products.products.length > 0,
    catalogueOn: body !== null && body.audit.answer !== "no_catalogue",
    invited:
      (members.kind === "members" &&
        (members.members.length > 1 || members.notOpened.length > 0)) ||
      (invitations.kind === "invitations" && invitations.invitations.length > 0),
  };
}

/**
 * The header's start, from the one small read that answers it: every page load reads it while an Admin's first day
 * shows, so it never asks Clerk or reads the whole Overview. A refused read counts as not started.
 */
export async function readHeaderStart(getToken: GetToken): Promise<HeaderStart | SessionEnded> {
  const start = await fetchFirstDayStart(getToken);
  if (sessionEnded(start)) return SESSION_ENDED;
  return start.kind === "first-day-start" ? start.body : HEADER_NOTHING_STARTED;
}

/**
 * Whether the header shows the page at `path` while an Admin's first day shows: Products once a Product exists,
 * Findings once a Scan has run or the Team has a Finding, every other page always. Before the Team's start is read
 * (`null`), neither.
 */
export function shownOnFirstDay(path: string, start: HeaderStart | null): boolean {
  if (path === "/products") return start?.productAdded === true;
  if (path === "/findings") return start?.scanRun === true || start?.hasFinding === true;
  return true;
}
