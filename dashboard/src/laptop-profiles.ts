// The Laptop profiles calls (Guard Local spec #562, story 1; #817): an Admin lists the Team's Laptop profiles, adds one
// and edits one. Every route is Admin-only, so a 403 means the Role changed since /api/me answered; the read tells one
// coded `no_team` (the person no longer in the Team) apart, as the members reads do. A save's refusals
// read as the Judge's model's do (`change-refused.ts`), except a 409: the routes' own coded 409s (a name in use, a full
// Team) come in the server's words, and only an uncoded one is the Team not opened.
import {
  LaptopProfile,
  LaptopProfileRefusalBody,
  LaptopProfilesBody,
  NO_SUCH_LAPTOP_PROFILE,
  type LaptopProfileAssignment,
  type LaptopProfileEditBody,
} from "@warden/contracts";
import { callWarden, parsed, sentence, serverError, type GetToken, type Refused } from "./api.ts";
import { refusalOf, type ChangeRefused } from "./change-refused.ts";
import { noTeamOrNotAdmin } from "./members.ts";
import { askInTeam, confirmTeam } from "./products.ts";

/** Setup's anchor for the Laptop profiles section. */
export const LAPTOP_PROFILES_ANCHOR = "setup-laptop-profiles";

const LAPTOP_PROFILES_PATH = "/api/team/laptop-profiles";

export type LaptopProfilesResult =
  /** The profiles, oldest first, and who has each: People shows them (#818), Setup lists only the profiles. */
  | { kind: "profiles"; profiles: LaptopProfile[]; assignments: LaptopProfileAssignment[] }
  /** 403 without `no_team`: only an Admin reads the Laptop profiles. */
  | { kind: "not-admin" }
  /** 403 `no_team`: Clerk's membership list no longer holds the person asking. */
  | { kind: "no-team" }
  | { kind: "team-not-opened" }
  | Refused;

/** `GET /api/team/laptop-profiles`: the Team's Laptop profiles, oldest first, and who has each. */
export async function fetchLaptopProfiles(getToken: GetToken): Promise<LaptopProfilesResult> {
  const res = await callWarden(getToken, LAPTOP_PROFILES_PATH);
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, LaptopProfilesBody);
  return body === undefined
    ? { kind: "not-answering" }
    : { kind: "profiles", profiles: body.profiles, assignments: body.assignments };
}

/**
 * Reads the Team's Laptop profiles as `fetchLaptopProfiles` does, but only once /api/me says the session is in `team`,
 * the Team Setup was opened in, and with the token that answer was asked with (`askInTeam`): right after a Team switch
 * Clerk can still hand out a token for the Team just left, and the list names no Team. While /api/me names another
 * Team, or gives no answer, nothing is read.
 */
export const fetchLaptopProfilesInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchLaptopProfiles);

/** A save's body: the whole profile, its Application key left out on an edit that keeps the stored one. */
export type LaptopProfileSave = LaptopProfileEditBody;

export type LaptopProfileSaveResult =
  | { kind: "saved"; profile: LaptopProfile }
  /** 404 on an edit: the profile is no longer in the Team. */
  | { kind: "gone" }
  /**
   * The save was sent and may have been stored: the server gave no answer, or a 2xx whose body isn't a profile, as
   * Products' save reads them. A Team check that got no answer sent nothing, and is not answering.
   */
  | { kind: "maybe-saved" }
  | ChangeRefused;

/**
 * `POST /api/team/laptop-profiles` (`id` null) or `PUT /api/team/laptop-profiles/:id`, once /api/me says the session
 * is in `team` and with the token that answer was asked with (`confirmTeam`): a save is never sent for the Team just
 * left. The answer is the stored profile.
 */
export async function saveLaptopProfile(
  getToken: GetToken,
  team: string | null,
  id: string | null,
  body: LaptopProfileSave,
): Promise<LaptopProfileSaveResult> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  const res = await callWarden(
    inTeam.getToken,
    id === null ? LAPTOP_PROFILES_PATH : `${LAPTOP_PROFILES_PATH}/${encodeURIComponent(id)}`,
    { method: id === null ? "POST" : "PUT", body },
  );
  if (!(res instanceof Response))
    return res.kind === "not-answering" ? { kind: "maybe-saved" } : res;
  if (res.status === 404 || res.status === 409 || res.status === 503) {
    const refusal = await ownRefusal(res.clone());
    if (refusal !== undefined) return refusal;
  }
  const refusal = await refusalOf(res, "The Laptop profile wasn't saved.");
  if (refusal !== undefined) return refusal;
  const profile = await parsed(res, LaptopProfile);
  return profile === undefined ? { kind: "maybe-saved" } : { kind: "saved", profile };
}

/**
 * The routes' own refusals: a 404 for a profile no longer in the Team (told from any other 404 by its words, as the
 * routes give no code), and the coded 409s and 503 in the server's words as one sentence. Undefined for any other.
 */
async function ownRefusal(res: Response): Promise<LaptopProfileSaveResult | undefined> {
  if (res.status === 404) {
    return (await serverError(res)) === NO_SUCH_LAPTOP_PROFILE ? { kind: "gone" } : undefined;
  }
  const coded = LaptopProfileRefusalBody.safeParse(await res.json().catch(() => null));
  return coded.success ? { kind: "refused", words: sentence(coded.data.error) } : undefined;
}
