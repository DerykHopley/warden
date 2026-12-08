// Writing changes to Findings outside a reconcile (ADR 0005: only the Findings module writes a Status): each Finding as
// it is now, then one history row per change, naming who made it. A person's decision, the daily expiry and a Standing
// acceptance set all write this way, inside the caller's `withTeam` transaction under the Team's Findings lock.
import type { Finding } from "@warden/contracts";
import type { Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { writtenAt } from "./reconcile.ts";
import { toRow } from "./rows.ts";

/** One Finding's change: as it was, as it is now, and the history row's reason. */
export interface StatusChange {
  before: Finding;
  after: Finding;
  reason: string;
}

/** Who made a set of changes, as each history row names them; a person's row may name a Proposal or an acceptance. */
export type ChangeActor =
  | { actor_kind: "job"; actor_id: string }
  | {
      actor_kind: "person";
      actor_id: string;
      proposal_id?: string | null;
      standing_acceptance_id?: string | null;
    };

/** Writes each Finding as it is now, without a history row: for a change that isn't to its Status or Severity. */
export async function updateFindings(
  tx: Transaction<Database>,
  findings: readonly Finding[],
): Promise<void> {
  for (const finding of findings) {
    const { team_id, id, ...fields } = toRow(finding);
    await tx
      .updateTable("findings")
      .set(fields)
      .where("team_id", "=", team_id)
      .where("id", "=", id)
      .execute();
  }
}

/** Writes each change's Finding as it is now, in order, then its history row, each naming `actor`. */
export async function writeChanges(
  tx: Transaction<Database>,
  team: string,
  changes: readonly StatusChange[],
  actor: ChangeActor,
): Promise<void> {
  if (changes.length === 0) return;
  await updateFindings(
    tx,
    changes.map((change) => change.after),
  );
  await tx
    .insertInto("finding_history")
    .values(
      changes.map(({ before, after, reason }) => ({
        team_id: team,
        finding_id: after.id,
        at: writtenAt,
        status_before: before.status,
        status_after: after.status,
        severity_before: before.severity,
        severity_after: after.severity,
        ...actor,
        reason,
      })),
    )
    .execute();
}
