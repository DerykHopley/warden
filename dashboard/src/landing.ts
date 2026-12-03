// The page a person lands on at `/` (docs/design.md, Roles): the one place this map lives.
import type { Role } from "@warden/contracts";

/** Member → Findings; Lead and Admin → Overview. */
const LANDING: Record<Role, string> = {
  member: "/findings",
  lead: "/overview",
  admin: "/overview",
};

/** The Me page, which a person's first visit to a Team opens (People spec #561, story 6). */
export const ME_PAGE = "/me";

/**
 * The device approval page, the address `guard-local login` prints (Guard Local spec #562, story 6). It has no header
 * link of its own: it sits under Me's.
 */
export const DEVICE_APPROVAL_PAGE = "/device";

/**
 * Where a Team's creator lands once their new Team is the active one: Me, where their first day shows the modules to
 * start with (#945, replacing spec #845's Setup). Also Clerk's address for its choose-organization task (clerk-setup.ts
 * `taskUrls`), which Clerk loads once the switch has finished the task (#937).
 */
export const CREATED_LANDING = ME_PAGE;

/** A first visit to the Team opens Me; after that, the person's Role picks the page. */
export const landingPage = (role: Role, firstVisit: boolean): string =>
  firstVisit ? ME_PAGE : LANDING[role];
