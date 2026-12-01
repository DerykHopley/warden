// The device approval page's one call (Guard Local spec #562, story 6): a signed-in person approves the user code
// `guard-local login` shows on their laptop, for themselves in their active Team. The Team and the approver are always
// the session's, so the page sends it through `writeInTeam`.
import { DeviceApiError } from "@warden/contracts";
import { callWarden, type GetToken, type Refused, type TeamRefusal } from "./api.ts";

export type ApproveResult =
  /** 204: approved, or already approved by this same person. */
  | { kind: "approved" }
  /** 404 `no_such_code`: no live code like that in the person's Team (unknown, expired, used, or another Team's). */
  | { kind: "no-such-code" }
  /** 409 `already_approved`: someone else approved it. */
  | { kind: "already-approved" }
  /** 400 or 413: what was sent isn't a code. */
  | { kind: "not-a-code" }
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
  });
  if (!(res instanceof Response)) return res;
  switch (res.status) {
    case 204:
      return { kind: "approved" };
    case 400:
    case 413:
      return { kind: "not-a-code" };
    case 403:
      return { kind: "no-team" };
    case 404:
      return { kind: "no-such-code" };
    case 409: {
      // The route's own 409 is `already_approved`; the Team check in front of it answers `team_not_opened`.
      const body = DeviceApiError.safeParse(await res.json().catch(() => null));
      return body.success && body.data.code === "team_not_opened"
        ? { kind: "team-not-opened" }
        : { kind: "already-approved" };
    }
  }
  return { kind: "not-answering" };
}
