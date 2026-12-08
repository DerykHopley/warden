// A Standing acceptance set (Guard Local spec #562, story 3; #837): each Open Finding under its Rule on one of its
// Assets becomes Accepted until its review date, with the Admin who set it as its Actor and a history row naming it.
// Set again, it moves the Findings an earlier one of the same profile, Rule and kind accepted to its own reason and
// date. A Finding a person reopened stays Open (but not one a Device's kind or profile change reopened, whose history
// row names the Standing acceptance it came out of: a later set accepts it), and one a Lead Accepted keeps their
// reason and date; a False positive or a Fixed one is left as it is (a Fixed one is Accepted when a Scan sees it
// again, through the Scan's cover). Runs inside the caller's `withTeam` transaction, under the Team's Findings lock.
import type { Finding } from "@warden/contracts";
import type { Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { acceptedUnder, standingReason, type StandingCover } from "./reconcile.ts";
import { fromRow } from "./rows.ts";
import { writeChanges } from "./status-changes.ts";

/**
 * A Standing acceptance just set: its cover, and the earlier acceptances of the same profile, Rule and kind, whose
 * Findings it takes over.
 */
export interface StandingSet {
  cover: StandingCover;
  renews: readonly string[];
}

/** A Finding's newest history row that isn't a run's Severity change: the one that set its Status as it is now. */
export interface StatusSetBy {
  actor_kind: string;
  status_before: string | null;
  status_after: string;
  standing_acceptance_id: string | null;
}

/**
 * Whether `row` is a person's reopen (a Lead's reopen decision): then a Standing acceptance leaves the Finding Open. A
 * reopen that names a Standing acceptance is a Device change's (#887), out of the acceptance that no longer covers it:
 * not a Lead's.
 */
export const reopenedByPerson = (row: StatusSetBy | undefined) =>
  row?.actor_kind === "person" &&
  row.status_after === "open" &&
  (row.status_before === "accepted" || row.status_before === "false_positive") &&
  row.standing_acceptance_id === null;

/** The row that set each of `findings`' Status as it is now, by Finding id. */
export async function statusSetBy(
  tx: Transaction<Database>,
  team: string,
  findings: readonly string[],
): Promise<Map<string, StatusSetBy>> {
  if (findings.length === 0) return new Map();
  return new Map(
    (
      await tx
        .selectFrom("finding_history")
        .select([
          "finding_id",
          "actor_kind",
          "status_before",
          "status_after",
          "standing_acceptance_id",
        ])
        .distinctOn("finding_id")
        .where("team_id", "=", team)
        .where("finding_id", "in", findings)
        // A Scan's Severity change leaves the Status as the row before it set it.
        .where((eb) =>
          eb.not(
            eb.and([
              eb("actor_kind", "in", ["scan", "spot_run"]),
              eb("status_before", "is not distinct from", eb.ref("status_after")),
            ]),
          ),
        )
        .orderBy("finding_id")
        .orderBy("id", "desc")
        .execute()
    ).map((row) => [row.finding_id, row]),
  );
}

/** Accepts the Team's Findings `set` covers, as the header says, and returns their ids, ordered by id. */
export async function applyStanding(
  tx: Transaction<Database>,
  team: string,
  { cover, renews }: StandingSet,
): Promise<string[]> {
  if (cover.assets.length === 0) return [];
  const candidates = (
    await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("status", "in", ["open", "accepted"])
      .where("rule_id", "=", cover.ruleId)
      .where("moved_to", "is", null)
      .where((eb) =>
        eb.or(
          cover.assets.map((asset) =>
            eb.and([eb("asset_kind", "=", asset.kind), eb("asset_ref", "=", asset.ref)]),
          ),
        ),
      )
      .orderBy("id")
      .execute()
  ).map(fromRow);
  if (candidates.length === 0) return [];

  const setBy = await statusSetBy(
    tx,
    team,
    candidates.map((finding) => finding.id),
  );
  const renewed = new Set(renews);
  const covered = candidates.filter((finding: Finding) => {
    const row = setBy.get(finding.id);
    if (finding.status === "open") return !reopenedByPerson(row);
    // Accepted: only when an earlier Standing acceptance of the same profile, Rule and kind accepted it.
    return row?.standing_acceptance_id != null && renewed.has(row.standing_acceptance_id);
  });

  await writeChanges(
    tx,
    team,
    covered.map((finding) => ({
      before: finding,
      after: { ...finding, ...acceptedUnder(cover) },
      reason: standingReason(cover),
    })),
    { actor_kind: "person", actor_id: cover.by, standing_acceptance_id: cover.acceptanceId },
  );
  return covered.map((finding) => finding.id);
}
