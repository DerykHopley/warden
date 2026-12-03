// Team creation (spec #845): `POST /api/teams` creates a Clerk Organization and the Team with it, its creator as
// Admin. The Team creation limit decides who may: the Team creators list, then `open`, then the Discord check. Clerk's
// Organization and Warden's Team are made together: when the write fails, the Organization is deleted again.
import {
  CreateTeamBody,
  type CreatedTeamBody,
  type TeamCreationRefusalBody,
  type TeamCreationRefusalReason,
} from "@warden/contracts";
import { isClerkAPIResponseError } from "@clerk/backend/errors";
import type { Context } from "hono";
import type { AppEnv } from "./app.ts";
import { createAttemptLimit } from "./attempt-limit.ts";
import type { TeamCreationLimit } from "./config.ts";
import type { Logger } from "./log.ts";
import { CLERK_TIMEOUT_MS, TeamAlreadyCreated, writeCreatedTeam } from "./members.ts";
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

/**
 * Whether a person is in the Discord server, as #855's check answers. `signal` fires when the route stops waiting, and
 * stops each call the check is making (#908).
 */
export type DiscordChecker = {
  check(userId: string, serverId: string, signal?: AbortSignal): Promise<DiscordCheck>;
};

/**
 * Clerk's Organization calls Team creation makes: `createdBy` becomes the Organization's `org:admin`. `signal` fires
 * when the route stops waiting, and stops the call (#908).
 */
export type ClerkTeamOrganizations = {
  create(name: string, createdBy: string, signal?: AbortSignal): Promise<{ id: string }>;
  delete(id: string, signal?: AbortSignal): Promise<void>;
};

/**
 * Thrown by the Clerk adapter when Clerk refuses the name (a 4xx other than 401, 403 and 429): nothing was created.
 * It carries Clerk's status and error code for the log line, never the name.
 */
export class ClerkRefusedName extends Error {
  readonly status: number;
  readonly clerkCode: string | undefined;

  constructor(status: number, clerkCode: string | undefined, cause: unknown) {
    super("Clerk refused that name", { cause });
    this.name = "ClerkRefusedName";
    this.status = status;
    this.clerkCode = clerkCode;
  }
}

/** `POST /api/teams`, for the signed-in person `userId`; app.ts signs them in first. */
export type TeamCreation = {
  answer(c: Context<AppEnv>, userId: string): Promise<Response>;
};

/**
 * Thrown when Clerk or the Discord check takes longer than the timeout, and the reason its signal fires with (#908).
 * Named as `AbortSignal.timeout`'s throw is, so a call that reads timeouts by name (`http-call.ts`) reads it as one.
 */
class TimedOut extends Error {
  override name = "TimeoutError";
  constructor(what: string, ms: number) {
    super(`${what} didn't answer within ${ms} ms`);
  }
}

/**
 * Per Clerk user id, the calls still in flight: each is remembered from `add` until it settles (an answer or a throw),
 * then forgotten, keeping nothing of its answer. A person with two in flight stays remembered until both settle.
 *
 * No cap on its keys, unlike the rate limit's (`createAttemptLimit`'s `maxKeys`): an entry lives only while its call
 * runs, and a timed-out call is stopped as the route answers (#908), so it holds no more than the calls running, and
 * the rate limit bounds those per person (it counts presses sent at once). Forgetting a person whose call still runs
 * would let them start another, the very thing this is for (#906).
 */
function createInFlight<T>() {
  const calls = new Map<string, Set<Promise<T>>>();
  return {
    /** The person's first call still in flight, or undefined when none is. */
    get(userId: string): Promise<T> | undefined {
      return calls.get(userId)?.values().next().value;
    },
    /** Remembers `call` until it settles. It handles the throw only to forget it: each caller handles its own. */
    add(userId: string, call: Promise<T>) {
      const running = calls.get(userId) ?? new Set();
      calls.set(userId, running.add(call));
      const forget = () => {
        running.delete(call);
        if (running.size === 0) calls.delete(userId);
      };
      call.then(forget, forget);
    },
  };
}

/** Clerk's status and error code on a refusal the SDK threw, for a log line; nothing for any other throw. */
function clerkAnswer(error: unknown): { status?: number; clerkCode?: string } {
  if (!isClerkAPIResponseError(error)) return {};
  return { status: error.status, clerkCode: error.errors[0]?.code };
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

/**
 * Who passes the Team creation limit: an HTTP refusal, or undefined for someone who may create a Team. Each 403 is a
 * refusal the route logs; each 503 already logged its own error line.
 */
type LimitAnswer = undefined | { status: 403 | 503; body: TeamCreationRefusalBody };

const refused = (reason: TeamCreationRefusalReason): LimitAnswer => ({
  status: 403,
  body: { error: REFUSALS[reason], code: "team_creation_refused", reason },
});

/** A 403's reason for the refusal's log line: the limit's reason, or the code of the one 403 that has none. */
const loggedReason = (body: TeamCreationRefusalBody) =>
  body.code === "team_creation_refused" ? body.reason : body.code;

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
  /** How long a Clerk call, or the Discord check, may take before it counts as not answering. */
  clerkTimeoutMs?: number;
  /** The rate limit's clock. */
  now?: () => number;
}): TeamCreation {
  // Kept in this instance's memory, keyed by Clerk user id: each Cloud Run instance counts on its own (threat A5).
  const attempts = createAttemptLimit({ max: TEAM_CREATIONS_PER_HOUR, windowMs: HOUR_MS, now });
  // A 503 is taken back, so a slow call that each retry started one more of would let one person start any number of
  // them (#906). A timed-out call is stopped as the route answers (#908); until it settles, these hold, per Clerk user
  // id, the one slow call of each kind that person has in flight, and forget it as it settles: the Discord check, which
  // a retry joins, and a timed-out Organization create, which a retry can't join (its name may differ), so it waits on
  // it with a 503.
  const runningChecks = createInFlight<DiscordCheck>();
  const lateCreates = createInFlight<{ id: string }>();

  /**
   * The person's running Discord check, or a fresh one stopped by `signal`; it's forgotten as it settles, keeping
   * nothing of its answer. A retry that joins it waits on the first press's signal, which fires first.
   */
  function sharedCheck(
    checker: DiscordChecker,
    userId: string,
    serverId: string,
    signal: AbortSignal,
  ) {
    const running = runningChecks.get(userId);
    if (running !== undefined) return running;
    const check = checker.check(userId, serverId, signal);
    runningChecks.add(userId, check);
    return check;
  }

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
      // At this timeout the check is stopped: its signal ends Clerk's token read or Discord's page in flight (#908), and
      // it logs its own "didn't answer" line beside this route's. A retry while it runs joins it instead of starting
      // another, so one person has at most one running (#906).
      checked = await timed("The Discord check", (signal) =>
        sharedCheck(discordCheck, userId, discordServerId, signal),
      ).answer;
    } catch (error) {
      logger.error("the Discord check failed; the Team wasn't created", { userId, error });
      return { status: 503, body: DISCORD_UNREACHABLE };
    }
    // Exhaustive, so a sixth kind fails `pnpm typecheck`: undefined here means "may create", so nothing may fall
    // through to it. One outside the five at run time (or no answer at all) fails closed (#855, bug 1).
    const kind = (checked as Partial<DiscordCheck> | undefined)?.kind;
    switch (kind) {
      case "in_discord_server":
        return undefined;
      case "not_in_discord_server":
      case "not_signed_in_with_discord":
        return refused(kind);
      case "discord_sign_in_again":
        return { status: 403, body: DISCORD_SIGN_IN_AGAIN };
      case "discord_unreachable":
        return { status: 503, body: DISCORD_UNREACHABLE };
      case undefined:
        return outsideTheFive(userId, kind);
      default:
        return outsideTheFive(userId, kind satisfies never);
    }
  }

  /** A Discord check's answer outside its five kinds: 503 `discord_unreachable`, logged with the kind it got. */
  function outsideTheFive(userId: string, kind: unknown): LimitAnswer {
    logger.error(
      "the Discord check gave an answer outside its five kinds; the Team wasn't created",
      {
        userId,
        kind,
      },
    );
    return { status: 503, body: DISCORD_UNREACHABLE };
  }

  /**
   * The call `start` makes with a signal that fires after `clerkTimeoutMs`, stopping it (#908), and `answer`: its
   * answer, or a TimedOut throw as the signal fires, even from a call that doesn't heed it.
   */
  function timed<T>(what: string, start: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const call = start(controller.signal);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timedOut = new TimedOut(what, clerkTimeoutMs);
        controller.abort(timedOut);
        reject(timedOut);
      }, clerkTimeoutMs);
    });
    const answer = Promise.race([call, timeout]).finally(() => clearTimeout(timer));
    return { call, answer };
  }

  /** Whether Warden has the Team `organization`, read back after its write failed; undefined when that read fails. */
  async function teamWritten(organization: string): Promise<boolean | undefined> {
    try {
      const row = await withTeam(organization, (tx) =>
        tx.selectFrom("teams").select("id").executeTakeFirst(),
      );
      return row !== undefined;
    } catch {
      return undefined;
    }
  }

  /** Deletes an Organization the Team wasn't written for, logging an error with its id when Clerk won't. */
  async function deleteOrganization(organization: string, userId: string) {
    try {
      await timed("Clerk", (signal) => clerk.delete(organization, signal)).answer;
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

  /**
   * After the Team write failed: deletes the Organization only when Warden has no Team for it. A Team that is there
   * (Warden already had it, or the write committed and only its answer was lost) would lose its Organization; one the
   * read can't tell is kept too, and logged for the owner.
   */
  async function keepOrDelete(organization: string, userId: string, error: unknown) {
    const fields = { userId, organization, error };
    if (error instanceof TeamAlreadyCreated) {
      logger.error(
        "Warden already has a Team for the Organization Clerk created; it was kept",
        fields,
      );
      return;
    }
    const written = await teamWritten(organization);
    if (written === undefined) {
      logger.error(
        "couldn't write the Team, and couldn't tell whether it was written; its Clerk Organization was kept, check it",
        fields,
      );
    } else if (written) {
      logger.error(
        "the Team write failed to answer, though the Team was written; it was kept",
        fields,
      );
    } else {
      logger.error("couldn't write the Team; deleting its Clerk Organization", fields);
      await deleteOrganization(organization, userId);
    }
  }

  /**
   * A create Clerk answers after the timeout made an Organization nobody was told of: it's deleted as it arrives. Its
   * signal stopped it (#908), so it answers only when the answer was already on its way. Until the create settles, the
   * person's presses wait on it rather than send Clerk another (#906).
   */
  function deleteWhenCreated(created: Promise<{ id: string }>, userId: string) {
    lateCreates.add(userId, created);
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
      // A body that isn't JSON parses as undefined, which the schema refuses. Not counted: nothing was asked. The page
      // shows these words to the person, so it answers the schema's first message as it is, a plain sentence, rather
      // than `refusedBody`'s line of fields (#889).
      const parsed = CreateTeamBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message }, 400);

      const retryAfter = attempts.attempt(userId);
      if (retryAfter !== undefined) {
        c.header("Retry-After", String(retryAfter));
        // It counts tries, refusals included, not Teams created (#889).
        return c.json(
          {
            error: `A person may try to create a Team at most ${TEAM_CREATIONS_PER_HOUR} times an hour`,
          },
          429,
        );
      }

      const refusal = await passes(userId);
      if (refusal !== undefined) {
        // Told to try again, so it isn't held against them.
        if (refusal.status === 503) attempts.takeBack(userId);
        // Every 403, `discord_sign_in_again` included (#855's verifier): by user id and reason only, never the token.
        if (refusal.status === 403) {
          logger.info("Team creation refused", { userId, reason: loggedReason(refusal.body) });
        }
        return c.json(refusal.body, refusal.status);
      }

      if (lateCreates.get(userId) !== undefined) {
        // A warning: the timed-out create already logged its error line.
        logger.warn("Clerk hasn't answered this person's earlier create yet; another wasn't sent", {
          userId,
        });
        attempts.takeBack(userId);
        return c.json(CLERK_UNREACHABLE, 503);
      }

      const { name } = parsed.data;
      const { call: created, answer } = timed("Clerk", (signal) =>
        clerk.create(name, userId, signal),
      );
      let organization: string;
      try {
        ({ id: organization } = await answer);
      } catch (error) {
        if (error instanceof ClerkRefusedName) {
          // Still counted against the rate limit, so nobody can send Clerk unlimited bad names.
          logger.warn("Clerk refused the Team's name", {
            userId,
            status: error.status,
            clerkCode: error.clerkCode,
          });
          return c.json({ error: error.message }, 400);
        }
        if (error instanceof TimedOut) deleteWhenCreated(created, userId);
        // A 401 or 403 lands here too: Warden's Clerk key or settings, not the person's name, so they may try again. A
        // create stopped at the timeout (#908) may still have made an Organization Warden can't learn the id of, so its
        // line says where to find it.
        const message =
          error instanceof TimedOut
            ? "Clerk didn't answer the create in time, so it was stopped; an Organization Clerk made anyway has no Team: find it in Clerk by its creator's user id and delete it"
            : "Clerk didn't create the Organization; nothing was written";
        logger.error(message, {
          userId,
          ...clerkAnswer(error),
          error,
        });
        attempts.takeBack(userId);
        return c.json(CLERK_UNREACHABLE, 503);
      }

      try {
        await writeCreatedTeam(withTeam, { team: organization, userId });
      } catch (error) {
        await keepOrDelete(organization, userId, error);
        return c.json({ error: "The Team couldn't be created; try again" }, 500);
      }
      return c.json({ team: organization, name } satisfies CreatedTeamBody, 201);
    },
  };
}
