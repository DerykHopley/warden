// A Standing acceptance set (Guard Local spec #562, story 3; #837): each Open Finding under its Rule on one of its
// Assets becomes Accepted until its review date, with the Admin who set it as its Actor and a history row naming it.
// A Finding a Lead already Accepted keeps their reason and date; a False positive or a Fixed one is left as it is
// (a Fixed one is Accepted when a Scan sees it again, through the Scan's cover). Runs inside the caller's `withTeam`
// transaction, under the Team's Findings lock.
import type { Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { acceptedUnder, standingReason, writtenAt, type StandingCover } from "./reconcile.ts";
import { fromRow, toRow } from "./rows.ts";

/** Accepts the Team's Open Findings `cover` covers, and returns their ids, ordered by id. */
export async function applyStanding(
  tx: Transaction<Database>,
  team: string,
  cover: StandingCover,
): Promise<string[]> {
  if (cover.assets.length === 0) return [];
  const covered = (
    await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("status", "=", "open")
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
  if (covered.length === 0) return [];

  for (const finding of covered) {
    const { team_id, id, ...fields } = toRow({ ...finding, ...acceptedUnder(cover) });
    await tx
      .updateTable("findings")
      .set(fields)
      .where("team_id", "=", team_id)
      .where("id", "=", id)
      .execute();
  }
  await tx
    .insertInto("finding_history")
    .values(
      covered.map((finding) => ({
        team_id: team,
        finding_id: finding.id,
        at: writtenAt,
        status_before: finding.status,
        status_after: "accepted" as const,
        severity_before: finding.severity,
        severity_after: finding.severity,
        actor_kind: "person" as const,
        actor_id: cover.by,
        reason: standingReason(cover),
        standing_acceptance_id: cover.acceptanceId,
      })),
    )
    .execute();
  return covered.map((finding) => finding.id);
}
