// Team creation (spec #845): `POST /api/teams` creates a Clerk Organization and the Team with it, its creator as
// Admin. The Team creation limit decides who may: the Team creators list, then `open`, then the Discord check. Clerk's
// Organization and Warden's Team are made together: when the write fails, the Organization is deleted again.
import {
  CreateTeamBody,
  type CreatedTeamBody,
  type TeamCreationRefusalBody,
  type TeamCreationRefusalReason,
} from "@warden/contracts";
import type { Context } from "hono";
import type { AppEnv } from "./app.ts";
import { createAttemptLimit } from "./attempt-limit.ts";
import type { TeamCreationLimit } from "./config.ts";
import type { Logger } from "./log.ts";
import { CLERK_TIMEOUT_MS, writeCreatedTeam } from "./members.ts";
import { refusedBody } from "./refused-body.ts";
import type { WithTeam } from "./with-team.ts";

/** Teams one person may try to create in an hour, refusals included. */
export const TEAM_CREATIONS_PER_HOUR = 5;

const HOUR_MS = 60 * 60 * 1000;

/** The Discord check's answer for one person and the Discord server (#855 builds the check). */
export type DiscordCheck =
  /** They're in the server: they may create a Team. */
  | { kind: "in_discord_server" }
  /** They're signed in with Discord, and not in the server. */
  | { kind: "not_in_discord_server" }
  /** Clerk holds no Discord sign-in for them. */
  | { kind: "not_signed_in_with_discord" }
  /** Their Discord sign-in can't list their servers (a scope missing, or Discord refused the token). */
  | { kind: "discord_sign_in_again" }
  /** Clerk or Discord didn't answer. */
  | { kind: "discord_unreachable" };

/** Whether a person is in the Discord server, as #855's check answers. */
export type DiscordChecker = { check(userId: string, serverId: string): Promise<DiscordCheck> };

/** Clerk's Organization calls Team creation makes: `createdBy` becomes the Organization's `org:admin`. */
export type ClerkTeamOrganizations = {
  create(name: string, createdBy: string): Promise<{ id: string }>;
  delete(id: string): Promise<void>;
};

/** Thrown by the Clerk adapter when Clerk refuses the name (a 4xx other than 429): nothing was created. */
export class ClerkRefusedName extends Error {
  constructor(cause: unknown) {
    super("Clerk refused that name", { cause });
    this.name = "ClerkRefusedName";
  }
}

/** `POST /api/teams`, for the signed-in person `userId`; app.ts signs them in first. */
export type TeamCreation = {
  answer(c: Context<AppEnv>, userId: string): Promise<Response>;
};

/** Thrown when Clerk takes longer than the timeout; the call it raced may still answer. */
class ClerkTimedOut extends Error {
  constructor(ms: number) {
    super(`Clerk didn't answer within ${ms} ms`);
  }
}

const REFUSALS: Record<TeamCreationRefusalReason, string> = {
  not_on_team_creators_list:
    "Creating a Team isn't open to you yet; you can still join a Team by Invitation",
  not_in_discord_server:
    "Creating a Team is open to the Discord server's members; you can still join a Team by Invitation",
  not_signed_in_with_discord:
    "Sign in with Discord to create a Team; you can still join a Team by Invitation",
};

const DISCORD_SIGN_IN_AGAIN = {
  error: "Sign in with Discord again, so Warden can see your servers",
  code: "discord_sign_in_again",
} as const satisfies TeamCreationRefusalBody;
const DISCORD_UNREACHABLE = {
  error: "Discord didn't answer; try again",
  code: "discord_unreachable",
} as const satisfies TeamCreationRefusalBody;
const CLERK_UNREACHABLE = {
  error: "Clerk didn't answer; nothing was created, try again",
  code: "clerk_unreachable",
} as const satisfies TeamCreationRefusalBody;

/** Who passes the Team creation limit: an HTTP refusal, or undefined for someone who may create a Team. */
type LimitAnswer =
  | undefined
  | { status: 403 | 503; body: TeamCreationRefusalBody; reason?: TeamCreationRefusalReason };

const refused = (reason: TeamCreationRefusalReason): LimitAnswer => ({
  status: 403,
  body: { error: REFUSALS[reason], code: "team_creation_refused", reason },
  reason,
});

export function createTeamCreation({
  withTeam,
  logger,
  clerk,
  teamCreators,
  limit,
  discordServerId,
  discordCheck,
  clerkTimeoutMs = CLERK_TIMEOUT_MS,
  now,
}: {
  withTeam: WithTeam;
  logger: Logger;
  clerk: ClerkTeamOrganizations;
  /** Config's `WARDEN_TEAM_CREATORS`: Clerk user ids who may always create a Team. */
  teamCreators: string[];
  limit: TeamCreationLimit;
  discordServerId: string | undefined;
  /** The Discord check; with none, someone it would decide gets 503 `discord_unreachable` (it fails closed). */
  discordCheck?: DiscordChecker;
  clerkTimeoutMs?: number;
  /** The rate limit's clock. */
  now?: () => number;
}): TeamCreation {
  // Kept in this instance's memory, keyed by Clerk user id: each Cloud Run instance counts on its own (threat A5).
  const attempts = createAttemptLimit({ max: TEAM_CREATIONS_PER_HOUR, windowMs: HOUR_MS, now });

  async function passes(userId: string): Promise<LimitAnswer> {
    if (teamCreators.includes(userId)) return undefined;
    if (limit === "open") return undefined;
    if (discordServerId === undefined) return refused("not_on_team_creators_list");
    if (discordCheck === undefined) {
      logger.error("no Discord check is wired, so Team creation through Discord is refused", {
        userId,
      });
      return { status: 503, body: DISCORD_UNREACHABLE };
    }
    let checked: DiscordCheck;
    try {
      checked = await discordCheck.check(userId, discordServerId);
    } catch (error) {
      logger.error("the Discord check failed; the Team wasn't created", { userId, error });
      return { status: 503, body: DISCORD_UNREACHABLE };
    }
    switch (checked.kind) {
      case "in_discord_server":
        return undefined;
      case "not_in_discord_server":
      case "not_signed_in_with_discord":
        return refused(checked.kind);
      case "discord_sign_in_again":
        return { status: 403, body: DISCORD_SIGN_IN_AGAIN };
      case "discord_unreachable":
        return { status: 503, body: DISCORD_UNREACHABLE };
    }
  }

  /** Clerk's answer to `call`, or a ClerkTimedOut throw after `clerkTimeoutMs`. */
  async function askClerk<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ClerkTimedOut(clerkTimeoutMs)), clerkTimeoutMs);
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Deletes an Organization the Team wasn't written for, logging an error with its id when Clerk won't. */
  async function deleteOrganization(organization: string, userId: string) {
    try {
      await askClerk(clerk.delete(organization));
      return true;
    } catch (error) {
      logger.error("couldn't delete a Clerk Organization with no Team; delete it in Clerk", {
        userId,
        organization,
        error,
      });
      return false;
    }
  }

  /** A create Clerk answers after the timeout made an Organization nobody was told of: it's deleted as it arrives. */
  function deleteWhenCreated(created: Promise<{ id: string }>, userId: string) {
    created.then(
      async ({ id }) => {
        if (await deleteOrganization(id, userId)) {
          logger.warn("Clerk created an Organization after the timeout; it was deleted", {
            userId,
            organization: id,
          });
        }
      },
      // A late refusal created nothing.
      () => {},
    );
  }

  return {
    async answer(c, userId) {
      // A body that isn't JSON parses as undefined, which the schema refuses. Not counted: nothing was asked.
      const parsed = CreateTeamBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);

      const retryAfter = attempts.attempt(userId);
      if (retryAfter !== undefined) {
        c.header("Retry-After", String(retryAfter));
        return c.json(
          { error: `A person creates at most ${TEAM_CREATIONS_PER_HOUR} Teams an hour` },
          429,
        );
      }

      const refusal = await passes(userId);
      if (refusal !== undefined) {
        // Told to try again, so it isn't held against them.
        if (refusal.status === 503) attempts.takeBack(userId);
        if (refusal.reason !== undefined) {
          logger.info("Team creation refused", { userId, reason: refusal.reason });
        }
        return c.json(refusal.body, refusal.status);
      }

      const { name } = parsed.data;
      const created = clerk.create(name, userId);
      let organization: string;
      try {
        ({ id: organization } = await askClerk(created));
      } catch (error) {
        if (error instanceof ClerkRefusedName) return c.json({ error: error.message }, 400);
        if (error instanceof ClerkTimedOut) deleteWhenCreated(created, userId);
        logger.error("Clerk didn't create the Organization; nothing was written", {
          userId,
          error,
        });
        attempts.takeBack(userId);
        return c.json(CLERK_UNREACHABLE, 503);
      }

      try {
        await writeCreatedTeam(withTeam, { team: organization, userId });
      } catch (error) {
        logger.error("couldn't write the Team; deleting its Clerk Organization", {
          userId,
          organization,
          error,
        });
        await deleteOrganization(organization, userId);
        return c.json({ error: "The Team couldn't be created; try again" }, 500);
      }
      return c.json({ team: organization, name } satisfies CreatedTeamBody, 201);
    },
  };
}
