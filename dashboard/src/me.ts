// Asks the server who the signed-in person is: their user id, and their Team and Role in it (both null with no Team).
// Also the Me page's own calls (People spec #561, stories 5 to 8): the first-day section, hidden or not, the person's
// link to their pseudonym, and their own sessions. Each names no Team, so the page sends them through `askInTeam` and
// `writeInTeam`.
import {
  ConflictBody,
  FirstDayBody,
  FirstDayPlaceChangeBody,
  FirstDayStartBody,
  MeBody,
  MeLaptopProfileBody,
  type FirstDayPlace,
  MeSessionsBody,
  PseudonymLinkBody,
  PseudonymLinkStatusBody,
  PseudonymRefusalBody,
} from "@warden/contracts";
import { callWarden, parsed, type GetToken, type Refused, type TeamRefusal } from "./api.ts";

/** Me's anchor for the Connect step's heading: Guard's "Connect your laptop" step in Your modules links to it (#1214). */
export const CONNECT_LAPTOP_ANCHOR = "connect-laptop";

export type MeResult =
  | ({ kind: "signed-in" } & MeBody)
  /** 409: the person's Organization has no Team row, as it wasn't created on Warden (#859). */
  | { kind: "team-not-opened" }
  /** 409 `not_a_team_creator`: they're the Team's Clerk Admin, but not on the server's Team creators list (#723). */
  | { kind: "not-a-team-creator" }
  /**
   * 503: a first visit to the Team couldn't ask Clerk for the person's membership, or Clerk wouldn't settle their
   * Role; nothing was written, so asking again may open the Team. Warden's server did answer.
   */
  | { kind: "clerk-unreachable" }
  | Refused;

export async function fetchMe(getToken: GetToken): Promise<MeResult> {
  const res = await callWarden(getToken, "/api/me");
  if (!(res instanceof Response)) return res;
  if (res.status === 409) {
    // Any other code, or none, is the Team not opened, as it always was.
    const body = ConflictBody.safeParse(await res.json().catch(() => null));
    if (body.success && body.data.code === "not_a_team_creator")
      return { kind: "not-a-team-creator" };
    return { kind: "team-not-opened" };
  }
  if (res.status === 503) return { kind: "clerk-unreachable" };
  const body = await parsed(res, MeBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "signed-in", ...body };
}

/** A Me route's 403 (no Team: every Role may ask them) and 409 (the Team not opened), as every page reads them. */
export function teamRefusal(res: Response): TeamRefusal | undefined {
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  return undefined;
}

export type FirstDayResult = ({ kind: "first-day" } & FirstDayBody) | TeamRefusal | Refused;

/** `GET /api/me/first-day`: whether the person hid the first-day section, and the Team's Privacy tier. */
export async function fetchFirstDay(getToken: GetToken): Promise<FirstDayResult> {
  const res = await callWarden(getToken, "/api/me/first-day");
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, FirstDayBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "first-day", ...body };
}

export type FirstDaySaveResult = ({ kind: "saved" } & FirstDayBody) | TeamRefusal | Refused;

/** `PUT /api/me/first-day`: hides the first-day section (true) or brings it back (false). */
export async function setFirstDayDismissed(
  getToken: GetToken,
  dismissed: boolean,
): Promise<FirstDaySaveResult> {
  const res = await callWarden(getToken, "/api/me/first-day", {
    method: "PUT",
    body: { dismissed },
  });
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, FirstDayBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "saved", ...body };
}

export type FirstDayStartResult =
  { kind: "first-day-start"; body: FirstDayStartBody } | TeamRefusal | Refused;

/**
 * `GET /api/me/first-day/start`: each check every Role's first day needs (#945, #1336): GitHub connected, Repos chosen,
 * invited, a Product, a Scan run and a Finding.
 */
export async function fetchFirstDayStart(getToken: GetToken): Promise<FirstDayStartResult> {
  const res = await callWarden(getToken, "/api/me/first-day/start");
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, FirstDayStartBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "first-day-start", body };
}

export type FirstDayPlaceSaveResult =
  { kind: "saved"; place: FirstDayPlace } | TeamRefusal | Refused;

/**
 * `PUT /api/me/first-day/place`: saves an Admin's place in their first day (#945). Kept alive, so a link pressed
 * meanwhile doesn't drop it: the page the link opens may come back to Me.
 */
export async function saveFirstDayPlace(
  getToken: GetToken,
  place: FirstDayPlace,
): Promise<FirstDayPlaceSaveResult> {
  const res = await callWarden(getToken, "/api/me/first-day/place", {
    method: "PUT",
    body: { place } satisfies FirstDayPlaceChangeBody,
    keepalive: true,
  });
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, FirstDayPlaceChangeBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "saved", place: body.place };
}

export type PseudonymLinkResult =
  { kind: "link"; link: PseudonymLinkBody | null } | TeamRefusal | Refused;

/** `GET /api/me/pseudonym`: the person's own link in their Team, or null with none. */
export async function fetchPseudonymLink(getToken: GetToken): Promise<PseudonymLinkResult> {
  const res = await callWarden(getToken, "/api/me/pseudonym");
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, PseudonymLinkStatusBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "link", link: body.link };
}

export type MySessionsResult = ({ kind: "my-sessions" } & MeSessionsBody) | TeamRefusal | Refused;

/** `GET /api/me/sessions`: the person's own Agent sessions, newest first, and every Finding on them. */
export async function fetchMySessions(getToken: GetToken): Promise<MySessionsResult> {
  const res = await callWarden(getToken, "/api/me/sessions");
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, MeSessionsBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "my-sessions", ...body };
}

export type MyLaptopProfileResult =
  ({ kind: "laptop-profile" } & MeLaptopProfileBody) | TeamRefusal | Refused;

/**
 * `GET /api/me/laptop-profile` (Guard Local spec #562, story 4; #910): whether the person has a Laptop profile in
 * their Team, so Me shows the Connect step or the typed-link form.
 */
export async function fetchMyLaptopProfile(getToken: GetToken): Promise<MyLaptopProfileResult> {
  const res = await callWarden(getToken, "/api/me/laptop-profile");
  if (!(res instanceof Response)) return res;
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const body = await parsed(res, MeLaptopProfileBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "laptop-profile", ...body };
}

export type ClaimResult =
  /** 201 for a new link, 200 for the one the person already has. */
  | { kind: "linked"; link: PseudonymLinkBody }
  /** 409 `has_laptop_profile`: the person was given a Laptop profile, so only a Guard Local login links them (#910). */
  | { kind: "has-laptop-profile" }
  /** 400: the server couldn't make a pseudonym from the user name. */
  | { kind: "refused" }
  /** 400 `user_name_is_path`: a home folder's path, not its last part (#673). */
  | { kind: "user-name-is-path" }
  /** 400 `user_name_is_shell`: a shell variable, `~` or a command, not what the shell prints (#712). */
  | { kind: "user-name-is-shell" }
  /** 409 `already_linked` or `pseudonym_taken` (or no code): in the server's words. */
  | { kind: "conflict"; error: string }
  /** 503: the server has no pseudonym key, so nothing can be linked. */
  | { kind: "not-set-up" }
  | TeamRefusal
  | Refused;

/** A 409 with no words of the server's own. */
const NOT_LINKED = "That user name couldn't be linked";

/**
 * `PUT /api/me/pseudonym`: links the laptop user name, sent as typed (the server reads it as the hook reads its header),
 * to the person's pseudonym. The user name goes only into this one request.
 */
export async function claimPseudonym(getToken: GetToken, userName: string): Promise<ClaimResult> {
  const res = await callWarden(getToken, "/api/me/pseudonym", {
    method: "PUT",
    body: { userName },
  });
  if (!(res instanceof Response)) return res;
  if (res.status === 400) {
    const body = PseudonymRefusalBody.safeParse(await res.json().catch(() => null));
    if (!body.success) return { kind: "refused" };
    if (body.data.code === "user_name_is_path") return { kind: "user-name-is-path" };
    return { kind: "user-name-is-shell" };
  }
  if (res.status === 503) return { kind: "not-set-up" };
  if (res.status === 409) {
    const body = ConflictBody.safeParse(await res.json().catch(() => null));
    if (!body.success) return { kind: "conflict", error: NOT_LINKED };
    if (body.data.code === "team_not_opened") return { kind: "team-not-opened" };
    if (body.data.code === "has_laptop_profile") return { kind: "has-laptop-profile" };
    return { kind: "conflict", error: body.data.error.trim() || NOT_LINKED };
  }
  // After the 409s, which name their own conflicts: here it reads only the 403.
  const refused = teamRefusal(res);
  if (refused !== undefined) return refused;
  const link = await parsed(res, PseudonymLinkBody);
  return link === undefined ? { kind: "not-answering" } : { kind: "linked", link };
}
