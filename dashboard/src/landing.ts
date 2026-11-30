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

/** A first visit to the Team opens Me; after that, the person's Role picks the page. */
export const landingPage = (role: Role, firstVisit: boolean): string =>
  firstVisit ? ME_PAGE : LANDING[role];
