// A Team's Agent sessions and their Agent events (spec #225, slice 1, #183): what the hook endpoint stores from each
// event Claude Code posts (0019_agent_sessions), and what the Judge reads of an ended session then drops (slice 5a,
// #443), claiming it first so one run judges it at a time (slice 7a), and what the daily Job deletes and sweeps (slice
// 8a, #499), and one session's record, which the detail card reads (slice 9b, #505). Every call runs inside
// `withTeam`, so row-level security keeps each Team's rows to itself (ADR 0006); the Team is always the hook token's or
// the Job's, never the event's.
import type { SessionOutcome } from "@warden/contracts";
import { sql, type Generated } from "kysely";
import type { WithTeam } from "../../with-team.ts";

/** A value JSON can hold, as an Agent event's kept fields are stored in `agent_events.fields` (jsonb). */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * Guard's Agent session tables, added to `withTeam`'s transaction with `$extendTables`, so `schema.ts` stays as it
 * is. A type, not an interface: `$extendTables` needs the index signature a type alias has.
 */
export type AgentSessionTables = {
  /** One row per (Team, Claude Code's session_id). */
  agent_sessions: {
    team_id: string;
    session_id: string;
    developer: string | null;
    agent: "claude-code";
    started_at: Generated<Date>;
    last_event_at: Generated<Date>;
    ended_at: Date | null;
    judged_at: Date | null;
    outcome: string | null;
    refused_events: Generated<number>;
    /** Until when a Judge run holds the session (0022_agent_session_claims); null when none does. */
    judging_until: Generated<Date | null>;
    /** The person a Device's events name (0043_total_spending_limit, #1710); null for the HTTP hook's. */
    person: Generated<string | null>;
    /** When a Judge run last stopped at the person's Total spending limit (0043, #1710); null when none did. */
    total_limit_at: Generated<Date | null>;
  };
  /** One row per stored event, holding only what the Team's Privacy tier kept. */
  agent_events: {
    team_id: string;
    session_id: string;
    seq: Generated<string>;
    received_at: Generated<Date>;
    name: string;
    tool: string | null;
    fields: Record<string, JsonValue>;
  };
};

/** One event to store, already filtered to the Team's Privacy tier and redacted. */
export type StoredEvent = {
  sessionId: string;
  /** Claude Code's hook_event_name. */
  name: string;
  /** Its tool_name on a tool event, else null. */
  tool: string | null;
  /** What the Team's Privacy tier kept, redacted. */
  fields: Record<string, JsonValue>;
  /** The developer's pseudonym, or null when the event named none. */
  developer: string | null;
  /**
   * The person the event's credential names (a Guard Local Device's, #1710), whom the session's Judge runs are charged
   * to; none for the HTTP hook's, whose token is the Team's.
   */
  person?: string | null;
  /** Whether the event ends the session (SessionEnd). */
  ended: boolean;
  /** Events refused for the Team's rate limit since the session's last stored one, added to its count. */
  refusedEvents: number;
};

/**
 * One session's record (slice 9b, #505), as the detail card reads it: the developer's pseudonym, null when the hook
 * named none, and when it started, ended and was judged. It outlasts the session's events.
 */
export type SessionRecord = {
  developer: string | null;
  startedAt: Date;
  endedAt: Date | null;
  judgedAt: Date | null;
  /** Present, true, while it is unjudged as a run stopped at its person's Total spending limit (#1710). */
  totalLimitReached?: true;
};

/** One of a developer's sessions (People spec #561, story 8), as the Me page lists it: its id, times and outcome. */
export type DeveloperSession = {
  sessionId: string;
  startedAt: Date;
  endedAt: Date | null;
  judgedAt: Date | null;
  /** Null until the Judge has judged it. */
  outcome: SessionOutcome | null;
  /** Present, true, while it is unjudged as a run stopped at its person's Total spending limit (#1710). */
  totalLimitReached?: true;
};

/** One stored event as the Judge reads it. */
export type ReadAgentEvent = {
  /**
   * Its stored row's place in the Team's events (a bigint, as text): what `markJudged` drops it by. Not the masked
   * event's `seq`, which is its 0-based place among the events one run read.
   */
  rowSeq: string;
  receivedAt: Date;
  name: string;
  tool: string | null;
  fields: Record<string, JsonValue>;
};

/** What the Judge found in a session: the contract's, which `GET /api/me/sessions` answers. */
export type { SessionOutcome };

/**
 * The outcomes, lowest first. A session's outcome never moves down: a later run over its late events can't make a
 * flagged session clean while the first run's Finding stands, nor wipe a review a person still has to do.
 */
export const OUTCOME_ORDER: readonly SessionOutcome[] = ["clean", "needs_human_review", "flagged"];

/**
 * How long a Judge run's claim on a session lasts (slice 7a): longer than a run's two model calls at their 60-second
 * timeout, so a live run never loses it, and short enough that a run that died frees the session for the next.
 */
export const JUDGE_CLAIM_MINUTES = 10;

/** How long an Agent event is kept, judged or not (docs/data.md): the daily Job deletes older ones (#499). */
export const AGENT_EVENT_RETENTION_DAYS = 7;

/**
 * What a claim got: the session, until the instant `until` (its `judging_until`, as Postgres's text, which round-trips
 * exactly), or nothing, as another run holds it or there's no ended session to judge.
 */
export type Claim = HeldClaim | { kind: "busy" } | { kind: "absent" };

/** A run's claim on a session. Only the run holding it clears it: `release` and `markJudged` compare `until`. */
export type HeldClaim = { kind: "claimed"; until: string };

export interface AgentSessions {
  /**
   * Stores one event in one transaction: makes the session on its first event (or updates it: its last event's time,
   * its end, its refused count, and its developer when it had none yet), then adds the event.
   */
  store(team: string, event: StoredEvent): Promise<void>;
  /** The session's record, from `agent_sessions` alone; undefined when the Team holds no such session. */
  record(team: string, sessionId: string): Promise<SessionRecord | undefined>;
  /**
   * The Team's sessions under the pseudonym `developer`, at most `limit`, newest start first, from `agent_sessions`
   * alone (People spec #561, slice 5a, #621).
   */
  listByDeveloper(team: string, developer: string, limit: number): Promise<DeveloperSession[]>;
  /**
   * An ended session's events, in stored order: undefined when the Team holds no such session, it hasn't ended, or it
   * holds no events (none sent, or the Judge already dropped them).
   */
  readEnded(team: string, sessionId: string): Promise<ReadAgentEvent[] | undefined>;
  /**
   * Claims an ended session for one Judge run, for JUDGE_CLAIM_MINUTES, in one update: "busy" when another run's claim
   * still holds it, "absent" when the Team holds no such ended session. Of two claims at once, the second waits on the
   * row's lock, then sees the first's claim.
   */
  claim(team: string, sessionId: string): Promise<Claim>;
  /**
   * Clears the session's claim, for a run that ends without marking it judged: only while it is still `claim`, so a
   * run that outlived its claim leaves the next run's. It marks the session as stopped at its person's Total spending
   * limit (#1710) when `why.totalLimited`, and clears that mark otherwise.
   */
  release(
    team: string,
    sessionId: string,
    claim: HeldClaim,
    why?: { totalLimited?: boolean },
  ): Promise<void>;
  /**
   * The person a Judge run of the session is charged to (#1710): its Device's person; else the person who claimed its
   * pseudonym in the Team; else the Admin who issued the Team's newest hook token. Null when the Team holds no such
   * session, or none of these is known.
   */
  chargedTo(team: string, sessionId: string): Promise<string | null>;
  /**
   * In one transaction, marks the session judged now, clears its claim while it is still `claim` (as `release` does),
   * and drops exactly the events `rowSeqs` names: the ones the Judge read. An event stored after the read stays, for
   * its own run. The session's outcome becomes the higher in OUTCOME_ORDER of the one it held and `outcome`, and is
   * what this answers.
   */
  markJudged(
    team: string,
    sessionId: string,
    claim: HeldClaim,
    judged: { outcome: SessionOutcome; rowSeqs: readonly string[] },
  ): Promise<SessionOutcome>;
  /**
   * Deletes the Team's Agent events received more than AGENT_EVENT_RETENTION_DAYS ago, judged or not, and answers how
   * many (slice 8a, #499). A session's row stays: its times, outcome and refused count are what Insights reads.
   */
  deleteExpiredEvents(team: string): Promise<number>;
  /**
   * The Team's missed sessions, at most `limit`, oldest end first: each ended more than JUDGE_CLAIM_MINUTES ago (so
   * its own run had its chance), holds an event still, and no claim in force holds it. A start that failed, a run at
   * the Team's daily limit, a run that died and events that came late all leave a session so. One whose last run
   * stopped at its person's Total spending limit (#1710) is left out, even after the limit is raised: its events
   * expire as any session's do.
   */
  listMissed(team: string, limit: number): Promise<string[]>;
}

/** `totalLimitReached`, present only while the session is unjudged as a run stopped at the Total spending limit. */
const totalLimitReached = (row: {
  judged_at: Date | null;
  total_limit_at: Date | null;
}): { totalLimitReached?: true } =>
  row.judged_at === null && row.total_limit_at !== null ? { totalLimitReached: true } : {};

export function createAgentSessions({ withTeam }: { withTeam: WithTeam }): AgentSessions {
  return {
    store(team, event) {
      return withTeam(team, async (tx) => {
        const db = tx.$extendTables<AgentSessionTables>();
        // Two first events of a session sent at once: the insert's conflict clause makes the second an update.
        await db
          .insertInto("agent_sessions")
          .values({
            team_id: team,
            session_id: event.sessionId,
            developer: event.developer,
            agent: "claude-code",
            ended_at: event.ended ? sql<Date>`now()` : null,
            judged_at: null,
            outcome: null,
            refused_events: event.refusedEvents,
            person: event.person ?? null,
          })
          .onConflict((conflict) =>
            conflict.columns(["team_id", "session_id"]).doUpdateSet({
              developer: sql`coalesce(agent_sessions.developer, excluded.developer)`,
              person: sql`coalesce(agent_sessions.person, excluded.person)`,
              last_event_at: sql`now()`,
              ended_at: sql`coalesce(excluded.ended_at, agent_sessions.ended_at)`,
              refused_events: sql`agent_sessions.refused_events + excluded.refused_events`,
            }),
          )
          .execute();
        await db
          .insertInto("agent_events")
          .values({
            team_id: team,
            session_id: event.sessionId,
            name: event.name,
            tool: event.tool,
            // jsonb goes in as its JSON text, as schema.ts's JSON columns do.
            fields: sql`${JSON.stringify(event.fields)}::jsonb`,
          })
          .execute();
      });
    },

    record(team, sessionId) {
      return withTeam(team, async (tx) => {
        const row = await tx
          .$extendTables<AgentSessionTables>()
          .selectFrom("agent_sessions")
          .select(["developer", "started_at", "ended_at", "judged_at", "total_limit_at"])
          .where("session_id", "=", sessionId)
          .executeTakeFirst();
        return (
          row && {
            developer: row.developer,
            startedAt: row.started_at,
            endedAt: row.ended_at,
            judgedAt: row.judged_at,
            ...totalLimitReached(row),
          }
        );
      });
    },

    listByDeveloper(team, developer, limit) {
      return withTeam(team, async (tx) => {
        const rows = await tx
          .$extendTables<AgentSessionTables>()
          .selectFrom("agent_sessions")
          .select([
            "session_id",
            "started_at",
            "ended_at",
            "judged_at",
            "outcome",
            "total_limit_at",
          ])
          .where("developer", "=", developer)
          // The id breaks a tie in start times, so the newest `limit` are always the same ones.
          .orderBy("started_at", "desc")
          .orderBy("session_id", "desc")
          .limit(limit)
          .execute();
        return rows.map((row) => ({
          sessionId: row.session_id,
          startedAt: row.started_at,
          endedAt: row.ended_at,
          judgedAt: row.judged_at,
          outcome: row.outcome as SessionOutcome | null,
          ...totalLimitReached(row),
        }));
      });
    },

    readEnded(team, sessionId) {
      return withTeam(team, async (tx) => {
        const db = tx.$extendTables<AgentSessionTables>();
        const session = await db
          .selectFrom("agent_sessions")
          .select("ended_at")
          .where("session_id", "=", sessionId)
          .executeTakeFirst();
        if (session?.ended_at == null) return undefined;
        const rows = await db
          .selectFrom("agent_events")
          .select(["seq", "received_at", "name", "tool", "fields"])
          .where("session_id", "=", sessionId)
          .orderBy("seq")
          .execute();
        if (rows.length === 0) return undefined;
        return rows.map((row) => ({
          rowSeq: String(row.seq),
          receivedAt: row.received_at,
          name: row.name,
          tool: row.tool,
          fields: row.fields,
        }));
      });
    },

    claim(team, sessionId) {
      return withTeam(team, async (tx) => {
        const db = tx.$extendTables<AgentSessionTables>();
        const claimed = await db
          .updateTable("agent_sessions")
          .set({ judging_until: sql<Date>`now() + make_interval(mins => ${JUDGE_CLAIM_MINUTES})` })
          .where("session_id", "=", sessionId)
          .where("ended_at", "is not", null)
          .where((where) =>
            where.or([
              where("judging_until", "is", null),
              where("judging_until", "<=", sql<Date>`now()`),
            ]),
          )
          .returning(sql<string>`judging_until::text`.as("until"))
          .executeTakeFirst();
        if (claimed !== undefined) return { kind: "claimed", until: claimed.until };
        const held = await db
          .selectFrom("agent_sessions")
          .select("session_id")
          .where("session_id", "=", sessionId)
          .where("ended_at", "is not", null)
          .executeTakeFirst();
        return { kind: held === undefined ? "absent" : "busy" };
      });
    },

    async release(team, sessionId, { until }, why = {}) {
      await withTeam(team, (tx) =>
        tx
          .$extendTables<AgentSessionTables>()
          .updateTable("agent_sessions")
          // Any other reason clears the mark, so only the latest run's stop reads as the limit.
          .set({
            judging_until: null,
            total_limit_at: why.totalLimited === true ? sql<Date>`now()` : null,
          })
          .where("session_id", "=", sessionId)
          .where("judging_until", "=", sql<Date>`${until}::timestamptz`)
          .execute(),
      );
    },

    chargedTo(team, sessionId) {
      return withTeam(team, async (tx) => {
        // hook_tokens is hook-settings.ts's table, and the newest id is the Team's token in force; row-level security
        // keeps both subqueries to the Team.
        const row = await tx
          .$extendTables<AgentSessionTables>()
          .selectFrom("agent_sessions as s")
          .select(
            sql<string | null>`coalesce(
              s.person,
              (select l.user_id from pseudonym_links l where l.pseudonym = s.developer limit 1),
              (select t.issued_by from hook_tokens t order by t.id desc limit 1)
            )`.as("person"),
          )
          .where("s.session_id", "=", sessionId)
          .executeTakeFirst();
        return row?.person ?? null;
      });
    },

    markJudged(team, sessionId, { until }, { outcome, rowSeqs }) {
      return withTeam(team, async (tx) => {
        const db = tx.$extendTables<AgentSessionTables>();
        // Compared in the update itself: of two marks at once, the second waits on the row's lock, then compares with
        // the outcome the first wrote.
        const order = sql`${[...OUTCOME_ORDER]}::text[]`;
        const marked = await db
          .updateTable("agent_sessions")
          .set({
            judging_until: sql<Date | null>`case when agent_sessions.judging_until = ${until}::timestamptz
              then null else agent_sessions.judging_until end`,
            judged_at: sql<Date>`now()`,
            outcome: sql<string>`case
              when coalesce(array_position(${order}, agent_sessions.outcome), 0)
                >= array_position(${order}, ${outcome}::text)
              then agent_sessions.outcome else ${outcome}::text end`,
          })
          .where("session_id", "=", sessionId)
          .returning("outcome")
          .executeTakeFirst();
        // One array parameter, however many events the run read.
        await db
          .deleteFrom("agent_events")
          .where("session_id", "=", sessionId)
          .where(sql<boolean>`seq = any(${[...rowSeqs]}::bigint[])`)
          .execute();
        return (marked?.outcome as SessionOutcome | null | undefined) ?? outcome;
      });
    },

    deleteExpiredEvents(team) {
      return withTeam(team, async (tx) => {
        const deleted = await tx
          .$extendTables<AgentSessionTables>()
          .deleteFrom("agent_events")
          .where(
            "received_at",
            "<",
            sql<Date>`now() - make_interval(days => ${AGENT_EVENT_RETENTION_DAYS})`,
          )
          .executeTakeFirst();
        return Number(deleted.numDeletedRows);
      });
    },

    listMissed(team, limit) {
      return withTeam(team, async (tx) => {
        const rows = await tx
          .$extendTables<AgentSessionTables>()
          .selectFrom("agent_sessions")
          .select("session_id")
          .where("ended_at", "<=", sql<Date>`now() - make_interval(mins => ${JUDGE_CLAIM_MINUTES})`)
          .where((where) =>
            where.or([
              where("judging_until", "is", null),
              where("judging_until", "<=", sql<Date>`now()`),
            ]),
          )
          // Its last run stopped at its person's Total spending limit (#1710), which is never reset: a sweep would only
          // be refused again, and take a place another developer's missed session needs.
          .where("total_limit_at", "is", null)
          .where(
            sql<boolean>`exists (select 1 from agent_events e
              where e.team_id = agent_sessions.team_id and e.session_id = agent_sessions.session_id)`,
          )
          .orderBy("ended_at")
          .orderBy("session_id")
          .limit(limit)
          .execute();
        return rows.map((row) => row.session_id);
      });
    },
  };
}
