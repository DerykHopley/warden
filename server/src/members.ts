// The members module: each person's Role in their Team (ADR 0008). Clerk says who someone is and which Team they're
// in; Warden's own `team_members` table says their Role. `writeCreatedTeam` writes a Team with its creator as Admin,
// and opening Warden in an existing Team joins it, as a Member or with the Role an invitation carries; opening an
// Organization with no Team row writes nothing (spec #845, Q1). Every call reaches the
// database through withTeam, one transaction each (ADR 0006), and every change appends a Role history row. An Admin
// gives Roles; a Warden Admin is Clerk's org:admin and nobody else is, kept in step through the Clerk seam, and a Team
// always keeps one Admin (threat A8).
import { sql, type Transaction } from "kysely";
import { GuidePlace, Role, type InvitationBody } from "@warden/contracts";
import { isPgError } from "./database.ts";
import type { Logger } from "./log.ts";
import type { Database, RoleChange } from "./schema.ts";
import type { WithTeam } from "./with-team.ts";

/** What Warden asks of Clerk's Backend API: one person's Clerk role in one Organization. */
export type MembershipRoleChange = {
  organizationId: string;
  userId: string;
  role: ClerkRole;
};

type ClerkRole = "org:admin" | "org:member";

/** Clerk set the role, or has no such membership (the person left the Organization). */
export type ClerkAnswer = "set" | "not_a_member";

/**
 * What Warden writes to a Clerk invitation's `publicMetadata`: the Warden Role the person joins with, and who invited
 * them. Clerk moves it to the membership when the invitation is accepted, and only its Backend API can set it.
 */
export type InvitationMetadata = { wardenRole: Role; invitedBy: string };

/** One invitation, as Warden asks Clerk's Backend API to send it. */
export type ClerkInvitationRequest = {
  organizationId: string;
  emailAddress: string;
  /**
   * Always org:member, whatever Role it carries: Clerk grants it on acceptance, whatever has happened to the inviter
   * since. An invited Admin is made org:admin at their first visit, and only while the inviter is still an Admin (#612).
   */
  role: "org:member";
  inviterUserId: string;
  publicMetadata: InvitationMetadata;
  /** Where the invitation's link lands; without one, Clerk's own page. */
  redirectUrl?: string;
};

/**
 * Clerk sent the invitation, or refused it as the address is already invited (`already_invited`) or already in the
 * Organization (`already_member`).
 */
export type ClerkInvited =
  { kind: "invited"; id: string } | { kind: "already_invited" } | { kind: "already_member" };

/**
 * The Clerk seam: production calls Clerk's Backend API (`clerkOrganizations`); tests pass a fake. Each call throws when
 * Clerk refuses for a reason its answer doesn't name.
 */
export type ClerkOrganizations = {
  setMembershipRole(change: MembershipRoleChange): Promise<ClerkAnswer>;
  /** Sends one invitation; Clerk emails it. */
  invite(request: ClerkInvitationRequest): Promise<ClerkInvited>;
  /**
   * When each of the Organization's invitations made at or after `since` was made, whatever its status now. It stops
   * once it has found `enough`, so it answers at most that many, which needn't be the newest.
   */
  invitationsSince(organizationId: string, since: Date, enough: number): Promise<Date[]>;
  /**
   * The `publicMetadata` of this person's membership in this Organization, as Clerk holds it (an accepted invitation's
   * lands there; `{}` when it has none), or null exactly when Clerk has no such membership. Read as it is: the members
   * module checks it.
   */
  invitedRole(organizationId: string, userId: string): Promise<Record<string, unknown> | null>;
  /** Every person's user id in the Organization, from every page of Clerk's membership list. */
  memberIds(organizationId: string): Promise<string[]>;
  /** Every invitation of the Organization's not accepted, revoked or expired yet, from every page of Clerk's list. */
  pendingInvitations(organizationId: string): Promise<ClerkPendingInvitation[]>;
  /**
   * Revokes one of the Organization's pending invitations, naming who asked. `no_such_invitation` when Clerk holds no
   * such invitation in that Organization, or it's no longer pending.
   */
  revokeInvitation(
    organizationId: string,
    invitationId: string,
    requestingUserId: string,
  ): Promise<"revoked" | "no_such_invitation">;
};

/**
 * One pending invitation, as Clerk holds it: its `publicMetadata` read as it is (`{}` when it has none), so the members
 * module checks the Role it carries.
 */
export type ClerkPendingInvitation = {
  id: string;
  emailAddress: string;
  invitedAt: Date;
  publicMetadata: Record<string, unknown>;
};

/** One person's row in their Team (the API sends it as the contracts' `TeamMember`, `joinedAt` as an ISO string). */
export type TeamMemberRow = {
  userId: string;
  role: Role;
  joinedAt: Date;
  /** They've left the Clerk Organization, but are kept as the Team's only Admin (threat A8) until another is made. */
  left?: true;
};

/** An Admin (`actorId`) giving `userId` the Role `role` in `team`. */
export type RoleChangeRequest = { team: string; userId: string; role: Role; actorId: string };

export type RoleChanged =
  /** Written: the row and one `changed` history row; Clerk told when Admin was given or taken away. */
  | { kind: "changed"; member: TeamMemberRow }
  /** They already had that Role: nothing written; Clerk told that Role's Clerk role again, to heal a mismatch. */
  | { kind: "unchanged"; member: TeamMemberRow }
  /** Nobody with that user id is in the Team (or they haven't opened Warden yet). */
  | { kind: "no_such_member" }
  /** It would leave the Team with no Admin. Nothing written, Clerk not called. */
  | { kind: "last_admin" }
  /** The actor isn't an Admin any more (a change committed while theirs waited for the lock). Nothing written. */
  | { kind: "not_admin" }
  /** Clerk's membership list doesn't hold the actor: they've left the Organization. Nothing written, Clerk not told. */
  | { kind: "not_in_team" }
  /**
   * Clerk refused, or didn't answer in time, so the transaction rolled back: nothing changed. Also when Clerk's
   * membership list can't be read first, whatever the change.
   */
  | { kind: "clerk_refused"; error: unknown };

/** A person opening Warden in a Team, as their verified session token says. */
export type Visitor = {
  team: string;
  userId: string;
  /**
   * Their Clerk role in the Team, `org:admin` or `org:member`. It never raises their Warden Role: a joining org:admin
   * who isn't joining as an Admin is set to org:member.
   */
  clerkRole: string | null;
};

export type Opened =
  /**
   * `firstVisit`: their first-day row says they still land on Me, from the visit that wrote their `team_members` row
   * until `firstDay` is first read. False for someone with no first-day row (in the Team before first days were kept).
   * `firstDayShown`: they haven't hidden their first day (no first-day row: they haven't).
   */
  | { kind: "in_team"; role: Role; firstVisit: boolean; firstDayShown: boolean }
  /**
   * The Organization has no Team row: it wasn't created on Warden. Nothing was written, whatever their Clerk role (a
   * Team is written only by `writeCreatedTeam`).
   */
  | { kind: "team_not_created" }
  /**
   * Their first visit to an existing Team (or first since a left row), and Clerk has no membership for them: a session
   * token from before they were removed. Answered as someone with no Team; nothing was written.
   */
  | { kind: "not_in_team" }
  /**
   * Their first visit to an existing Team, and Clerk couldn't be read for the Role they were invited with, or wouldn't
   * make an invited Admin its org:admin. Nothing was written, so the next visit still applies it.
   */
  | { kind: "clerk_unreachable" };

/** An Admin (`actorId`) inviting `emailAddress` into `team` with the Role `role`. */
export type InviteRequest = {
  team: string;
  emailAddress: string;
  role: Role;
  actorId: string;
  /** Where the invitation's link lands; without one, Clerk's own page. */
  redirectUrl?: string;
};

export type Invited =
  /** Clerk sent it. */
  | { kind: "invited"; invitation: InvitationBody }
  /** The Team sent INVITATIONS_PER_HOUR in the last hour; the oldest of them leaves the hour in `retryAfterSeconds`. */
  | { kind: "rate_limited"; retryAfterSeconds: number }
  /** Clerk says the address already has a pending invitation. */
  | { kind: "already_invited" }
  /** Clerk says the address is already in the Organization: in the People list, or not opened Warden yet (#634). */
  | { kind: "already_member" }
  /** The actor isn't an Admin any more (a change committed while theirs waited for the lock). */
  | { kind: "not_admin" }
  /** Clerk's membership list doesn't hold the actor: they've left the Organization. Nothing sent or written. */
  | { kind: "not_in_team" }
  /** Clerk refused for another reason, or didn't answer in time. */
  | { kind: "clerk_refused"; error: unknown };

/** One pending invitation, as the API lists it (`invitedAt` as an ISO string in the contracts' `PendingInvitation`). */
export type PendingInvitationRow = InvitationBody & { invitedAt: Date };

export type PendingListed =
  | { kind: "listed"; invitations: PendingInvitationRow[] }
  /** Clerk's membership list doesn't hold the person asking: they've left the Organization. Nothing listed. */
  | { kind: "not_in_team" }
  /** Clerk refused, or didn't answer in time. */
  | { kind: "clerk_refused"; error: unknown };

/** An Admin (`actorId`) revoking one of `team`'s pending invitations. */
export type RevokeRequest = { team: string; invitationId: string; actorId: string };

export type Revoked =
  /** Clerk revoked it. */
  | { kind: "revoked" }
  /** Clerk holds no such invitation for the Team (another Team's included), or it's no longer pending. */
  | { kind: "no_such_invitation" }
  /** The actor isn't an Admin any more (a change committed while theirs waited for the lock). Clerk not called. */
  | { kind: "not_admin" }
  /** Clerk's membership list doesn't hold the actor: they've left the Organization. Nothing revoked. */
  | { kind: "not_in_team" }
  /** Clerk refused for another reason, or didn't answer in time. */
  | { kind: "clerk_refused"; error: unknown };

export type Listed =
  | {
      kind: "listed";
      members: TeamMemberRow[];
      /**
       * The user id of each person Clerk's membership list holds with no `team_members` row: they haven't opened
       * Warden yet (#634). In Clerk's order; empty when its list couldn't be read.
       */
      notOpened: string[];
    }
  /** Clerk's membership list doesn't hold the person asking: they've left the Organization. Nothing written. */
  | { kind: "not_in_team" };

/** A person's link to their pseudonym in a Team, and when it was made (`linkedAt` as an ISO string in the API). */
export type PseudonymLinkRow = { pseudonym: string; linkedAt: Date };

/** A person (`userId`) claiming the pseudonym their laptop user name gives. The user name itself is never passed. */
export type PseudonymClaim = { team: string; userId: string; pseudonym: string };

export type PseudonymClaimed =
  /** The link is made. */
  | { kind: "linked"; link: PseudonymLinkRow }
  /** The person already has this very link; nothing written. */
  | { kind: "already_yours"; link: PseudonymLinkRow }
  /** The person already has a link to another pseudonym, which stays; nothing written. */
  | { kind: "already_linked" }
  /** Someone else in the Team has this pseudonym; nothing written. */
  | { kind: "pseudonym_taken" }
  /** The person has no `team_members` row (the leave step dropped them); nothing written. */
  | { kind: "not_in_team" };

/** One person in the Team with a link, and when they made it: never the pseudonym (`linkedAt` an ISO string in the API). */
export type LinkedPersonRow = { userId: string; linkedAt: Date };

export type PseudonymLinksListed =
  | { kind: "listed"; links: LinkedPersonRow[] }
  /** Clerk's membership list doesn't hold the person asking: they've left the Organization. Nothing listed. */
  | { kind: "not_in_team" }
  /** Clerk refused, or didn't answer in time. */
  | { kind: "clerk_refused"; error: unknown };

/** An Admin (`actorId`) clearing a person's (`userId`) link to their pseudonym in `team`. */
export type LinkClear = { team: string; userId: string; actorId: string };

export type LinkCleared =
  /** The link is deleted, and one clear row appended, in one transaction. */
  | { kind: "cleared" }
  /** The person has no link in the Team (no such person included); nothing written. */
  | { kind: "no_link" }
  /** The actor isn't an Admin any more (a change committed while theirs waited for the lock). Nothing written. */
  | { kind: "not_admin" }
  /** Clerk's membership list doesn't hold the actor: they've left the Organization. Nothing written. */
  | { kind: "not_in_team" }
  /** Clerk's membership list couldn't be read. Nothing written. */
  | { kind: "clerk_refused"; error: unknown };

export type Members = {
  /** The visitor's Role in their Team, after the first-use step: joining it. A Team with no row is never created here. */
  open(visitor: Visitor): Promise<Opened>;
  /**
   * Everyone in `team`, oldest member first, after dropping each person who has left the Clerk Organization (a left
   * history row by their own hand). The Team's only Admin is kept, marked `left`, when every Admin has left. Beside
   * them, everyone in the Clerk Organization who hasn't opened Warden yet. When Clerk can't be read, nobody is dropped,
   * nobody is listed as not opened, and it's logged.
   */
  list(team: string, askedBy: string): Promise<Listed>;
  /**
   * Gives a person a Role. The actor must be an Admin; it's checked again under the Team's lock. People who have left
   * the Clerk Organization are dropped first, as `list` drops them, so the last-Admin rule counts only Admins still in
   * it; when Clerk's membership list can't be read, nothing changes (`clerk_refused`).
   */
  changeRole(request: RoleChangeRequest): Promise<RoleChanged>;
  /**
   * Sends an invitation through Clerk, carrying the Role, unless the Team is at its hourly limit. The actor must be an
   * Admin, checked under the Team's lock, which the count and the send hold too. People who have left the Clerk
   * Organization are dropped first, as `list` drops them, so someone invited back joins with the Role it carries; when
   * Clerk's membership list can't be read, nothing is sent (`clerk_refused`).
   */
  invite(request: InviteRequest): Promise<Invited>;
  /**
   * The Team's invitations not accepted, revoked or expired yet, read from Clerk, for `askedBy` while Clerk's
   * membership list still holds them (as `invite` checks). Each lists the Role its first visit would give (`open`):
   * Lead or Admin only while its inviter is still an Admin of the Team and still in the Organization, else Member.
   */
  pendingInvitations(team: string, askedBy: string): Promise<PendingListed>;
  /**
   * Revokes one of the Team's pending invitations in Clerk, naming the actor, while Clerk's membership list still holds
   * them (as `invite` checks). The actor must be an Admin, checked under the Team's lock, which the revoke holds too.
   */
  revokeInvitation(request: RevokeRequest): Promise<Revoked>;
  /**
   * Links the person to a pseudonym in their Team, first come: one link per person, one person per pseudonym. A link
   * is deleted with the person's `team_members` row, so the leave step drops it too.
   */
  claimPseudonym(claim: PseudonymClaim): Promise<PseudonymClaimed>;
  /** The person's own link in the Team, if they have one. */
  pseudonymLink(team: string, userId: string): Promise<PseudonymLinkRow | undefined>;
  /**
   * Who in the Team has a link, and when they made it, earliest first, never the pseudonym, for `askedBy` while Clerk's
   * membership list still holds them (as `pendingInvitations` checks). People who have left the Clerk Organization are
   * dropped first, as `list` drops them, so it names only people `list` shows.
   */
  pseudonymLinks(team: string, askedBy: string): Promise<PseudonymLinksListed>;
  /**
   * Deletes a person's link and appends one row to the clear log (`pseudonym_link_clears`), in one transaction, while
   * Clerk's membership list still holds the actor (as `revokeInvitation` checks). The actor must be an Admin, checked
   * under the Team's lock, which the clear holds too. The person and the pseudonym are both free to claim again.
   */
  clearPseudonymLink(request: LinkClear): Promise<LinkCleared>;
  /**
   * The person's first-day section: whether they've hidden it. Reading it ends their first visit, so `open` answers
   * `firstVisit: false` from then on; a second read writes nothing. Someone with no first-day row hasn't hidden it.
   * After the leave step (no `team_members` row) it reads and writes nothing (`not_in_team`).
   */
  firstDay(team: string, userId: string): Promise<FirstDay>;
  /**
   * Hides or shows the person's first-day section. Someone with no first-day row gets one, on no first visit. A first
   * day is deleted with the person's `team_members` row, so after the leave step this writes nothing (`not_in_team`).
   */
  setFirstDayDismissed(change: FirstDayChange): Promise<FirstDayChanged>;
  /**
   * Saves an Admin's place in their first day's guide (#945), the latest replacing the one before, leaving the rest of
   * their first day as it was. Someone with no first-day row gets one, on no first visit. After the leave step this
   * writes nothing (`not_in_team`). The caller checks the place is one the guide's script has (`GuidePlace`).
   */
  setGuidePlace(change: GuidePlaceChange): Promise<GuidePlaceChanged>;
};

export type FirstDay =
  /**
   * Whether they've hidden their first-day section, and their place in the guide: null with none, or one the guide's
   * script no longer has.
   */
  | { kind: "in_team"; dismissed: boolean; guidePlace: GuidePlace | null }
  /** The person has no `team_members` row (the leave step dropped them); nothing read or written. */
  | { kind: "not_in_team" };

/** A person (`userId`) hiding (`dismissed: true`) or showing their first-day section in `team`. */
export type FirstDayChange = { team: string; userId: string; dismissed: boolean };

export type FirstDayChanged =
  /** Written; the person's place in the guide as stored. */
  | { kind: "set"; dismissed: boolean; guidePlace: GuidePlace | null }
  /** The person has no `team_members` row (the leave step dropped them); nothing written. */
  | { kind: "not_in_team" };

/** A person (`userId`) saving their place in their first day's guide in `team`. */
export type GuidePlaceChange = { team: string; userId: string; place: GuidePlace };

export type GuidePlaceChanged =
  | { kind: "set"; place: GuidePlace }
  /** The person has no `team_members` row (the leave step dropped them); nothing written. */
  | { kind: "not_in_team" };

/** A stored guide place, or null when there's none or the guide's script no longer has it. */
const guidePlaceOf = (stored: unknown): GuidePlace | null => {
  const parsed = GuidePlace.safeParse(stored);
  return parsed.success ? parsed.data : null;
};

/** Clerk makes whoever creates an Organization its `org:admin`. */
const CLERK_ADMIN = "org:admin";

/** How long a call waits for Clerk (mostly while it holds the Team's lock and a connection). */
export const CLERK_TIMEOUT_MS = 5000;

/** How many invitations a Team sends in any hour, whatever became of them: ADR 0008's Team size. Each sends an email. */
export const INVITATIONS_PER_HOUR = 20;

const HOUR_MS = 60 * 60 * 1000;

/** The key of a Team's members lock (`pg_advisory_xact_lock`), which first visits and Role changes take. */
export function teamLockKey(team: string): string {
  return `team_members:${team}`;
}

/** Thrown by `writeCreatedTeam` when Warden already has the Team: nothing was written. */
export class TeamAlreadyCreated extends Error {
  constructor(team: string) {
    super(`Warden already has the Team ${team}`);
    this.name = "TeamAlreadyCreated";
  }
}

/**
 * Writes a new Team with `userId` as its Admin, in one transaction under the Team's lock: its `teams` row, their
 * `team_members` row, a `created_team` Role history row by their own hand, and a first day that doesn't land on Me,
 * as its creator lands on Setup (spec #845). The only way a Team is written: by Team creation and by every seed.
 * Throws TeamAlreadyCreated, writing nothing, when the Team exists, so two writes at once leave one Team.
 */
export async function writeCreatedTeam(
  withTeam: WithTeam,
  { team, userId }: { team: string; userId: string },
): Promise<void> {
  await withTeam(team, async (tx) => {
    await lockTeam(tx, team);
    if ((await tx.selectFrom("teams").select("id").executeTakeFirst()) !== undefined) {
      throw new TeamAlreadyCreated(team);
    }
    await tx.insertInto("teams").values({ id: team }).execute();
    await tx
      .insertInto("team_members")
      .values({ team_id: team, user_id: userId, role: "admin" })
      .execute();
    await tx
      .insertInto("role_history")
      .values({
        team_id: team,
        user_id: userId,
        role_before: null,
        role_after: "admin",
        change: "created_team",
        actor_id: userId,
      })
      .execute();
    await tx
      .insertInto("first_days")
      .values({ team_id: team, user_id: userId, lands_on_me: false })
      .execute();
  });
}

/** Thrown inside the transaction so it rolls back, and turned into `clerk_refused` outside it. */
class ClerkRefused extends Error {
  constructor(cause: unknown) {
    super("Clerk refused", { cause });
  }
}

const MEMBER_COLUMNS = ["user_id", "role", "joined_at"] as const;

type MemberColumns = { user_id: string; role: Role; joined_at: Date };

/**
 * Clerk's membership list for a Team, as `checkPeople` reads it: who Clerk holds, and the rows (`stamp`ed) stored just
 * before its list was read.
 */
type PeopleCheck = { kind: "read"; inClerk: Set<string>; before: Set<string> };

/** The answer when Clerk's membership list can't be read and nothing may change. */
const refused = (error: unknown) => ({ kind: "clerk_refused" as const, error });

/** What an invitation's metadata gives on its first visit, as `invitationGives` reads it. */
type InvitationGives =
  /** It carries no Role (sent outside Warden). */
  | { kind: "none" }
  /** Its `wardenRole` isn't a Role. */
  | { kind: "not_a_role" }
  /** Its Role, by its inviter's hand. */
  | { kind: "given"; role: Role; invitedBy: string }
  /** Its inviter can't give it now: not an Admin of the Team, or (for Lead or Admin) not in the Organization. */
  | { kind: "not_given"; role: Role };

export function createMembers({
  withTeam,
  clerkOrganizations,
  logger,
  clerkTimeoutMs = CLERK_TIMEOUT_MS,
}: {
  withTeam: WithTeam;
  clerkOrganizations: ClerkOrganizations;
  logger: Logger;
  clerkTimeoutMs?: number;
}): Members {
  /** Clerk's answer to `call`, or a throw when it refuses or takes longer than `clerkTimeoutMs`. */
  async function askClerk<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Clerk didn't answer within ${clerkTimeoutMs} ms`)),
        clerkTimeoutMs,
      );
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Clerk's answer to `call`, or a ClerkRefused throw that rolls back the transaction it's asked from. */
  async function askClerkOrRollBack<T>(call: Promise<T>): Promise<T> {
    try {
      return await askClerk(call);
    } catch (error) {
      throw new ClerkRefused(error);
    }
  }

  /**
   * The Role a person's first visit to an existing Team joins them with, and whose hand the history row names: the Role
   * their invitation carried, from their membership's metadata in this Team only, by its inviter. It applies only on
   * the first visit since they joined the Organization or came back to it (no Role history in the Team yet, or a left
   * row last: the metadata stays on a membership for good, but a new membership carries the new invitation's), and a
   * Lead or Admin Role only while its inviter is still an Admin of the Team and still in the Clerk Organization.
   * Otherwise they join as a Member by their own hand, as anyone did before invitations; a Role that isn't applied is
   * logged. Someone Clerk has no membership for isn't in the Organization, whatever their history (removed before a
   * first visit, after a left row, or with a row removed some other way), and is visiting on an old session token:
   * "not_in_team", so they don't join.
   */
  async function invitedJoin(
    tx: Transaction<Database>,
    visitor: Visitor,
  ): Promise<{ role: Role; actorId: string } | "not_in_team"> {
    const asMember = { role: "member" as const, actorId: visitor.userId };
    const last = await lastChange(tx, visitor.userId);
    const metadata = await askClerkOrRollBack(
      clerkOrganizations.invitedRole(visitor.team, visitor.userId),
    );
    if (metadata === null) return "not_in_team";
    // History that isn't a left row: the membership's metadata is an invitation already used.
    if (last !== undefined && last !== "left") return asMember;
    const gives = await invitationGives(tx, metadata, async (invitedBy) =>
      (await askClerkOrRollBack(clerkOrganizations.memberIds(visitor.team))).includes(invitedBy),
    );
    const about = { team: visitor.team, userId: visitor.userId, wardenRole: metadata.wardenRole };
    switch (gives.kind) {
      case "given":
        return { role: gives.role, actorId: gives.invitedBy };
      case "not_a_role":
        logger.warn("an invitation's wardenRole isn't a Role; joining as a Member", about);
        return asMember;
      case "not_given":
        if (gives.role !== "member") {
          logger.warn(
            "an invitation's inviter isn't an Admin of the Team, still in its Organization, now; joining as a Member",
            { ...about, invitedBy: metadata.invitedBy },
          );
        }
        return asMember;
      case "none":
        return asMember;
    }
  }

  /**
   * What an invitation's metadata gives on its first visit (`invitedJoin`), so the People page lists the same Role: its
   * Role, by its inviter's hand, while the inviter is still an Admin of the Team and, for a Lead or Admin Role, still
   * in the Clerk Organization (`inOrganization`, asked only then). A kept Admin who has left the Organization (threat
   * A8) gives no Role above Member through an old invitation.
   */
  async function invitationGives(
    tx: Transaction<Database>,
    metadata: Record<string, unknown>,
    inOrganization: (userId: string) => Promise<boolean>,
  ): Promise<InvitationGives> {
    if (metadata.wardenRole === undefined) return { kind: "none" };
    const role = Role.safeParse(metadata.wardenRole);
    if (!role.success) return { kind: "not_a_role" };
    const invitedBy = metadata.invitedBy;
    if (
      typeof invitedBy === "string" &&
      (await roleOf(tx, invitedBy)) === "admin" &&
      (role.data === "member" || (await inOrganization(invitedBy)))
    ) {
      return { kind: "given", role: role.data, invitedBy };
    }
    return { kind: "not_given", role: role.data };
  }

  /**
   * Clerk's membership list for the Team, read outside any transaction so no lock or connection waits on Clerk, with
   * the rows stored just before it was read: only those can be judged by it (`dropLeavers`). Otherwise the caller's
   * early answer: "not_in_team" when the list doesn't hold `askedBy`, as they've left the Organization; `unreadable`'s,
   * given the rows as stored, when Clerk refuses or doesn't answer in time.
   */
  async function checkPeople<Unreadable>(
    team: string,
    askedBy: string,
    unreadable: (error: unknown, members: TeamMemberRow[]) => Unreadable,
  ): Promise<PeopleCheck | { kind: "not_in_team" } | Unreadable> {
    const rows = await withTeam(team, (tx) => memberRows(tx));
    let ids: string[];
    try {
      ids = await askClerk(clerkOrganizations.memberIds(team));
    } catch (error) {
      return unreadable(error, rows.map(toRow));
    }
    const inClerk = new Set(ids);
    if (!inClerk.has(askedBy)) return { kind: "not_in_team" };
    return { kind: "read", inClerk, before: new Set(rows.map(stamp)) };
  }

  /**
   * Drops each person Clerk's list (`check`) doesn't hold, with a left row by their own hand, and answers the rows that
   * stay, the one kept marked `left`. Run under the Team's lock, which first visits and Role changes take too. A row
   * stored after the list was read (someone joining meanwhile, or rejoining after a drop) isn't judged by it. When no
   * Admin is left, the departed Admin who joined first is kept, so the Team keeps one (threat A8).
   */
  async function dropLeavers(
    tx: Transaction<Database>,
    team: string,
    check: PeopleCheck,
  ): Promise<TeamMemberRow[]> {
    const rows = await memberRows(tx);
    const leaving = new Set(
      rows.filter((row) => check.before.has(stamp(row)) && !check.inClerk.has(row.user_id)),
    );
    const adminStays = rows.some((row) => row.role === "admin" && !leaving.has(row));
    const kept = adminStays ? undefined : [...leaving].find((row) => row.role === "admin");

    for (const row of leaving) {
      if (row === kept) continue;
      await tx.deleteFrom("team_members").where("user_id", "=", row.user_id).execute();
      await tx
        .insertInto("role_history")
        .values({
          team_id: team,
          user_id: row.user_id,
          role_before: row.role,
          role_after: null,
          change: "left",
          actor_id: row.user_id,
        })
        .execute();
    }
    return rows
      .filter((row) => !leaving.has(row) || row === kept)
      .map((row) => (row === kept ? { ...toRow(row), left: true as const } : toRow(row)));
  }

  return {
    open: async (visitor) => {
      let opened: Opened & { joined?: boolean };
      try {
        opened = await withTeam(
          visitor.team,
          async (tx): Promise<Opened & { joined?: boolean }> => {
            const known = await visitOf(tx, visitor.userId);
            if (known !== undefined) return { kind: "in_team", ...known };

            // First use by this person: one at a time per Team, so two first visits at once give one history row.
            // Read again under the lock, as the other visit may have just written it.
            await lockTeam(tx, visitor.team);
            const visit = await visitOf(tx, visitor.userId);
            if (visit !== undefined) return { kind: "in_team", ...visit };

            // An Organization with no Team row wasn't created on Warden: a first visit never creates one (spec #845).
            const team = await tx.selectFrom("teams").select("id").executeTakeFirst();
            if (team === undefined) return { kind: "team_not_created" };
            // Their Clerk role doesn't raise this: a Warden Role above Member comes with an Admin's invitation (in its
            // metadata, which only Clerk's Backend API sets), or is given in Warden. Clerk not answering rolls this
            // back, so the invited Role isn't lost by joining them as a Member.
            const invited = await invitedJoin(tx, visitor);
            if (invited === "not_in_team") return { kind: "not_in_team" };
            const { role: joinedAs, actorId } = invited;
            await join(tx, visitor, joinedAs, "joined", actorId);
            // A Warden Admin is Clerk's org:admin (ADR 0008). Raised before the commit, as changeRole does: when Clerk
            // won't, nothing is written.
            if (joinedAs === "admin" && visitor.clerkRole !== CLERK_ADMIN) {
              await syncClerk({
                organizationId: visitor.team,
                userId: visitor.userId,
                role: clerkRoleOf("admin"),
              });
            }
            return {
              kind: "in_team",
              role: joinedAs,
              firstVisit: true,
              firstDayShown: true,
              joined: true,
            };
          },
        );
      } catch (error) {
        if (!(error instanceof ClerkRefused)) throw error;
        logger.error("couldn't settle a joining person's Role with Clerk; nothing was written", {
          team: visitor.team,
          userId: visitor.userId,
          error: error.cause,
        });
        return { kind: "clerk_unreachable" };
      }
      if (opened.kind !== "in_team") return opened;

      // Clerk's org:admin is a Warden Admin and nobody else (ADR 0008): someone Clerk calls org:admin who joins as a
      // Member or a Lead is set to org:member. After the commit, as a failure here mustn't keep them out: it's logged.
      if (opened.joined && opened.role !== "admin" && visitor.clerkRole === CLERK_ADMIN) {
        const change = {
          organizationId: visitor.team,
          userId: visitor.userId,
          role: "org:member",
        } as const;
        try {
          if ((await askClerk(clerkOrganizations.setMembershipRole(change))) === "not_a_member")
            logger.warn("Clerk has no membership for a person joining their Team", change);
        } catch (error) {
          logger.error("couldn't set a joining person's Clerk role to org:member", {
            ...change,
            error,
          });
        }
      }
      const { role, firstVisit, firstDayShown } = opened;
      return { kind: "in_team", role, firstVisit, firstDayShown };
    },

    list: async (team, askedBy) => {
      const check = await checkPeople(team, askedBy, (error, members) => {
        logger.error("couldn't check the Team's people against Clerk; nobody was dropped", {
          team,
          error,
        });
        return { kind: "listed" as const, members, notOpened: [] };
      });
      if (check.kind !== "read") return check;
      const members = await withTeam(team, async (tx) => {
        await lockTeam(tx, team);
        return dropLeavers(tx, team, check);
      });
      // Judged against the rows as they stand under the lock, so someone who opened Warden meanwhile is a member only.
      const opened = new Set(members.map((member) => member.userId));
      const notOpened = [...check.inClerk].filter((userId) => !opened.has(userId));
      return { kind: "listed", members, notOpened };
    },

    changeRole: async ({ team, userId, role, actorId }) => {
      // Clerk's list first, as `invite` reads it, so the Admins counted below are those still in the Organization: a
      // departed Admin isn't the one that keeps the Team from having none. When it can't be read, nothing changes.
      const check = await checkPeople(team, actorId, refused);
      if (check.kind !== "read") return check;
      try {
        return await withTeam(team, async (tx): Promise<RoleChanged> => {
          // The same lock as a first visit, before anything is read: two Admins demoting each other at once, or a
          // change beside a first visit, run one at a time, so what's read below can't go stale.
          await lockTeam(tx, team);
          // Kept when the change is then refused (a 404, 409 or 403), as `list` would drop them; rolled back with
          // the rest only when Clerk refuses the change itself.
          await dropLeavers(tx, team, check);
          const row = await memberRow(tx, userId);
          if (row === undefined) return { kind: "no_such_member" };

          // The last-Admin rule before the actor's check, so two Admins demoting each other at once get 409: the
          // loser's change would leave no Admin, whoever asked for it.
          if (row.role === "admin" && role !== "admin") {
            const admins = await tx
              .selectFrom("team_members")
              .select((eb) => eb.fn.countAll<string>().as("count"))
              .where("role", "=", "admin")
              .executeTakeFirstOrThrow();
            if (Number(admins.count) <= 1) return { kind: "last_admin" };
          }

          // requireRole read the actor's Role before the lock; a change that committed since may have taken it.
          if ((await memberRow(tx, actorId))?.role !== "admin") return { kind: "not_admin" };

          const clerkRole = clerkRoleOf(role);
          if (row.role === role) {
            // Nothing to write, but Clerk is told again: a retry heals Clerk and Warden disagreeing (A8's leftover).
            await syncClerk({ organizationId: team, userId, role: clerkRole });
            return { kind: "unchanged", member: toRow(row) };
          }

          await tx
            .updateTable("team_members")
            .set({ role })
            .where("user_id", "=", userId)
            .execute();
          await tx
            .insertInto("role_history")
            .values({
              team_id: team,
              user_id: userId,
              role_before: row.role,
              role_after: role,
              change: "changed",
              actor_id: actorId,
            })
            .execute();

          // Clerk last, before the commit: when it refuses, the writes above roll back with it. Between Member and
          // Lead Clerk's role doesn't move, so it isn't called. If Clerk takes the change and the commit then fails,
          // the two disagree until the change is sent again (threat A8's leftover, accepted for now).
          if ((row.role === "admin") !== (role === "admin")) {
            await syncClerk({ organizationId: team, userId, role: clerkRole });
          }
          return { kind: "changed", member: toRow({ ...row, role }) };
        });
      } catch (error) {
        if (error instanceof ClerkRefused) return { kind: "clerk_refused", error: error.cause };
        throw error;
      }
    },

    invite: async ({ team, emailAddress, role, actorId, redirectUrl }) => {
      // A person who left the Organization but still has a row would join as a Member when they come back, not with
      // this invitation's Role: they're dropped below, as listing the People page would drop them. Clerk's list is read
      // first, before the lock; when it can't be read, nothing is sent.
      const check = await checkPeople(team, actorId, refused);
      if (check.kind !== "read") return check;
      try {
        // Under the Team's lock: two invitations at once count one after the other, so the limit can't be passed by
        // sending them together.
        return await withTeam(team, async (tx): Promise<Invited> => {
          await lockTeam(tx, team);
          // requireRole read the actor's Role before the lock; a change that committed since may have taken it.
          if ((await roleOf(tx, actorId)) !== "admin") return { kind: "not_admin" };
          // Rolled back with the rest when Clerk then refuses the count or the send.
          await dropLeavers(tx, team, check);

          // Counting stops at the limit, so a Team with a long invitation history isn't read in full under the lock.
          const now = Date.now();
          const sent = await askClerkOrRollBack(
            clerkOrganizations.invitationsSince(
              team,
              new Date(now - HOUR_MS),
              INVITATIONS_PER_HOUR,
            ),
          );
          if (sent.length >= INVITATIONS_PER_HOUR) {
            // The hour frees a place when the oldest invitation that keeps the Team at the limit leaves it. Warden
            // sends at most the limit, so those found are the hour's; more, sent outside Warden, can make this early,
            // and the retry is then refused again with a later time.
            const times = sent.map((d) => d.getTime()).sort((a, b) => a - b);
            const freesAt = times[times.length - INVITATIONS_PER_HOUR]! + HOUR_MS;
            return {
              kind: "rate_limited",
              retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)),
            };
          }

          const answer = await askClerkOrRollBack(
            clerkOrganizations.invite({
              organizationId: team,
              emailAddress,
              role: "org:member",
              inviterUserId: actorId,
              publicMetadata: { wardenRole: role, invitedBy: actorId },
              ...(redirectUrl === undefined ? {} : { redirectUrl }),
            }),
          );
          if (answer.kind !== "invited") return answer;
          return { kind: "invited", invitation: { id: answer.id, emailAddress, role } };
        });
      } catch (error) {
        if (error instanceof ClerkRefused) return { kind: "clerk_refused", error: error.cause };
        throw error;
      }
    },

    pendingInvitations: async (team, askedBy) => {
      // As `invite` checks: an Admin who has left the Organization, on a session token not expired yet, lists nothing.
      const check = await checkPeople(team, askedBy, refused);
      if (check.kind !== "read") return check;
      let pending: ClerkPendingInvitation[];
      try {
        pending = await askClerk(clerkOrganizations.pendingInvitations(team));
      } catch (error) {
        return { kind: "clerk_refused", error };
      }
      const inOrganization = async (userId: string) => check.inClerk.has(userId);
      const invitations = await withTeam(team, async (tx) => {
        const rows: PendingInvitationRow[] = [];
        for (const invitation of pending) {
          const gives = await invitationGives(tx, invitation.publicMetadata, inOrganization);
          rows.push({
            id: invitation.id,
            emailAddress: invitation.emailAddress,
            role: gives.kind === "given" ? gives.role : "member",
            invitedAt: invitation.invitedAt,
          });
        }
        return rows;
      });
      return { kind: "listed", invitations };
    },

    revokeInvitation: async ({ team, invitationId, actorId }) => {
      // As `invite` checks: an Admin who has left the Organization, on a session token not expired yet, revokes nothing.
      const check = await checkPeople(team, actorId, refused);
      if (check.kind !== "read") return check;
      try {
        return await withTeam(team, async (tx): Promise<Revoked> => {
          await lockTeam(tx, team);
          // requireRole read the actor's Role before the lock; a change that committed since may have taken it.
          if ((await roleOf(tx, actorId)) !== "admin") return { kind: "not_admin" };
          const answer = await askClerkOrRollBack(
            clerkOrganizations.revokeInvitation(team, invitationId, actorId),
          );
          return { kind: answer === "revoked" ? "revoked" : "no_such_invitation" };
        });
      } catch (error) {
        if (error instanceof ClerkRefused) return { kind: "clerk_refused", error: error.cause };
        throw error;
      }
    },

    claimPseudonym: async ({ team, userId, pseudonym }) => {
      try {
        return await withTeam(team, async (tx): Promise<PseudonymClaimed> => {
          // Either key taken means nothing is written: a claim racing another waits for it, then sees its row.
          const inserted = await tx
            .insertInto("pseudonym_links")
            .values({ team_id: team, user_id: userId, pseudonym, linked_by: userId })
            .onConflict((conflict) => conflict.doNothing())
            .returning(LINK_COLUMNS)
            .executeTakeFirst();
          if (inserted !== undefined) return { kind: "linked", link: toLink(inserted) };
          const own = await linkRow(tx, userId);
          if (own === undefined) return { kind: "pseudonym_taken" };
          return own.pseudonym === pseudonym
            ? { kind: "already_yours", link: toLink(own) }
            : { kind: "already_linked" };
        });
      } catch (error) {
        if (isPgError(error, "23503") && error.constraint === LINK_MEMBER_KEY) {
          return { kind: "not_in_team" };
        }
        throw error;
      }
    },

    pseudonymLink: async (team, userId) => {
      const row = await withTeam(team, (tx) => linkRow(tx, userId));
      return row === undefined ? undefined : toLink(row);
    },

    pseudonymLinks: async (team, askedBy) => {
      // As `pendingInvitations` checks: an Admin who has left the Organization, on a session token not expired yet,
      // lists nothing.
      const check = await checkPeople(team, askedBy, refused);
      if (check.kind !== "read") return check;
      // People who have left the Clerk Organization are dropped first, as `list` drops them, and their links go with
      // their rows: so this lists only people the members list shows, the only Admin kept as left among them.
      const rows = await withTeam(team, async (tx) => {
        await lockTeam(tx, team);
        await dropLeavers(tx, team, check);
        return tx
          .selectFrom("pseudonym_links")
          .select(["user_id", "linked_at"])
          .orderBy("linked_at")
          .orderBy("user_id")
          .execute();
      });
      return {
        kind: "listed",
        links: rows.map((row) => ({ userId: row.user_id, linkedAt: row.linked_at })),
      };
    },

    clearPseudonymLink: async ({ team, userId, actorId }) => {
      // As `revokeInvitation` checks: an Admin who has left the Organization, on a session token not expired yet,
      // clears nothing.
      const check = await checkPeople(team, actorId, refused);
      if (check.kind !== "read") return check;
      return withTeam(team, async (tx): Promise<LinkCleared> => {
        await lockTeam(tx, team);
        // requireRole read the actor's Role before the lock; a change that committed since may have taken it.
        if ((await roleOf(tx, actorId)) !== "admin") return { kind: "not_admin" };
        const deleted = await tx
          .deleteFrom("pseudonym_links")
          .where("user_id", "=", userId)
          .returning("user_id")
          .executeTakeFirst();
        if (deleted === undefined) return { kind: "no_link" };
        await tx
          .insertInto("pseudonym_link_clears")
          .values({ team_id: team, user_id: userId, cleared_by: actorId })
          .execute();
        return { kind: "cleared" };
      });
    },

    firstDay: (team, userId) =>
      withTeam(team, async (tx): Promise<FirstDay> => {
        // Their `team_members` row, with their first day beside it when they have one.
        const row = await tx
          .selectFrom("team_members")
          .leftJoin("first_days", (on) =>
            on
              .onRef("first_days.team_id", "=", "team_members.team_id")
              .onRef("first_days.user_id", "=", "team_members.user_id"),
          )
          .select(["first_days.lands_on_me", "first_days.dismissed_at", "first_days.guide_place"])
          .where("team_members.user_id", "=", userId)
          .executeTakeFirst();
        if (row === undefined) return { kind: "not_in_team" };
        // Only a row still landing on Me is written, so a second read writes nothing.
        if (row.lands_on_me === true) {
          await tx
            .updateTable("first_days")
            .set({ lands_on_me: false })
            .where("user_id", "=", userId)
            .execute();
        }
        return {
          kind: "in_team",
          dismissed: row.dismissed_at != null,
          guidePlace: guidePlaceOf(row.guide_place),
        };
      }),

    setFirstDayDismissed: async ({ team, userId, dismissed }) => {
      // The database's clock, as `joined_at` and `linked_at` are. Hiding it again keeps the first time.
      const dismissedAt = dismissed ? sql<Date>`now()` : null;
      const keptOrNow = dismissed ? sql<Date>`coalesce(first_days.dismissed_at, now())` : null;
      try {
        const row = await withTeam(team, (tx) =>
          tx
            .insertInto("first_days")
            .values({
              team_id: team,
              user_id: userId,
              lands_on_me: false,
              dismissed_at: dismissedAt,
            })
            .onConflict((conflict) =>
              conflict.columns(["team_id", "user_id"]).doUpdateSet({ dismissed_at: keptOrNow }),
            )
            .returning("guide_place")
            .executeTakeFirstOrThrow(),
        );
        return { kind: "set", dismissed, guidePlace: guidePlaceOf(row.guide_place) };
      } catch (error) {
        if (isPgError(error, "23503") && error.constraint === FIRST_DAY_MEMBER_KEY) {
          return { kind: "not_in_team" };
        }
        throw error;
      }
    },

    setGuidePlace: async ({ team, userId, place }) => {
      const stored = JSON.stringify(place);
      try {
        await withTeam(team, (tx) =>
          tx
            .insertInto("first_days")
            .values({ team_id: team, user_id: userId, lands_on_me: false, guide_place: stored })
            .onConflict((conflict) =>
              conflict.columns(["team_id", "user_id"]).doUpdateSet({ guide_place: stored }),
            )
            .execute(),
        );
      } catch (error) {
        if (isPgError(error, "23503") && error.constraint === FIRST_DAY_MEMBER_KEY) {
          return { kind: "not_in_team" };
        }
        throw error;
      }
      return { kind: "set", place };
    },
  };

  /**
   * Sets the Clerk role from inside a change's transaction, throwing ClerkRefused to roll it back. Clerk having no such
   * membership is no reason to keep someone a Warden Admin, so a change to `org:member` goes on, with a warning; a
   * change to `org:admin` can't.
   */
  async function syncClerk(change: MembershipRoleChange) {
    const answer = await askClerkOrRollBack(clerkOrganizations.setMembershipRole(change));
    if (answer === "set") return;
    if (change.role === "org:admin") {
      throw new ClerkRefused(new Error("Clerk has no membership to make org:admin"));
    }
    logger.warn("Clerk has no membership for this person; Warden's Role change is kept", change);
  }
}

/** A Role's Clerk role: an Admin is Clerk's org:admin, and nobody else is (ADR 0008). */
function clerkRoleOf(role: Role): ClerkRole {
  return role === "admin" ? "org:admin" : "org:member";
}

/** The latest Role history change for this person in the Team (the history outlives a removed row), if any. */
async function lastChange(
  tx: Transaction<Database>,
  userId: string,
): Promise<RoleChange | undefined> {
  const row = await tx
    .selectFrom("role_history")
    .select("change")
    .where("user_id", "=", userId)
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.change;
}

/** Holds the Team's members lock until the transaction ends. */
async function lockTeam(tx: Transaction<Database>, team: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${teamLockKey(team)}::text, 0))`.execute(
    tx,
  );
}

function memberRow(tx: Transaction<Database>, userId: string) {
  return tx
    .selectFrom("team_members")
    .select(MEMBER_COLUMNS)
    .where("user_id", "=", userId)
    .executeTakeFirst();
}

/** Every row in the Team, oldest member first. */
function memberRows(tx: Transaction<Database>): Promise<MemberColumns[]> {
  return tx
    .selectFrom("team_members")
    .select(MEMBER_COLUMNS)
    .orderBy("joined_at")
    .orderBy("user_id")
    .execute();
}

/** One row's membership, as a later read of the same row matches it: a person dropped and rejoined is another. */
function stamp(row: MemberColumns): string {
  return `${row.user_id} ${row.joined_at.toISOString()}`;
}

function toRow(row: MemberColumns): TeamMemberRow {
  return { userId: row.user_id, role: row.role, joinedAt: row.joined_at };
}

const LINK_COLUMNS = ["pseudonym", "linked_at"] as const;

/** The foreign key from a link to its person's `team_members` row (0024_pseudonym_links). */
const LINK_MEMBER_KEY = "pseudonym_links_member";

type LinkColumns = { pseudonym: string; linked_at: Date };

function linkRow(tx: Transaction<Database>, userId: string): Promise<LinkColumns | undefined> {
  return tx
    .selectFrom("pseudonym_links")
    .select(LINK_COLUMNS)
    .where("user_id", "=", userId)
    .executeTakeFirst();
}

function toLink(row: LinkColumns): PseudonymLinkRow {
  return { pseudonym: row.pseudonym, linkedAt: row.linked_at };
}

async function roleOf(tx: Transaction<Database>, userId: string): Promise<Role | undefined> {
  return (await memberRow(tx, userId))?.role;
}

/** The foreign key from a first day to its person's `team_members` row (0025_first_days). */
const FIRST_DAY_MEMBER_KEY = "first_days_member";

/**
 * The person's Role, whether they still land on Me (no first-day row: they don't), and whether their first day still
 * shows (no row: it does), when they're in the Team.
 */
async function visitOf(
  tx: Transaction<Database>,
  userId: string,
): Promise<{ role: Role; firstVisit: boolean; firstDayShown: boolean } | undefined> {
  const row = await tx
    .selectFrom("team_members")
    .leftJoin("first_days", (on) =>
      on
        .onRef("first_days.team_id", "=", "team_members.team_id")
        .onRef("first_days.user_id", "=", "team_members.user_id"),
    )
    .select(["team_members.role", "first_days.lands_on_me", "first_days.dismissed_at"])
    .where("team_members.user_id", "=", userId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { role, lands_on_me, dismissed_at } = row;
  return { role, firstVisit: lands_on_me === true, firstDayShown: dismissed_at == null };
}

async function join(
  tx: Transaction<Database>,
  visitor: Visitor,
  role: Role,
  change: "joined",
  actorId: string,
) {
  await tx
    .insertInto("team_members")
    .values({ team_id: visitor.team, user_id: visitor.userId, role })
    .execute();
  await tx
    .insertInto("role_history")
    .values({
      team_id: visitor.team,
      user_id: visitor.userId,
      role_before: null,
      role_after: role,
      change,
      actor_id: actorId,
    })
    .execute();
  // Their first day: they land on Me until it's read. A rejoin starts a new one, as the leave step's delete took the
  // last with their row.
  await tx
    .insertInto("first_days")
    .values({ team_id: visitor.team, user_id: visitor.userId, lands_on_me: true })
    .execute();
}
