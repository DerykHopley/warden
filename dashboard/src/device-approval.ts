// The device approval page's one call (Guard Local spec #562, story 6): a signed-in person approves the user code
// `guard-local login` shows on their laptop, for themselves in their active Team. The Team and the approver are always
// the session's, so the page sends it through `writeInTeam`.
import { ConflictBody, DeviceApiError } from "@warden/contracts";
import { callWarden, retryAfterOf, type GetToken, type Refused, type TeamRefusal } from "./api.ts";
import { teamRefusal } from "./me.ts";

export type ApproveResult =
  /** 204: approved, or already approved by this same person. */
  | { kind: "approved" }
  /** 404 `no_such_code`: no live code like that in the person's Team (unknown, expired, used, or another Team's). */
  | { kind: "no-such-code" }
  /** 409 `already_approved`: someone else approved it. */
  | { kind: "already-approved" }
  /** 400 or 413: what was sent isn't a code. */
  | { kind: "not-a-code" }
  /** 429 `rate_limited`: the route's own limit on refused approvals; seconds to wait, when the server said. */
  | { kind: "too-many-codes"; retryAfter: number | null }
  /** 403 `no_laptop_profile`: the Team's Admin hasn't given the person a Laptop profile; the code stays waiting. */
  | { kind: "no-laptop-profile" }
  | TeamRefusal
  | Refused;

/**
 * `POST /api/me/device-codes/approve`: approves `userCode`, sent as typed (trimmed by the page); the server reads it with
 * or without the hyphen or spaces, in any case. A 5xx, or any answer `ApproveResult` doesn't name, is not answering.
 */
export async function approveDeviceCode(
  getToken: GetToken,
  userCode: string,
): Promise<ApproveResult> {
  const res = await callWarden(getToken, "/api/me/device-codes/approve", {
    method: "POST",
    body: { userCode },
    ownLimit: true,
  });
  if (!(res instanceof Response)) return res;
  switch (res.status) {
    case 204:
      return { kind: "approved" };
    case 400:
    case 413:
      return { kind: "not-a-code" };
    case 404:
      return { kind: "no-such-code" };
    case 409:
      return conflictOf(await res.json().catch(() => null));
    case 403: {
      // The route's own `no_laptop_profile`; any other 403 is the Team check's `no_team`, read below.
      const body = DeviceApiError.safeParse(await res.json().catch(() => null));
      if (body.success && body.data.code === "no_laptop_profile")
        return { kind: "no-laptop-profile" };
      break;
    }
    case 429: {
      // The route's own limit says `rate_limited`; the sign-in limit in front of every route says no code.
      const body = DeviceApiError.safeParse(await res.json().catch(() => null));
      const retryAfter = retryAfterOf(res);
      return body.success && body.data.code === "rate_limited"
        ? { kind: "too-many-codes", retryAfter }
        : { kind: "too-many-attempts", retryAfter };
    }
  }
  // After the 409s, which name their own conflicts: here it reads only the 403.
  return teamRefusal(res) ?? { kind: "not-answering" };
}

/**
 * A 409 by its code: the route's own `already_approved`, or the Team check's in front of it (`team_not_opened`, or
 * `not_a_team_creator`, which `confirmTeam` reads as the Team not opened too). Any other is not answering.
 */
function conflictOf(body: unknown): ApproveResult {
  const own = DeviceApiError.safeParse(body);
  if (own.success && own.data.code === "already_approved") return { kind: "already-approved" };
  const teamCheck = ConflictBody.safeParse(body);
  if (
    teamCheck.success &&
    (teamCheck.data.code === "team_not_opened" || teamCheck.data.code === "not_a_team_creator")
  )
    return { kind: "team-not-opened" };
  return { kind: "not-answering" };
}
