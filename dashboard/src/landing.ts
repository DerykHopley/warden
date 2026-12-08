// The page a person lands on at `/` (docs/design.md, Roles): the one place this map lives.
import type { MeBody, Role } from "@warden/contracts";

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

/**
 * Whether this is an Admin whose first day shows on Me (#945), from /api/me: only an Admin's first day trims the
 * header's pages, until spec #1275's slice 6 moves the header onto the path model. No Role (no Team) is never one.
 */
export const adminFirstDayShows = (me: Pick<MeBody, "role" | "firstDayShown">): boolean =>
  me.role === "admin" && me.firstDayShown;

/**
 * Whether anyone's first day shows on Me, from /api/me: every Role's is a path on the first-day start (#1378), so the
 * shell reads that start while this holds. No Role (no Team) is never one.
 */
export const firstDayShows = (me: Pick<MeBody, "role" | "firstDayShown">): boolean =>
  me.role !== null && me.firstDayShown;

/**
 * A first visit to the Team opens Me, as does any Role's return while their first day shows (#952, spec #1275 story 5:
 * Me is where it shows); once it's hidden, the person's Role picks the page. The fields are /api/me's, once it has
 * given a Role.
 */
export const landingPage = (
  me: Pick<MeBody, "firstVisit" | "firstDayShown"> & { role: Role },
): string => (me.firstVisit || me.firstDayShown ? ME_PAGE : LANDING[me.role]);
