// The Team's people as Warden stores them, an Admin giving one of them a Role, and an Admin inviting someone, listing
// the invitations not accepted yet and revoking one. The members routes' 409s carry a code (`ConflictBody`), so each
// cause is told apart by it, never by the server's words.
import {
  InvitationBody,
  InvitationsBody,
  MembersBody,
  PendingInvitation,
  TeamMember,
  type InviteBody,
  type Role,
} from "@warden/contracts";
import { callWarden, parsed, serverError, type GetToken, type Refused } from "./api.ts";
import { confirmTeam, type TeamCheckRefused } from "./products.ts";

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

/** The `code` a refusal's body carries (`ConflictBody`, `NoTeamBody`), or undefined when it carries none. */
async function codeOf(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && "code" in body) {
      return typeof body.code === "string" ? body.code : undefined;
    }
  } catch {
    // A body that isn't JSON carries no code.
  }
  return undefined;
}

export type RoleChangeResult =
  | { kind: "changed"; member: TeamMember }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 409 `last_admin` (or no code): the change would leave the Team with no Admin. */
  | { kind: "last-admin" }
  /** 409 `team_not_opened`: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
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
  if (res.status === 409) {
    return { kind: (await codeOf(res)) === "team_not_opened" ? "team-not-opened" : "last-admin" };
  }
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
  /** 403 `no_team`: the person isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `already_invited` (or no code): the address is already invited, or already in the Team. */
  | { kind: "already" }
  /** 409 `team_not_opened`: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so no invitation was sent. */
  | { kind: "clerk-unreachable" }
  /** 429 (`callWarden` reads every 429 alike): the Team's invitations an hour; seconds to wait, when the server said. */
  | Refused;

/** `POST /api/team/invitations`: invites `body.emailAddress` into the session's Team with `body.role`. */
export async function sendInvitation(
  getToken: GetToken,
  body: InviteBody,
): Promise<InvitationResult> {
  const res = await callWarden(getToken, "/api/team/invitations", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (res.status === 400) return { kind: "refused", error: await serverError(res) };
  if (res.status === 403) {
    return { kind: (await codeOf(res)) === "no_team" ? "no-team" : "not-admin" };
  }
  if (res.status === 409) {
    return { kind: (await codeOf(res)) === "team_not_opened" ? "team-not-opened" : "already" };
  }
  if (res.status === 502) return { kind: "clerk-unreachable" };
  const invitation = await parsed(res, InvitationBody);
  return invitation === undefined ? { kind: "not-answering" } : { kind: "invited", invitation };
}

export type InvitationsResult =
  | { kind: "invitations"; invitations: PendingInvitation[] }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 409 `team_not_opened`: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so nothing was listed. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `GET /api/team/invitations`: the session's Team's invitations not accepted yet (Admin only). */
export async function fetchInvitations(getToken: GetToken): Promise<InvitationsResult> {
  const res = await callWarden(getToken, "/api/team/invitations");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) return teamNotOpenedOr(res);
  if (res.status === 502) return { kind: "clerk-unreachable" };
  const body = await parsed(res, InvitationsBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "invitations", ...body };
}

export type RevokeResult =
  /** 204: Clerk revoked it. */
  | { kind: "revoked" }
  /** 404: Clerk holds no pending invitation with that id for this Team (accepted, revoked or expired). */
  | { kind: "no-such-invitation" }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 409 `team_not_opened`: the Team's Admin hasn't opened Warden yet. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so nothing was revoked. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `DELETE /api/team/invitations/:invitationId`: revokes one of the session's Team's pending invitations. */
export async function revokeInvitation(
  getToken: GetToken,
  invitationId: string,
): Promise<RevokeResult> {
  const res = await callWarden(
    getToken,
    `/api/team/invitations/${encodeURIComponent(invitationId)}`,
    {
      method: "DELETE",
    },
  );
  if (!(res instanceof Response)) return res;
  if (res.status === 204) return { kind: "revoked" };
  if (res.status === 404) return { kind: "no-such-invitation" };
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) return teamNotOpenedOr(res);
  if (res.status === 502) return { kind: "clerk-unreachable" };
  return { kind: "not-answering" };
}

/** A 409 these routes answer only for a Team not opened: by its code, and anything else is not answering. */
async function teamNotOpenedOr(
  res: Response,
): Promise<{ kind: "team-not-opened" } | { kind: "not-answering" }> {
  return { kind: (await codeOf(res)) === "team_not_opened" ? "team-not-opened" : "not-answering" };
}

/**
 * Changes a Role as `changeMemberRole` does, but only once /api/me says the session is in `team`, the Team People was
 * opened in, and with the token that answer was asked with (`confirmTeam`): right after a Team switch Clerk can still
 * hand out a token for the Team just left. While /api/me names another Team, or gives no answer, nothing is sent.
 */
export async function changeMemberRoleInTeam(
  getToken: GetToken,
  team: string | null,
  userId: string,
  role: Role,
): Promise<RoleChangeResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return changeMemberRole(inTeam.getToken, userId, role);
}

/** Sends an invitation as `sendInvitation` does, only once /api/me confirms `team` (as `changeMemberRoleInTeam`). */
export async function sendInvitationInTeam(
  getToken: GetToken,
  team: string | null,
  body: InviteBody,
): Promise<InvitationResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return sendInvitation(inTeam.getToken, body);
}

/** Revokes an invitation as `revokeInvitation` does, only once /api/me confirms `team` (as `changeMemberRoleInTeam`). */
export async function revokeInvitationInTeam(
  getToken: GetToken,
  team: string | null,
  invitationId: string,
): Promise<RevokeResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return revokeInvitation(inTeam.getToken, invitationId);
}
