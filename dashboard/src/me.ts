// Asks the server who the signed-in person is: their user id, and their Team and Role in it (both null with no Team).
import { MeBody } from "@warden/contracts";
import { callWarden, parsed, type GetToken, type Refused } from "./api.ts";

export type MeResult =
  | ({ kind: "signed-in" } & MeBody)
  /** 409: the person's Team has no Warden Team yet, and only its Clerk Admin's first visit creates it. */
  | { kind: "team-not-opened" }
  /**
   * 503: a first visit to the Team couldn't ask Clerk for the person's membership, or Clerk wouldn't settle their
   * Role; nothing was written, so asking again may open the Team. Warden's server did answer.
   */
  | { kind: "clerk-unreachable" }
  | Refused;

export async function fetchMe(getToken: GetToken): Promise<MeResult> {
  const res = await callWarden(getToken, "/api/me");
  if (!(res instanceof Response)) return res;
  if (res.status === 409) return { kind: "team-not-opened" };
  if (res.status === 503) return { kind: "clerk-unreachable" };
  const body = await parsed(res, MeBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "signed-in", ...body };
}
