// The daily expiry (glossary: Accepted; ADR 0009): every Accepted Finding whose `accepted_until` is at or before `now`
// reopens, whether or not a Scan sees it, with a history row naming the Job. Runs inside the caller's `withTeam`
// transaction, under the Team's Findings lock, so it waits for a reconcile or a decision rather than racing it.
import type { Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { notAccepted } from "./decisions.ts";
import { lockTeamFindings, setTransactionLimits, type TransactionLimits } from "./reconcile.ts";
import { fromRow, isoDateTime } from "./rows.ts";
import { writeChanges } from "./status-changes.ts";

/** The history rows' actor id: the Job that reopened the Finding. */
export const DAILY_EXPIRY = "daily-expiry";

/** How long one Team's expiry may wait for its lock, and for any one statement, before it fails. */
export type ExpiryLimits = TransactionLimits;

/**
 * Reopens the Team's expired acceptances as of `now`, and returns their ids. A merged Finding is left alone. A Team
 * stuck behind its lock fails after `lockTimeoutMs`, and a slow statement after `statementTimeoutMs` (30 s and 60 s
 * unless given), both for this transaction only, so the Job logs it and goes on to the next Team.
 */
export async function applyExpiry(
  tx: Transaction<Database>,
  team: string,
  now: Date,
  limits: ExpiryLimits = {},
): Promise<string[]> {
  await setTransactionLimits(tx, limits);
  await lockTeamFindings(tx, team);
  const expired = (
    await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("status", "=", "accepted")
      .where("accepted_until", "<=", now)
      .where("moved_to", "is", null)
      .orderBy("id")
      .execute()
  ).map(fromRow);
  await writeChanges(
    tx,
    team,
    expired.map((finding) => ({
      before: finding,
      after: { ...finding, status: "open", ...notAccepted },
      reason: `The acceptance expired at ${finding.accepted_until}; the daily Job reopened it at ${isoDateTime(now)}`,
    })),
    { actor_kind: "job", actor_id: DAILY_EXPIRY },
  );
  return expired.map((finding) => finding.id);
}
