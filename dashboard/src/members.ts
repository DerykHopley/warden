// The Team's people as Warden stores them, an Admin giving one of them a Role, and an Admin inviting someone.
import {
  InvitationBody,
  MembersBody,
  TeamMember,
  type InviteBody,
  type Role,
} from "@warden/contracts";
import { callWarden, parsed, serverError, type GetToken, type Refused } from "./api.ts";

export type MembersResult =
  | { kind: "members"; members: TeamMember[] }
  /** 403: the session has no Team (its active Organization went away). */
  | { kind: "no-team" }
  /** 409: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  | Refused;

export async function fetchMembers(getToken: GetToken): Promise<MembersResult> {
  const res = await callWarden(getToken, "/api/team/members");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, MembersBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "members", ...body };
}

export type RoleChangeResult =
  | { kind: "changed"; member: TeamMember }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 409: the change would leave the Team with no Admin. */
  | { kind: "last-admin" }
  /** 502: Clerk didn't take the change, so Warden changed nothing. */
  | { kind: "clerk-unreachable" }
  /** 404: the person is no longer in the Team. */
  | { kind: "no-such-member" }
  | Refused;

export async function changeMemberRole(
  getToken: GetToken,
  userId: string,
  role: Role,
): Promise<RoleChangeResult> {
  const res = await callWarden(getToken, `/api/team/members/${encodeURIComponent(userId)}/role`, {
    method: "PUT",
    body: { role },
  });
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) return { kind: "last-admin" };
  if (res.status === 502) return { kind: "clerk-unreachable" };
  if (res.status === 404) return { kind: "no-such-member" };
  const member = await parsed(res, TeamMember);
  return member === undefined ? { kind: "not-answering" } : { kind: "changed", member };
}

export type InvitationResult =
  /** 201: Clerk sent the invitation. */
  | { kind: "invited"; invitation: InvitationBody }
  /** 400: the server refused the body, in its words when it gave them. */
  | { kind: "refused"; error: string | null }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 409: the address is already invited, or already in the Team. */
  | { kind: "already" }
  /** 409 with the server's words for it: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so no invitation was sent. */
  | { kind: "clerk-unreachable" }
  /** 429 (`callWarden` reads every 429 alike): the Team's invitations an hour; seconds to wait, when the server said. */
  | Refused;

/**
 * The server's words for its 409 when the Team's Admin hasn't opened Warden (its `openSession`). The invitation route
 * answers 409 for an address already invited too, and the server sends no code to tell the two apart: only its words.
 */
const TEAM_NOT_CREATED = "Your Team's Admin must open Warden first";

/** `POST /api/team/invitations`: invites `body.emailAddress` into the session's Team with `body.role`. */
export async function sendInvitation(
  getToken: GetToken,
  body: InviteBody,
): Promise<InvitationResult> {
  const res = await callWarden(getToken, "/api/team/invitations", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (res.status === 400) return { kind: "refused", error: await serverError(res) };
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) {
    const teamNotOpened = (await serverError(res)) === TEAM_NOT_CREATED;
    return { kind: teamNotOpened ? "team-not-opened" : "already" };
  }
  if (res.status === 502) return { kind: "clerk-unreachable" };
  const invitation = await parsed(res, InvitationBody);
  return invitation === undefined ? { kind: "not-answering" } : { kind: "invited", invitation };
}
