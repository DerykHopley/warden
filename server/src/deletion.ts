// Deleting a Team and deleting an account (#1725; the owner's decisions on #6, Q1–Q13). Both delete at once, with no
// grace period.
//
// A Team: `DELETE /api/team`, any Admin, after typing the Team's name exactly as Clerk holds it. Warden's data goes
// first, in one transaction through the `delete_team` database function (0044), the only path past the append-only
// triggers; then Clerk's Organization. When Clerk won't delete it, the Admin still reads that the Team is deleted, that
// sign-in clean-up didn't finish, and an Operator reads the logged error to finish it in Clerk.
//
// An account: `DELETE /api/me`, anyone signed in, after typing DELETE_ACCOUNT_PHRASE. It's refused while they're the
// only Admin of a Team, naming it. Otherwise Clerk's user goes first (Clerk takes them out of every Organization), so
// a refusal from Clerk deletes nothing; then, in each Team, their Warden rows the way the leave step drops a leaver's
// (`Members.dropPerson`); then their Total spending row and their name on their Feedback. Their Team history stays,
// keyed by their Clerk user id. A step that fails after Clerk's delete is logged for an Operator, and the person still
// reads that their account is deleted, as it is in Clerk; the leave step drops what's left of a Team's rows later.
import {
  DELETE_ACCOUNT_PHRASE,
  DeleteAccountBody,
  DeleteTeamBody,
  TEAM_DELETED,
  TEAM_DELETED_CLEAN_UP_UNFINISHED,
  type DeletedTeamBody,
  type OnlyAdminBody,
} from "@warden/contracts";
import type { Context } from "hono";
import { Kysely, PostgresDialect, sql, type PostgresPool } from "kysely";
import type { AppEnv } from "./app.ts";
import type { Session } from "./auth.ts";
import { unlinkSender } from "./feedback.ts";
import type { Logger } from "./log.ts";
import { CLERK_TIMEOUT_MS, lockTeam, type Members } from "./members.ts";
import type { Database } from "./schema.ts";
import { forgetTotal } from "./spending.ts";
import type { WithTeam } from "./with-team.ts";

/** Clerk's backend calls the two deletions make, through `@clerk/backend` (clerk-organizations.ts adapts them). */
export type ClerkDeletion = {
  /** The Organization's name, as the Admin types it to delete the Team. */
  organizationName(organizationId: string): Promise<string>;
  /** Deletes the Organization, once Warden's Team is gone. */
  deleteOrganization(organizationId: string): Promise<void>;
  /** Every Organization the person is in, by id and name. */
  organizationsOf(userId: string): Promise<{ id: string; name: string }[]>;
  /** Deletes the person's Clerk user, which takes them out of every Organization. */
  deleteUser(userId: string): Promise<void>;
};

/** The two deletion routes; app.ts checks who's asking first. */
export type Deletion = {
  /** `DELETE /api/team`, for an Admin of `team` (app.ts's `requireRole("admin")`). */
  deleteTeam(c: Context<AppEnv>, asked: { team: string; userId: string }): Promise<Response>;
  /** `DELETE /api/me`, for the signed-in person, in a Team or not: 204 once Clerk deleted their user. */
  deleteAccount(c: Context<AppEnv>, session: Pick<Session, "userId">): Promise<Response>;
};

const WRONG_NAME = {
  error: "That isn't the Team's name; type it exactly as it's written to delete the Team",
} as const;
const CLERK_UNREACHABLE = { error: "Clerk didn't answer; nothing was deleted, try again" } as const;
const WRONG_PHRASE = { error: `Type “${DELETE_ACCOUNT_PHRASE}” to delete your account` } as const;
const CLERK_KEPT_ACCOUNT = {
  error: "Clerk didn't answer; your account wasn't deleted, try again",
} as const;

/** The 409's words for the only Admin of `teams` (by name). */
function onlyAdminOf(teams: string[]): OnlyAdminBody {
  const named =
    teams.length === 1
      ? teams[0]!
      : `${teams.slice(0, -1).join(", ")} and ${teams[teams.length - 1]!}`;
  return {
    error: `You're the only Admin of ${named}. Make someone else Admin there, or delete the Team, before you delete your account.`,
    code: "only_admin",
    teams,
  };
}

/** Thrown when Clerk takes longer than the timeout; the call it raced may still answer. */
class TimedOut extends Error {
  constructor(ms: number) {
    super(`Clerk didn't answer within ${ms} ms`);
  }
}

export function createDeletion({
  withTeam,
  pool,
  members,
  clerk,
  logger,
  clerkTimeoutMs = CLERK_TIMEOUT_MS,
}: {
  withTeam: WithTeam;
  /** The app's pool (warden_app), for the person's rows under no row-level security; the caller ends it. */
  pool: PostgresPool;
  /** Drops a deleted account's Warden rows in each Team, as the leave step drops a leaver's. */
  members: Pick<Members, "dropPerson">;
  clerk: ClerkDeletion;
  logger: Logger;
  /** How long a Clerk call may take before it counts as not answering. */
  clerkTimeoutMs?: number;
}): Deletion {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });

  /** The names of the Teams among `teams` whose only Admin, in Warden's rows, is `userId`. */
  async function soleAdminTeams(teams: { id: string; name: string }[], userId: string) {
    const sole: string[] = [];
    for (const team of teams) {
      const admins = await withTeam(team.id, (tx) =>
        tx.selectFrom("team_members").select("user_id").where("role", "=", "admin").execute(),
      );
      if (admins.length === 1 && admins[0]!.user_id === userId) sole.push(team.name);
    }
    return sole;
  }

  /** Runs one step after Clerk's delete; a failure is logged for an Operator, and the rest still run. */
  async function afterClerk(
    what: string,
    fields: Record<string, unknown>,
    step: () => Promise<unknown>,
  ) {
    try {
      return await step();
    } catch (error) {
      logger.error(`the account was deleted in Clerk, but ${what} failed; finish it by hand`, {
        ...fields,
        error,
      });
      return undefined;
    }
  }
  /** `call`'s answer, or a TimedOut throw after `clerkTimeoutMs`. */
  async function inTime<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimedOut(clerkTimeoutMs)), clerkTimeoutMs);
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async deleteTeam(c, { team, userId }) {
      // A body that isn't JSON parses as undefined, which the schema refuses.
      const parsed = DeleteTeamBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message }, 400);

      let name: string;
      try {
        name = await inTime(clerk.organizationName(team));
      } catch (error) {
        logger.error("Clerk didn't say the Team's name; nothing was deleted", {
          team,
          userId,
          error,
        });
        return c.json(CLERK_UNREACHABLE, 503);
      }
      // Exactly as Clerk holds it: no trimming, no case folding, so a slip deletes nothing.
      if (parsed.data.name !== name) return c.json(WRONG_NAME, 400);

      // Under the Team's members lock, so a first visit or a Role change waits rather than writes beside the delete.
      await withTeam(team, async (tx) => {
        await lockTeam(tx, team);
        await sql`select delete_team(${team})`.execute(tx);
      });
      logger.info("Team deleted", { team, userId });

      try {
        await inTime(clerk.deleteOrganization(team));
      } catch (error) {
        logger.error(
          "the Team was deleted, but Clerk didn't delete its Organization; delete it in Clerk",
          { team, organizationId: team, userId, error },
        );
        return c.json(
          {
            cleanUpFinished: false,
            message: TEAM_DELETED_CLEAN_UP_UNFINISHED,
          } satisfies DeletedTeamBody,
          200,
        );
      }
      return c.json({ cleanUpFinished: true, message: TEAM_DELETED } satisfies DeletedTeamBody);
    },

    async deleteAccount(c, { userId }) {
      const parsed = DeleteAccountBody.safeParse(await c.req.json().catch(() => undefined));
      // Exactly as written: no trimming or case folding, as a Team's name.
      if (!parsed.success || parsed.data.confirm !== DELETE_ACCOUNT_PHRASE) {
        return c.json(WRONG_PHRASE, 400);
      }

      let teams: { id: string; name: string }[];
      try {
        teams = await inTime(clerk.organizationsOf(userId));
      } catch (error) {
        logger.error("Clerk didn't list the person's Teams; their account wasn't deleted", {
          userId,
          error,
        });
        return c.json(CLERK_KEPT_ACCOUNT, 503);
      }
      const sole = await soleAdminTeams(teams, userId);
      if (sole.length > 0) {
        logger.info("account deletion refused: the only Admin of a Team", {
          userId,
          teams: sole.length,
        });
        return c.json(onlyAdminOf(sole), 409);
      }

      try {
        await inTime(clerk.deleteUser(userId));
      } catch (error) {
        logger.error("Clerk didn't delete the user; their account wasn't deleted", {
          userId,
          error,
        });
        return c.json(CLERK_KEPT_ACCOUNT, 503);
      }

      for (const { id: team } of teams) {
        const dropped = await afterClerk("dropping them from a Team", { userId, team }, () =>
          members.dropPerson(team, userId),
        );
        if (dropped === "kept_only_admin") {
          // Another Admin left between the check and the drop: the Team keeps them as its Admin, marked left.
          logger.warn("a deleted account was kept as a Team's only Admin, marked left", {
            userId,
            team,
          });
        }
      }
      await afterClerk("deleting their Total spending", { userId }, () => forgetTotal(db, userId));
      await afterClerk("unlinking their Feedback", { userId }, () => unlinkSender(db, userId));
      logger.info("account deleted", { userId, teams: teams.length });
      return c.body(null, 204);
    },
  };
}
