// A Team's spending on paid model calls (spec #225, slice 7a, story 10, threat J5): the ledger (0021_spending_ledger),
// and the Team's spending today, which the per-Team daily limits read. A paid call is reserved before it's made: under
// a per-Team lock, the store checks today's spending on the call's path against that path's limit and adds the call at
// UNPRICED_CALL_USD, in one transaction, so overlapping calls of one Team take turns and the limit holds. After the
// answer, `settle` adds a correction row that brings the call to the cost the answer stated, or to nothing for a call
// the provider refused unbilled; the ledger stays append-only. Shared code, not a module's, so the Judge and Ask Warden
// record to the same ledger, each on its own path with its own limit (spec #1072), so the chat never stops judging.
// Every call runs inside `withTeam`, so row-level security keeps each Team to its own rows.
import { sql, type Transaction } from "kysely";
import type { CostBasis, Database, SpendingPath } from "./schema.ts";
import type { WithTeam } from "./with-team.ts";

/** What a Team may spend on the Judge's paid calls in one UTC day. Its own model costs Warden nothing. */
export const TEAM_DAILY_SPENDING_LIMIT_USD = 1;

/** What a Team may spend on Ask Warden's calls in one UTC day (spec #1072, Q12), apart from the Judge's. */
export const CHAT_DAILY_SPENDING_LIMIT_USD = 0.5;

/** Each path's daily limit per Team: a path's calls count only against its own. */
export const DAILY_SPENDING_LIMIT_USD: Readonly<Record<SpendingPath, number>> = {
  judge: TEAM_DAILY_SPENDING_LIMIT_USD,
  chat: CHAT_DAILY_SPENDING_LIMIT_USD,
};

/**
 * The cost a paid call is reserved at, and keeps when its answer states none: a call that timed out, lost its
 * connection, failed upstream (5xx) or answered without `usage.cost`.
 */
export const UNPRICED_CALL_USD = 0.05;

/** What a paid call cost, as its answer (or its failure) settles it. */
export type Settlement = {
  /** The tokens the answer stated; null when it stated none. */
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  costBasis: CostBasis;
};

/** A call the provider refused before it ran (a 4xx): it cost nothing. */
export const UNBILLED: Settlement = {
  inputTokens: null,
  outputTokens: null,
  costUsd: 0,
  costBasis: "unbilled",
};

/**
 * What a paid call that answered cost: what its usage stated, or UNPRICED_CALL_USD when it stated no cost. The Judge
 * and Ask Warden settle their answered calls with it.
 */
export function answeredCost(
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number } | undefined,
): Settlement {
  const tokens = {
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
  };
  return usage?.costUsd === undefined
    ? { ...tokens, costUsd: UNPRICED_CALL_USD, costBasis: "assumed" }
    : { ...tokens, costUsd: usage.costUsd, costBasis: "stated" };
}

/** One paid call whose cost is known, as the ledger records it. */
export type SpendingEntry = {
  path: SpendingPath;
  /** The model's name, as the call sent it. */
  model: string;
} & Settlement;

/** A paid call's reserved row, which its settlement corrects. */
export type Reservation = { id: string };

export interface Spending {
  /** Records one paid call made for the Team, now, at its known cost. */
  record(team: string, entry: SpendingEntry): Promise<void>;
  /**
   * Reserves one paid call at UNPRICED_CALL_USD, or reserves nothing and answers the Team's spending today on the
   * call's path when it reached that path's limit (DAILY_SPENDING_LIMIT_USD). The Team's reservations take turns.
   */
  reserve(
    team: string,
    call: { path: SpendingPath; model: string },
  ): Promise<Reservation | { limited: number }>;
  /**
   * Brings a reserved call to what it cost, with one correction row dated as its reservation, so both count on the
   * same UTC day; a reservation is settled at most once.
   */
  settle(team: string, reservation: Reservation, cost: Settlement): Promise<void>;
  /** What the Team has spent since the start of the current UTC day, on every path, in US dollars. */
  spentToday(team: string): Promise<number>;
}

/** What the Team `tx` is scoped to has spent today: on `path`, or on every path without one. */
async function spentIn(tx: Transaction<Database>, path?: SpendingPath): Promise<number> {
  const { spent } = await tx
    .selectFrom("spending_ledger")
    .select(sql<string>`coalesce(sum(cost_usd), 0)`.as("spent"))
    .where("at", ">=", sql<Date>`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`)
    .$if(path !== undefined, (query) => query.where("path", "=", path!))
    .executeTakeFirstOrThrow();
  return Number(spent);
}

export function createSpending({ withTeam }: { withTeam: WithTeam }): Spending {
  return {
    async record(team, entry) {
      await withTeam(team, (tx) =>
        tx
          .insertInto("spending_ledger")
          .values({
            team_id: team,
            path: entry.path,
            model: entry.model,
            input_tokens: entry.inputTokens,
            output_tokens: entry.outputTokens,
            cost_usd: entry.costUsd,
            cost_basis: entry.costBasis,
          })
          .execute(),
      );
    },

    reserve(team, { path, model }) {
      return withTeam(team, async (tx) => {
        // Held to the transaction's end: the next reservation for the Team sums after this one's row is in.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`spending:${team}`}, 0))`.execute(
          tx,
        );
        const spent = await spentIn(tx, path);
        if (spent >= DAILY_SPENDING_LIMIT_USD[path]) return { limited: spent };
        const { id } = await tx
          .insertInto("spending_ledger")
          .values({
            team_id: team,
            path,
            model,
            input_tokens: null,
            output_tokens: null,
            cost_usd: UNPRICED_CALL_USD,
            cost_basis: "assumed",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { id };
      });
    },

    async settle(team, { id }, cost) {
      await withTeam(team, (tx) =>
        tx
          .insertInto("spending_ledger")
          .columns([
            "team_id",
            "at",
            "path",
            "model",
            "input_tokens",
            "output_tokens",
            "cost_usd",
            "cost_basis",
            "corrects",
          ])
          // The correction takes its reservation's `at`, so a call settled after midnight UTC still counts on the day
          // it was reserved (#1120). The difference is taken in numeric, so the reserved and stated costs add up exactly.
          .expression((eb) =>
            eb
              .selectFrom("spending_ledger")
              .select([
                "team_id",
                "at",
                "path",
                "model",
                sql<number | null>`${cost.inputTokens}::integer`.as("input_tokens"),
                sql<number | null>`${cost.outputTokens}::integer`.as("output_tokens"),
                sql<string>`${String(cost.costUsd)}::numeric - cost_usd`.as("cost_usd"),
                sql<CostBasis>`${cost.costBasis}::text`.as("cost_basis"),
                "id",
              ])
              .where("id", "=", id),
          )
          .execute(),
      );
    },

    spentToday(team) {
      return withTeam(team, (tx) => spentIn(tx));
    },
  };
}
