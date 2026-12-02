// A new Team for the person signed in (spec #845): `POST /api/teams` with its name. Each answer but the 201 is a line
// in the server's own words, since each already says why and what to do next; only an answer with no words gets ours.
import { CreatedTeamBody, type CreateTeamBody } from "@warden/contracts";
import { callWarden, parsed, sentence, serverError, type GetToken, type Refused } from "./api.ts";

/** A 400's line when the server gives no words: the schema or Clerk refused the name. */
export const NAME_REFUSED = "Warden refused that name.";

/** Any other refusal's line when the server gives no words. */
export const NOT_CREATED = "The Team couldn't be created. Try again.";

export type TeamCreationResult =
  /** 201: the new Team, by its Clerk Organization id, and its name. */
  | { kind: "created"; team: string; name: string }
  /**
   * 400, 403 (the Team creation limit, or Discord's sign-in to do again), 500 or 503 (Discord or Clerk didn't answer):
   * nothing was created, and `words` say why.
   */
  | { kind: "refused"; words: string }
  /** 429 (`callWarden` reads every 429 alike): the person's Team creations an hour; seconds to wait, when said. */
  | Refused;

/** `POST /api/teams`: a new Team named `name`, with the person signed in as its Admin. */
export async function createTeam(
  getToken: GetToken,
  body: CreateTeamBody,
): Promise<TeamCreationResult> {
  const res = await callWarden(getToken, "/api/teams", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (res.ok) {
    const created = await parsed(res, CreatedTeamBody);
    return created === undefined ? { kind: "not-answering" } : { kind: "created", ...created };
  }
  const error = await serverError(res);
  if (error !== null) return { kind: "refused", words: sentence(error) };
  return { kind: "refused", words: res.status === 400 ? NAME_REFUSED : NOT_CREATED };
}
