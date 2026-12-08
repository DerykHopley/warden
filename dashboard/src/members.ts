// The Team's people as Warden stores them, an Admin giving one of them a Role, an Admin inviting someone, listing
// the invitations not accepted yet and revoking one, an Admin listing who has linked a laptop and clearing a link, and
// an Admin giving a person a Laptop profile.
// The members routes' 409s and their no-Team 403s carry a code (`ConflictBody`, `NoTeamBody`), so each cause is told
// apart by it, never by the server's words.
import {
  ConflictBody,
  InvitationBody,
  InvitationsBody,
  LaptopProfileRefusalBody,
  MembersBody,
  NO_SUCH_LAPTOP_PROFILE,
  NoTeamBody,
  PendingInvitation,
  PseudonymLinksBody,
  TeamMember,
  type ConflictCode,
  type InviteBody,
  type LinkedPerson,
  type NotOpenedPerson,
  type PendingClaim,
  type Role,
} from "@warden/contracts";
import { callWarden, parsed, serverError, type GetToken, type Refused } from "./api.ts";
import { askInTeam, writeInTeam, type TeamCheckRefused } from "./products.ts";

export type MembersResult =
  /** `notOpened`: the people in the Clerk Organization with no Role yet (#634); none from a server that sends none. */
  | { kind: "members"; members: TeamMember[]; notOpened: NotOpenedPerson[] }
  /** 403: the session has no Team (its active Organization went away). */
  | { kind: "no-team" }
  /** 409: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  | Refused;

export async function fetchMembers(getToken: GetToken): Promise<MembersResult> {
  const res = await callWarden(getToken, "/api/team/members");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, MembersBody);
  return body === undefined
    ? { kind: "not-answering" }
    : { kind: "members", members: body.members, notOpened: body.notOpened ?? [] };
}

/** A refusal's code, read with the contracts' own schemas, so a code renamed there fails `tsc` where it's compared. */
const CodedBody = ConflictBody.pick({ code: true }).or(NoTeamBody.pick({ code: true }));

/** The `code` a refusal's body carries (`ConflictBody`, `NoTeamBody`), or undefined when it carries none. */
async function codeOf(res: Response): Promise<ConflictCode | NoTeamBody["code"] | undefined> {
  try {
    const body = CodedBody.safeParse(await res.json());
    return body.success ? body.data.code : undefined;
  } catch {
    // A body that isn't JSON carries no code.
    return undefined;
  }
}

/** A 409 by its code: `team_not_opened` is the Team not opened; any other code, or none, is `otherwise`. */
async function teamNotOpenedOr<K extends string>(
  res: Response,
  otherwise: K,
): Promise<{ kind: "team-not-opened" | K }> {
  return { kind: (await codeOf(res)) === "team_not_opened" ? "team-not-opened" : otherwise };
}

/**
 * A 403 by its code: `no_team` is the person no longer in the Team (Clerk's membership list no longer holds them);
 * anything else is their Role. Every Admin-only Team route's `requireRole` answers both (the Laptop profiles' too).
 */
export async function noTeamOrNotAdmin(res: Response): Promise<{ kind: "no-team" | "not-admin" }> {
  return { kind: (await codeOf(res)) === "no_team" ? "no-team" : "not-admin" };
}

export type RoleChangeResult =
  | { kind: "changed"; member: TeamMember }
  /** 403 without `no_team`: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: Clerk's membership list no longer holds the person asking; nothing changed. */
  | { kind: "no-team" }
  /** 409 `last_admin` (or no code): the change would leave the Team with no Admin. */
  | { kind: "last-admin" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk didn't take the change, or its membership list couldn't be read, so Warden changed nothing. */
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
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return teamNotOpenedOr(res, "last-admin");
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
  /** 409 `already_invited` (or no code): the address already has a pending invitation. */
  | { kind: "already-invited" }
  /** 409 `already_member`: the address is already in the Team's Clerk Organization, opened Warden or not (#634). */
  | { kind: "already-member" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so no invitation was sent. */
  | { kind: "clerk-unreachable" }
  /** 404 in `NO_SUCH_LAPTOP_PROFILE`'s words: the chosen Laptop profile is no longer in the Team; Clerk wasn't asked. */
  | { kind: "no-such-laptop-profile" }
  /** 429 (`callWarden` reads every 429 alike): the Team's invitations an hour; seconds to wait, when the server said. */
  | Refused;

/** A 404 in `NO_SUCH_LAPTOP_PROFILE`'s words is the profile gone (the routes give it no code); any other is `otherwise`. */
async function noSuchProfileOr<K extends string>(
  res: Response,
  otherwise: K,
): Promise<{ kind: "no-such-laptop-profile" | K }> {
  return {
    kind:
      (await serverError(res)) === NO_SUCH_LAPTOP_PROFILE ? "no-such-laptop-profile" : otherwise,
  };
}

/** The invitation route's 409 by its code: the Team not opened, already in the Team, or else already invited. */
async function invitationConflict(
  res: Response,
): Promise<{ kind: "team-not-opened" | "already-member" | "already-invited" }> {
  const code = await codeOf(res);
  if (code === "team_not_opened") return { kind: "team-not-opened" };
  return { kind: code === "already_member" ? "already-member" : "already-invited" };
}

/**
 * `POST /api/team/invitations`: invites `body.emailAddress` into the session's Team with `body.role`, and the Laptop
 * profile `body.laptopProfileId` when it's sent (#818).
 */
export async function sendInvitation(
  getToken: GetToken,
  body: InviteBody,
): Promise<InvitationResult> {
  const res = await callWarden(getToken, "/api/team/invitations", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (res.status === 400) return { kind: "refused", error: await serverError(res) };
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 404) return noSuchProfileOr(res, "not-answering");
  if (res.status === 409) return invitationConflict(res);
  if (res.status === 502) return { kind: "clerk-unreachable" };
  const invitation = await parsed(res, InvitationBody);
  return invitation === undefined ? { kind: "not-answering" } : { kind: "invited", invitation };
}

export type LaptopProfileChangeResult =
  /** 204: the person has the profile now, or none with null. */
  | { kind: "changed" }
  /** 404 "No such member": the person is no longer in the Team. */
  | { kind: "no-such-member" }
  /** 404 in `NO_SUCH_LAPTOP_PROFILE`'s words: the profile is no longer in the Team. */
  | { kind: "no-such-laptop-profile" }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person asking isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  | Refused;

/** 409 `profile_held`: a give only if none is held found the person holding another profile, and wrote nothing. */
export type LaptopProfileHeld = { kind: "profile-held" };

/**
 * `PUT /api/team/members/:userId/laptop-profile`: gives the person the Laptop profile `laptopProfileId`, replacing any
 * they have, or takes theirs away with null (spec #562, story 2). With `onlyIfNoneHeld` (Setup's give, #1247), it
 * gives it only while they hold none, and may answer `profile-held`; People's give never sends it.
 */
export function changeMemberLaptopProfile(
  getToken: GetToken,
  userId: string,
  laptopProfileId: string | null,
): Promise<LaptopProfileChangeResult>;
export function changeMemberLaptopProfile(
  getToken: GetToken,
  userId: string,
  laptopProfileId: string,
  guard: { onlyIfNoneHeld: true },
): Promise<LaptopProfileChangeResult | LaptopProfileHeld>;
export async function changeMemberLaptopProfile(
  getToken: GetToken,
  userId: string,
  laptopProfileId: string | null,
  guard?: { onlyIfNoneHeld: true },
): Promise<LaptopProfileChangeResult | LaptopProfileHeld> {
  const res = await callWarden(
    getToken,
    `/api/team/members/${encodeURIComponent(userId)}/laptop-profile`,
    { method: "PUT", body: { laptopProfileId, ...guard } },
  );
  if (!(res instanceof Response)) return res;
  if (res.status === 204) return { kind: "changed" };
  if (res.status === 404) return noSuchProfileOr(res, "no-such-member");
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) {
    if (guard !== undefined && (await isProfileHeld(res.clone()))) return { kind: "profile-held" };
    return teamNotOpenedOr(res, "not-answering");
  }
  return { kind: "not-answering" };
}

/** Whether a 409 is coded `profile_held` (#1247), read with the contracts' own schema. */
async function isProfileHeld(res: Response): Promise<boolean> {
  const body = LaptopProfileRefusalBody.safeParse(await res.json().catch(() => null));
  return body.success && body.data.code === "profile_held";
}

export type InvitationsResult =
  | { kind: "invitations"; invitations: PendingInvitation[] }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk refused or didn't answer, so nothing was listed. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `GET /api/team/invitations`: the session's Team's invitations not accepted yet (Admin only). */
export async function fetchInvitations(getToken: GetToken): Promise<InvitationsResult> {
  const res = await callWarden(getToken, "/api/team/invitations");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return teamNotOpenedOr(res, "not-answering");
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
  /** 403 `no_team`: the person isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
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
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return teamNotOpenedOr(res, "not-answering");
  if (res.status === 502) return { kind: "clerk-unreachable" };
  return { kind: "not-answering" };
}

export type PseudonymLinksResult =
  /** Who in the Team has linked a laptop, and when, and the pending claims (#848): never a pseudonym. */
  | { kind: "links"; links: LinkedPerson[]; claims: PendingClaim[] }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk's membership list couldn't be read, so nothing was listed. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `GET /api/team/pseudonym-links`: who in the session's Team has linked a laptop (Admin only, story 9). */
export async function fetchPseudonymLinks(getToken: GetToken): Promise<PseudonymLinksResult> {
  const res = await callWarden(getToken, "/api/team/pseudonym-links");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return teamNotOpenedOr(res, "not-answering");
  if (res.status === 502) return { kind: "clerk-unreachable" };
  const body = await parsed(res, PseudonymLinksBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "links", ...body };
}

export type LinkClearResult =
  /** 204: the link is gone, and the clear logged. */
  | { kind: "cleared" }
  /** 404: the person has no link (any more). */
  | { kind: "no-link" }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person asking isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk's membership list couldn't be read, so nothing was cleared. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `DELETE /api/team/members/:userId/pseudonym`: clears that person's laptop link in the session's Team (story 9). */
export async function clearPseudonymLink(
  getToken: GetToken,
  userId: string,
): Promise<LinkClearResult> {
  const res = await callWarden(
    getToken,
    `/api/team/members/${encodeURIComponent(userId)}/pseudonym`,
    { method: "DELETE" },
  );
  if (!(res instanceof Response)) return res;
  if (res.status === 204) return { kind: "cleared" };
  if (res.status === 404) return { kind: "no-link" };
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) return teamNotOpenedOr(res, "not-answering");
  if (res.status === 502) return { kind: "clerk-unreachable" };
  return { kind: "not-answering" };
}

export type ClaimConfirmResult =
  /** 204: the person's pending claim is now their verified link, and any typed link to that name is gone (#848). */
  | { kind: "confirmed" }
  /** 404: the person has no pending claim (any more). */
  | { kind: "no-claim" }
  /** 409 `name_taken`: someone else in the Team linked the user name first, so the claim stays pending. */
  | { kind: "name-taken" }
  /** 403: the person asking isn't an Admin (any more). */
  | { kind: "not-admin" }
  /** 403 `no_team`: the person asking isn't in the Team any more (Clerk's membership list no longer holds them). */
  | { kind: "no-team" }
  /** 409 `team_not_opened`: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  /** 502: Clerk's membership list couldn't be read, so nothing was confirmed. */
  | { kind: "clerk-unreachable" }
  | Refused;

/** `POST /api/team/members/:userId/pseudonym-claim`: confirms that person's pending claim in the session's Team (story 7). */
export async function confirmPseudonymClaim(
  getToken: GetToken,
  userId: string,
): Promise<ClaimConfirmResult> {
  const res = await callWarden(
    getToken,
    `/api/team/members/${encodeURIComponent(userId)}/pseudonym-claim`,
    { method: "POST" },
  );
  if (!(res instanceof Response)) return res;
  if (res.status === 204) return { kind: "confirmed" };
  if (res.status === 404) return { kind: "no-claim" };
  if (res.status === 403) return noTeamOrNotAdmin(res);
  if (res.status === 409) {
    const code = await codeOf(res);
    if (code === "name_taken") return { kind: "name-taken" };
    return { kind: code === "team_not_opened" ? "team-not-opened" : "not-answering" };
  }
  if (res.status === 502) return { kind: "clerk-unreachable" };
  return { kind: "not-answering" };
}

/**
 * Reads the Team's people as `fetchMembers` does, but only once /api/me says the session is in `team`, the Team People
 * was opened in, and with the token that answer was asked with (`askInTeam`): right after a Team switch Clerk can still
 * hand out a token for the Team just left, and the list names no Team. While /api/me names another Team, or gives no
 * answer, nothing is read.
 */
export const fetchMembersInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchMembers);

/** Reads the pending invitations as `fetchInvitations` does, only once /api/me confirms `team` (as `fetchMembersInTeam`). */
export const fetchInvitationsInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchInvitations);

/** Reads the laptop links as `fetchPseudonymLinks` does, only once /api/me confirms `team` (as `fetchMembersInTeam`). */
export const fetchPseudonymLinksInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchPseudonymLinks);

/**
 * Changes a Role as `changeMemberRole` does, but only once /api/me says the session is in `team`, the Team People was
 * opened in, and with the token that answer was asked with (`writeInTeam`): right after a Team switch Clerk can still
 * hand out a token for the Team just left. While /api/me names another Team, or gives no answer, nothing is sent.
 */
export function changeMemberRoleInTeam(
  getToken: GetToken,
  team: string | null,
  userId: string,
  role: Role,
): Promise<RoleChangeResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => changeMemberRole(confirmed, userId, role));
}

/** Gives a Laptop profile as `changeMemberLaptopProfile` does, only once /api/me confirms `team` (as a Role change). */
export function changeMemberLaptopProfileInTeam(
  getToken: GetToken,
  team: string | null,
  userId: string,
  laptopProfileId: string | null,
): Promise<LaptopProfileChangeResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) =>
    changeMemberLaptopProfile(confirmed, userId, laptopProfileId),
  );
}

/** Sends an invitation as `sendInvitation` does, only once /api/me confirms `team` (as `changeMemberRoleInTeam`). */
export function sendInvitationInTeam(
  getToken: GetToken,
  team: string | null,
  body: InviteBody,
): Promise<InvitationResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => sendInvitation(confirmed, body));
}

/** Revokes an invitation as `revokeInvitation` does, only once /api/me confirms `team` (as `changeMemberRoleInTeam`). */
export function revokeInvitationInTeam(
  getToken: GetToken,
  team: string | null,
  invitationId: string,
): Promise<RevokeResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => revokeInvitation(confirmed, invitationId));
}

/** Clears a laptop link as `clearPseudonymLink` does, only once /api/me confirms `team` (as `changeMemberRoleInTeam`). */
export function clearPseudonymLinkInTeam(
  getToken: GetToken,
  team: string | null,
  userId: string,
): Promise<LinkClearResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => clearPseudonymLink(confirmed, userId));
}

/** Confirms a pending claim as `confirmPseudonymClaim` does, only once /api/me confirms `team` (as a link clear). */
export function confirmPseudonymClaimInTeam(
  getToken: GetToken,
  team: string | null,
  userId: string,
): Promise<ClaimConfirmResult | TeamCheckRefused> {
  return writeInTeam(getToken, team, (confirmed) => confirmPseudonymClaim(confirmed, userId));
}
