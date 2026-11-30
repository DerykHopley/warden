// The members module: each person's Role in their Team (ADR 0008). Clerk says who someone is and which Team they're
// in; Warden's own `team_members` table says their Role. Opening Warden is what puts them there: the Team's Clerk
// org:admin creates the Team as its Admin, and anyone else joins an existing Team as a Member. Every call reaches the
// database through withTeam, one transaction each (ADR 0006), and every change appends a Role history row. An Admin
// gives Roles; a Warden Admin is Clerk's org:admin and nobody else is, kept in step through the Clerk seam, and a Team
// always keeps one Admin (threat A8).
import { sql, type Transaction } from "kysely";
import { Role, type InvitationBody } from "@warden/contracts";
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
  role: ClerkRole;
  inviterUserId: string;
  publicMetadata: InvitationMetadata;
  /** Where the invitation's link lands; without one, Clerk's own page. */
  redirectUrl?: string;
};

/** Clerk sent the invitation, or refused it as the address is already invited or already in the Organization. */
export type ClerkInvited = { kind: "invited"; id: string } | { kind: "already" };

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
   * lands there), or null when Clerk has no such membership. Read as it is: the members module checks it.
   */
  invitedRole(organizationId: string, userId: string): Promise<Record<string, unknown> | null>;
  /** Every person's user id in the Organization, from every page of Clerk's membership list. */
  memberIds(organizationId: string): Promise<string[]>;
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
  /** Clerk refused, or didn't answer in time, so the transaction rolled back: nothing changed. */
  | { kind: "clerk_refused"; error: unknown };

/** A person opening Warden in a Team, as their verified session token says. */
export type Visitor = {
  team: string;
  userId: string;
  /** Their Clerk role in the Team, `org:admin` or `org:member`; it decides only who may create the Team. */
  clerkRole: string | null;
};

export type Opened =
  | { kind: "in_team"; role: Role }
  /** The Team has no row yet, and this person isn't the one who may create it. Nothing was written. */
  | { kind: "team_not_created" }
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
  /** Clerk says the address is already invited, or already in the Organization. */
  | { kind: "already" }
  /** The actor isn't an Admin any more (a change committed while theirs waited for the lock). */
  | { kind: "not_admin" }
  /** Clerk refused for another reason, or didn't answer in time. */
  | { kind: "clerk_refused"; error: unknown };

export type Members = {
  /** The visitor's Role in their Team, after the first-use steps: create the Team, or join it. */
  open(visitor: Visitor): Promise<Opened>;
  /**
   * Everyone in `team`, oldest member first, after dropping each person who has left the Clerk Organization (a left
   * history row by their own hand). The Team's only Admin is kept, marked `left`, when every Admin has left. When Clerk
   * can't be read, or its list doesn't hold `askedBy` (so it isn't whole), nobody is dropped and it's logged.
   */
  list(team: string, askedBy: string): Promise<TeamMemberRow[]>;
  /** Gives a person a Role. The actor must be an Admin; it's checked again under the Team's lock. */
  changeRole(request: RoleChangeRequest): Promise<RoleChanged>;
  /**
   * Sends an invitation through Clerk, carrying the Role, unless the Team is at its hourly limit. The actor must be an
   * Admin, checked under the Team's lock, which the count and the send hold too. People who have left the Clerk
   * Organization are dropped first, as `list` drops them, so someone invited back joins with the Role it carries; when
   * that check can't trust Clerk, nothing is sent (`clerk_refused`).
   */
  invite(request: InviteRequest): Promise<Invited>;
};

/** Clerk makes whoever creates an Organization its `org:admin`. */
const CLERK_ADMIN = "org:admin";

/** How long a call waits for Clerk while it holds the Team's lock and a connection. */
const CLERK_TIMEOUT_MS = 5000;

/** How many invitations a Team sends in any hour, whatever became of them: ADR 0008's Team size. Each sends an email. */
export const INVITATIONS_PER_HOUR = 20;

const HOUR_MS = 60 * 60 * 1000;

/** The key of a Team's members lock (`pg_advisory_xact_lock`), which first visits and Role changes take. */
export function teamLockKey(team: string): string {
  return `team_members:${team}`;
}

/** Thrown inside the transaction so it rolls back, and turned into `clerk_refused` outside it. */
class ClerkRefused extends Error {
  constructor(cause: unknown) {
    super("Clerk refused", { cause });
  }
}

const MEMBER_COLUMNS = ["user_id", "role", "joined_at"] as const;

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
   * Lead or Admin Role only while its inviter is still an Admin of the Team. Otherwise they join as a Member by their
   * own hand, as anyone did before invitations; a Role that isn't applied is logged.
   */
  async function invitedJoin(
    tx: Transaction<Database>,
    visitor: Visitor,
  ): Promise<{ role: Role; actorId: string }> {
    const asMember = { role: "member" as const, actorId: visitor.userId };
    const last = await lastChange(tx, visitor.userId);
    if (last !== undefined && last !== "left") return asMember;

    const metadata = await askClerkOrRollBack(
      clerkOrganizations.invitedRole(visitor.team, visitor.userId),
    );
    const wardenRole = metadata?.wardenRole;
    if (wardenRole === undefined) return asMember;
    const role = Role.safeParse(wardenRole);
    if (!role.success) {
      logger.warn("an invitation's wardenRole isn't a Role; joining as a Member", {
        team: visitor.team,
        userId: visitor.userId,
        wardenRole,
      });
      return asMember;
    }

    const invitedBy = metadata?.invitedBy;
    if (typeof invitedBy === "string" && (await roleOf(tx, invitedBy)) === "admin") {
      return { role: role.data, actorId: invitedBy };
    }
    if (role.data !== "member") {
      logger.warn("an invitation's inviter isn't an Admin of the Team now; joining as a Member", {
        team: visitor.team,
        userId: visitor.userId,
        wardenRole,
        invitedBy,
      });
    }
    return asMember;
  }

  /**
   * Drops each person in the Team's rows that Clerk's membership list doesn't hold, with a left row by their own hand,
   * and answers the user id of the one kept instead (or undefined). Run under the Team's lock, which first visits take
   * too: someone joining while Clerk's list is read waits, so a list read before their membership can't drop them.
   * When no Admin is left in Clerk, the departed Admin who joined first is kept, so the Team keeps one (threat A8).
   * Throws ClerkRefused when Clerk can't be read, or its list doesn't hold `askedBy`, who is in it as they're asking:
   * such a list isn't whole, and nobody is dropped on it.
   */
  async function dropLeavers(
    tx: Transaction<Database>,
    team: string,
    askedBy: string,
  ): Promise<string | undefined> {
    const inClerk = new Set(await askClerkOrRollBack(clerkOrganizations.memberIds(team)));
    if (!inClerk.has(askedBy)) {
      throw new ClerkRefused(
        new Error("Clerk's membership list doesn't hold the person asking, so it isn't whole"),
      );
    }

    const rows = await tx
      .selectFrom("team_members")
      .select(["user_id", "role"])
      .orderBy("joined_at")
      .orderBy("user_id")
      .execute();
    const leaving = rows.filter((row) => !inClerk.has(row.user_id));
    const adminStays = rows.some((row) => row.role === "admin" && inClerk.has(row.user_id));
    const kept = adminStays ? undefined : leaving.find((row) => row.role === "admin")?.user_id;

    for (const row of leaving) {
      if (row.user_id === kept) continue;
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
    return kept;
  }

  return {
    open: async (visitor) => {
      let opened: Opened & { joined?: boolean };
      try {
        opened = await withTeam(
          visitor.team,
          async (tx): Promise<Opened & { joined?: boolean }> => {
            const known = await roleOf(tx, visitor.userId);
            if (known !== undefined) return { kind: "in_team", role: known };

            // First use, by this person or of this Team: one at a time per Team, so two first visits at once give one
            // Team and one history row. Read again under the lock, as the other visit may have just written it.
            await lockTeam(tx, visitor.team);
            const role = await roleOf(tx, visitor.userId);
            if (role !== undefined) return { kind: "in_team", role };

            const team = await tx.selectFrom("teams").select("id").executeTakeFirst();
            if (team === undefined) {
              if (visitor.clerkRole !== CLERK_ADMIN) return { kind: "team_not_created" };
              await tx.insertInto("teams").values({ id: visitor.team }).execute();
              await join(tx, visitor, "admin", "created_team", visitor.userId);
              return { kind: "in_team", role: "admin" };
            }
            // Their Clerk role doesn't raise this: a Warden Role above Member comes with an Admin's invitation (in its
            // metadata, which only Clerk's Backend API sets), or is given in Warden. Clerk not answering rolls this
            // back, so the invited Role isn't lost by joining them as a Member.
            const { role: joinedAs, actorId } = await invitedJoin(tx, visitor);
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
            return { kind: "in_team", role: joinedAs, joined: true };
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
      return { kind: "in_team", role: opened.role };
    },

    list: (team, askedBy) =>
      withTeam(team, async (tx) => {
        await lockTeam(tx, team);
        let kept: string | undefined;
        try {
          kept = await dropLeavers(tx, team, askedBy);
        } catch (error) {
          if (!(error instanceof ClerkRefused)) throw error;
          // dropLeavers throws before it writes, so the transaction carries on and the rows answer as stored.
          logger.error("couldn't check the Team's people against Clerk; nobody was dropped", {
            team,
            error: error.cause,
          });
        }
        const rows = await tx
          .selectFrom("team_members")
          .select(MEMBER_COLUMNS)
          .orderBy("joined_at")
          .orderBy("user_id")
          .execute();
        return rows.map((row) =>
          row.user_id === kept ? { ...toRow(row), left: true as const } : toRow(row),
        );
      }),

    changeRole: async ({ team, userId, role, actorId }) => {
      try {
        return await withTeam(team, async (tx): Promise<RoleChanged> => {
          // The same lock as a first visit, before anything is read: two Admins demoting each other at once, or a
          // change beside a first visit, run one at a time, so what's read below can't go stale.
          await lockTeam(tx, team);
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
      try {
        // Under the Team's lock, which writes nothing here: two invitations at once count one after the other, so the
        // limit can't be passed by sending them together.
        return await withTeam(team, async (tx): Promise<Invited> => {
          await lockTeam(tx, team);
          // requireRole read the actor's Role before the lock; a change that committed since may have taken it.
          if ((await roleOf(tx, actorId)) !== "admin") return { kind: "not_admin" };

          // A person who left the Organization but still has a row would join as a Member when they come back, not
          // with this invitation's Role: drop them now, as listing the People page would. Clerk not answering, or a
          // list without the inviter, rolls this back and sends nothing.
          await dropLeavers(tx, team, actorId);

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
              role: clerkRoleOf(role),
              inviterUserId: actorId,
              publicMetadata: { wardenRole: role, invitedBy: actorId },
              ...(redirectUrl === undefined ? {} : { redirectUrl }),
            }),
          );
          if (answer.kind === "already") return { kind: "already" };
          return { kind: "invited", invitation: { id: answer.id, emailAddress, role } };
        });
      } catch (error) {
        if (error instanceof ClerkRefused) return { kind: "clerk_refused", error: error.cause };
        throw error;
      }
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

function toRow(row: { user_id: string; role: Role; joined_at: Date }): TeamMemberRow {
  return { userId: row.user_id, role: row.role, joinedAt: row.joined_at };
}

async function roleOf(tx: Transaction<Database>, userId: string): Promise<Role | undefined> {
  return (await memberRow(tx, userId))?.role;
}

async function join(
  tx: Transaction<Database>,
  visitor: Visitor,
  role: Role,
  change: "created_team" | "joined",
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
}
