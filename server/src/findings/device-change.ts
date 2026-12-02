// A change to a Device that no later report can undo (Guard Local spec #562, story 8; #886): the Device replaced by a
// later login, or its person's Laptop profile taken away. A Device's Findings are otherwise decided only by its reports
// (ADR 0005), so each Open or Accepted one is closed here: Fixed, with the person whose action it was as its Actor and
// a reason naming the Device and the cause. A False positive or a Fixed one, or one merged into another, is left as it
// is. A closed Finding comes back as any Fixed one does, when a later report sees it. Runs inside the caller's
// `withTeam` transaction, under the Team's Findings lock.
import type { Finding } from "@warden/contracts";
import { sql, type Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { fromRow } from "./rows.ts";
import { updateFindings, writeChanges } from "./status-changes.ts";

/** Devices no later report can reach: their Findings close. */
export interface DeviceClose {
  /** The Devices' ids: the refs of their `device` Assets. */
  devices: readonly string[];
  /** The person whose action it was: each history row's Actor. */
  by: string;
  /** Why no later report can reach a Device, as the history row says it after naming the Device. */
  because: string;
}

/** What a change to Devices does to their Findings: so far, the close. */
export interface DeviceFindingsChange {
  close?: DeviceClose;
}

/**
 * How a close's history reason ends. The Overview's Fix rate reads it to leave a closed Finding out: nothing fixed it.
 */
export const CLOSE_REASON_END = ", so no later report can fix it";

/** The history row's reason for a Finding on `device` that a close Fixed. */
export const closeReason = (device: string, because: string) =>
  `Device ${device}: ${because}${CLOSE_REASON_END}`;

/** Applies `change` to the Team's Findings, as the header says, and returns the ids of those it changed, by id. */
export async function applyDeviceChange(
  tx: Transaction<Database>,
  team: string,
  { close }: DeviceFindingsChange,
): Promise<string[]> {
  if (close === undefined || close.devices.length === 0) return [];
  const closing = (
    await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("asset_kind", "=", "device")
      .where("asset_ref", "in", close.devices)
      .where("status", "in", ["open", "accepted"])
      .where("moved_to", "is", null)
      .orderBy("id")
      .execute()
  ).map(fromRow);

  await writeChanges(
    tx,
    team,
    closing.map((finding: Finding) => ({
      before: finding,
      after: {
        ...finding,
        status: "fixed",
        accepted_reason: null,
        accepted_until: null,
        unconfirmed_fix: null,
      },
      reason: closeReason(finding.asset.ref, close.because),
    })),
    { actor_kind: "person", actor_id: close.by },
  );

  // A closed Finding is Fixed now: no other Finding's Unconfirmed fix may still offer it, as after a merge.
  const closed = closing.map((finding) => finding.id);
  if (closed.length > 0) {
    const offering = await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("id", "not in", closed)
      .where(sql<boolean>`unconfirmed_fix -> 'candidates' ?| ${sql.val(closed)}::text[]`)
      .execute();
    await updateFindings(
      tx,
      offering.map(fromRow).map((other) => {
        const rest = other.unconfirmed_fix!.candidates.filter((c) => !closed.includes(c));
        return { ...other, unconfirmed_fix: rest.length > 0 ? { candidates: rest } : null };
      }),
    );
  }
  return closed;
}
