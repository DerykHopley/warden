// A new Team for the person signed in (spec #845): `POST /api/teams` with its name. Each answer but the 201 is a line
// in the server's own words, since each already says why and what to do next; only an answer with no words gets ours.
import { CreatedTeamBody, type CreateTeamBody } from "@warden/contracts";
import {
  callWarden,
  parsed,
  retryAfterOf,
  sentence,
  serverError,
  SIGN_IN_LIMIT_WORDS,
  type GetToken,
  type Refused,
} from "./api.ts";

/** A 400's line when the server gives no words: the schema or Clerk refused the name. */
export const NAME_REFUSED = "Warden refused that name.";

/** Any other refusal's line when the server gives no words. */
export const NOT_CREATED = "The Team couldn't be created. Try again.";

export type TeamCreationResult =
  /** 201: the new Team, by its Clerk Organization id, and its name. */
  | { kind: "created"; team: string; name: string }
  /**
   * A 2xx whose body doesn't read as the new Team: one was made, but which is unknown, so a second Create would make a
   * second Team.
   */
  | { kind: "created-unread" }
  /**
   * 400, 403 (the Team creation limit, Discord's sign-in to do again, or a Clerk session task to finish first), 500
   * or 503 (Discord or Clerk didn't answer): nothing was created, and `words` say why.
   */
  | { kind: "refused"; words: string }
  /** 429 from the sign-in check, before the route answered; seconds to wait, when said. */
  | { kind: "too-many-sign-ins"; retryAfter: number | null }
  /**
   * 401, no answer, or (`too-many-attempts`) the route's own 429: the person's tries to create a Team an hour, refusals
   * included.
   */
  | Refused;

/** `POST /api/teams`: a new Team named `name`, with the person signed in as its Admin. */
export async function createTeam(
  getToken: GetToken,
  body: CreateTeamBody,
): Promise<TeamCreationResult> {
  const res = await callWarden(getToken, "/api/teams", { method: "POST", body, ownLimit: true });
  if (!(res instanceof Response)) return res;
  if (res.ok) {
    const created = await parsed(res, CreatedTeamBody);
    return created === undefined ? { kind: "created-unread" } : { kind: "created", ...created };
  }
  const error = await serverError(res);
  if (res.status === 429) {
    const retryAfter = retryAfterOf(res);
    return error === SIGN_IN_LIMIT_WORDS
      ? { kind: "too-many-sign-ins", retryAfter }
      : { kind: "too-many-attempts", retryAfter };
  }
  if (error !== null) return { kind: "refused", words: sentence(error) };
  return { kind: "refused", words: res.status === 400 ? NAME_REFUSED : NOT_CREATED };
}
