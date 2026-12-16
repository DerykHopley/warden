// Team creation (spec #845): `POST /api/teams` creates a Clerk Organization and the Team with it, its creator as
// Admin. The Team creation limit decides who may: the Team creators list, then `open`, then the Discord check. Clerk's
// Organization and Warden's Team are made together: when the write fails, the Organization is deleted again. A pending
// session creates one only when Clerk confirms its task is choose-organization (#939).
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
import type { Session } from "./auth.ts";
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
 * stops the check's call to Discord (#908).
 */
export type DiscordChecker = {
  check(userId: string, serverId: string, signal?: AbortSignal): Promise<DiscordCheck>;
};

/** Clerk's Organization calls Team creation makes: `createdBy` becomes the Organization's `org:admin`. */
export type ClerkTeamOrganizations = {
  create(name: string, createdBy: string): Promise<{ id: string }>;
  delete(id: string): Promise<void>;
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

/** Thrown by the session lookup when Clerk holds no such session (its 404): it ended, or was revoked (#939). */
export class ClerkSessionEnded extends Error {
  constructor() {
    super("Clerk holds no such session; it ended");
    this.name = "ClerkSessionEnded";
  }
}

/**
 * Thrown by the session lookup when Clerk answers it with a refusal (any status but 404, such as its 429): Clerk was
 * reached, so the try still counts, and the hour's limit bounds the calls one person sends Clerk (#939 review).
 */
export class ClerkRefusedLookup extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Clerk's session lookup answered ${status}`);
    this.name = "ClerkRefusedLookup";
    this.status = status;
  }
}

/**
 * Clerk's lookup of the task a pending session waits on (#939): its current task's key, or undefined when Clerk lists
 * none. It throws ClerkSessionEnded when the session ended, ClerkRefusedLookup when Clerk refuses, and anything else
 * when Clerk can't be reached. `signal` fires when the route stops waiting, and stops the call.
 */
export type SessionTasks = {
  currentTask(sessionId: string, signal?: AbortSignal): Promise<string | undefined>;
};

/** The one Clerk session task a Team's creation finishes: the person names their Team, which becomes their Organization. */
const CHOOSE_ORGANIZATION = "choose-organization";

/** `POST /api/teams`, for the signed-in person's `session`; app.ts signs them in first. */
export type TeamCreation = {
  answer(
    c: Context<AppEnv>,
    session: Pick<Session, "userId" | "pendingSessionId">,
  ): Promise<Response>;
};

/** Thrown when Clerk or the Discord check takes longer than the timeout; the call it raced may still answer. */
class TimedOut extends Error {
  constructor(what: string, ms: number) {
    super(`${what} didn't answer within ${ms} ms`);
  }
}

/**
 * A person's Discord check while it runs: its answer, and `stop`, which stops its call to Discord (#908). `waiting`
 * counts the presses waiting on it; `stop` fires as the last of them gives up.
 */
type RunningCheck = { answer: Promise<DiscordCheck>; stop: AbortController; waiting: number };

const DISCORD_UNREACHABLE_CHECK = { kind: "discord_unreachable" } as const satisfies DiscordCheck;

/**
 * `sharedCheck`, over its own record of each person's running Discord check. `sharedCheck` gives the Discord check a
 * press waits on: the person's running one, which a retry joins (#906), or a fresh one. A check stopped once every
 * press waiting on it gave up isn't joined, as its call to Discord is stopped or never sent (#908). The fresh one
 * starts only once the stopped one settles, so the person still has one check in flight at a time (its Clerk token
 * read can't be stopped). It takes the stopped one's answer when one came anyway, and starts fresh after
 * `discord_unreachable` or a throw (#946); it sends nothing when it's stopped too before then. A throw is a bug in the
 * checker, which answers `discord_unreachable` for Discord or Clerk failing, so it's logged before the fresh one starts,
 * or, when every press has given up by then, logged saying none starts (#1004).
 *
 * Only the newest check is kept: each fresh one follows the one before, so it settles last, and forgetting it frees
 * the person only once all of theirs have settled. Nothing of a settled check's answer is kept.
 */
export function createSharedCheck(logger: Logger) {
  const runningChecks = new Map<string, RunningCheck>();
  return function sharedCheck(
    checker: DiscordChecker,
    userId: string,
    serverId: string,
  ): RunningCheck {
    const running = runningChecks.get(userId);
    if (running !== undefined && !running.stop.signal.aborted) return running;
    const stop = new AbortController();
    const fresh = () =>
      stop.signal.aborted
        ? Promise.resolve(DISCORD_UNREACHABLE_CHECK)
        : checker.check(userId, serverId, stop.signal);
    const answer =
      running === undefined
        ? fresh()
        : running.answer.then(
            (answered) =>
              (answered as Partial<DiscordCheck> | undefined)?.kind === "discord_unreachable"
                ? fresh()
                : answered,
            (error: unknown) => {
              // The line claims a fresh check only when one starts: a press still waits (#1004).
              logger.error(
                stop.signal.aborted
                  ? "a stopped Discord check threw; no press waits, so none starts"
                  : "a stopped Discord check threw; starting a fresh one",
                { userId, error },
              );
              return fresh();
            },
          );
    const check: RunningCheck = { answer, stop, waiting: 0 };
    runningChecks.set(userId, check);
    const forget = () => {
      if (runningChecks.get(userId) === check) runningChecks.delete(userId);
    };
    answer.then(forget, forget);
    return check;
  };
}

/**
 * Per Clerk user id, the calls still in flight: each is remembered from `add` until it settles (an answer or a throw),
 * then forgotten, keeping nothing of its answer. A person with two in flight stays remembered until both settle.
 *
 * No cap on its keys, unlike the rate limit's (`createAttemptLimit`'s `maxKeys`): an entry lives only while its call
 * runs (a Clerk call has no timeout of its own, so up to about 5 minutes, as `createTeamCreation`'s comment on these
 * guards says, #908), so it holds no more than the calls running, and the rate limit bounds those per person (it counts
 * presses sent at once). Forgetting a person whose call still runs would let them start another, the very thing this
 * is for (#906).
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

/** Not on the list, and not let in by the Discord server: the same words, naming no community (#1721). */
const NOT_OPEN_TO_YOU_YET =
  "Creating a Team isn't open to you yet; you can still join a Team by Invitation";

const REFUSALS: Record<TeamCreationRefusalReason, string> = {
  not_on_team_creators_list: NOT_OPEN_TO_YOU_YET,
  not_in_discord_server: NOT_OPEN_TO_YOU_YET,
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
/** Clerk answered the session lookup with a refusal, so the try counted (#939): its words say so, and to wait (#1008). */
const CLERK_REFUSED_LOOKUP = {
  error: `Clerk refused to answer; nothing was created, and this try counted toward your ${TEAM_CREATIONS_PER_HOUR} an hour. Wait a few minutes before you try again`,
  code: "clerk_unreachable",
} as const satisfies TeamCreationRefusalBody;
/** A pending session that waits on a task other than choose-organization, or one Clerk can't confirm (#939). */
const FINISH_SIGNING_IN = {
  error: "Finish signing in first; no Team was created",
  code: "session_task_pending",
} as const satisfies TeamCreationRefusalBody;
/** A pending session Clerk holds no more (its 404): signing in's own 401, so the dashboard says the session ended. */
const NOT_SIGNED_IN = { error: "Not signed in" } as const;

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
  sessionTasks,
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
  /** Asked which task a pending session waits on; an active session's creation never asks it (#939). */
  sessionTasks: SessionTasks;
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
  // A timed-out Clerk call runs on, and its 503 is taken back, so each retry starting one more would let one person
  // start any number of them (#906). Per Clerk user id, these hold the slow calls that person has in flight, and forget
  // each as it settles: the Discord check, which a retry joins, and a timed-out Organization create, which a retry can't
  // join (its name may differ), so it waits on it with a 503.
  //
  // What bounds a hung Clerk call (#908): Warden stops only its own fetch, the Discord check's call to Discord, once no
  // press waits on the check. Every Clerk call (the create, the delete, and the check's Discord token read) goes through
  // `@clerk/backend`, whose fetch takes no signal, so it isn't stopped. Two things bound one instead: these per-person
  // guards, so a hung call holds only its own person's Team creation (with 503s) and never runs beside another; and
  // undici's default `headersTimeout` and `bodyTimeout` (300 s) under Node's fetch, so a Clerk that never answers is
  // given up on after about 5 minutes. `bodyTimeout` counts the gap between body chunks, so a Clerk that drips its body
  // could hold a call longer.
  const sharedCheck = createSharedCheck(logger);
  const lateCreates = createInFlight<{ id: string }>();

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
    const check = sharedCheck(discordCheck, userId, discordServerId);
    check.waiting += 1;
    try {
      // At this timeout the press gives up, and when no other press still waits on the check, its `stop` fires: it ends
      // the call to Discord in flight, or, when Clerk's token read answers after it, the call is never sent, so the
      // check doesn't page on through Discord after the route answered (#908). The token read itself isn't stopped
      // (`@clerk/backend` takes no signal); the comment on the guards above says what bounds it. The check logs its own
      // "didn't answer" line beside this route's. A retry while it runs joins it instead of starting another, so one
      // person has at most one running (#906).
      checked = await inTime("The Discord check", check.answer, () => {
        check.waiting -= 1;
        if (check.waiting === 0) check.stop.abort();
      });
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

  /** `call`'s answer, or a TimedOut throw after `clerkTimeoutMs`, calling `givenUp` first when it's given (#908). */
  async function inTime<T>(what: string, call: Promise<T>, givenUp?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        givenUp?.();
        reject(new TimedOut(what, clerkTimeoutMs));
      }, clerkTimeoutMs);
    });
    try {
      return await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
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
      await inTime("Clerk", clerk.delete(organization));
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
   * A create Clerk answers after the timeout made an Organization nobody was told of: it's deleted as it arrives. Until
   * the create settles, the person's presses wait on it rather than send Clerk another (#906).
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

  /**
   * A pending session creates a Team only when Clerk confirms it waits on choose-organization (#939): undefined when it
   * does, else the answer refusing it. One with no session id can't be asked about, so it's refused unasked. Only a
   * lookup Clerk never answered (a timeout, a failed call) takes the try back: when Clerk answered, even with a refusal
   * such as its 429, the try counts, so the hour's limit bounds the lookups one person sends on the shared key.
   */
  async function pendingSessionRefusal(
    c: Context<AppEnv>,
    userId: string,
    sessionId: string | null,
  ): Promise<Response | undefined> {
    let task: string | undefined;
    if (sessionId !== null) {
      const stop = new AbortController();
      try {
        // At the timeout the press gives up, and stops the lookup's call to Clerk with it.
        task = await inTime("Clerk", sessionTasks.currentTask(sessionId, stop.signal), () =>
          stop.abort(),
        );
      } catch (error) {
        if (error instanceof ClerkSessionEnded) {
          logger.info("Team creation refused", { userId, reason: "session_ended" });
          return c.json(NOT_SIGNED_IN, 401);
        }
        if (error instanceof ClerkRefusedLookup) {
          logger.error(
            "Clerk refused to say which task the session waits on; the Team wasn't created",
            { userId, status: error.status, error },
          );
          return c.json(CLERK_REFUSED_LOOKUP, 503);
        }
        logger.error("Clerk didn't say which task the session waits on; the Team wasn't created", {
          userId,
          error,
        });
        attempts.takeBack(userId);
        return c.json(CLERK_UNREACHABLE, 503);
      }
    }
    if (task === CHOOSE_ORGANIZATION) return undefined;
    logger.info("Team creation refused", { userId, reason: "pending_session_task", task });
    return c.json(FINISH_SIGNING_IN, 403);
  }

  return {
    async answer(c, { userId, pendingSessionId }) {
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

      // An active session is never asked about (#939). Asked after the rate limit, so a refused task still counts.
      if (pendingSessionId !== undefined) {
        const pendingRefusal = await pendingSessionRefusal(c, userId, pendingSessionId);
        if (pendingRefusal !== undefined) return pendingRefusal;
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
      const created = clerk.create(name, userId);
      let organization: string;
      try {
        ({ id: organization } = await inTime("Clerk", created));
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
        // A 401 or 403 lands here too: Warden's Clerk key or settings, not the person's name, so they may try again.
        logger.error("Clerk didn't create the Organization; nothing was written", {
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
