// A change to a Device that no later report can undo (Guard Local spec #562, story 8; #886, #887). A Device's Findings
// are otherwise decided only by its reports (ADR 0005), so the change applies here, in two ways:
// - A close: the Device replaced by a later login, or its person's Laptop profile taken away. Each Open or Accepted
//   Finding on it is Fixed, with the person whose action it was as its Actor and a reason naming the Device and the
//   cause. A closed Finding comes back as any Fixed one does, when a later report sees it.
// - A re-stand: its kind changed, or its person given another Laptop profile, so other Standing acceptances cover it.
//   Each Finding a Standing acceptance accepted moves to the cover in force for its Rule, as a renewal does, or reopens
//   with none, naming the acceptance it came out of; each Open one is accepted under the cover for its Rule, unless a
//   person reopened it.
// A False positive or a Fixed one, one a Lead accepted, or one merged into another, is left as it is. Runs inside the
// caller's `withTeam` transaction, under the Team's Findings lock.
import type { Finding } from "@warden/contracts";
import { sql, type Transaction } from "kysely";
import type { Database } from "../schema.ts";
import { acceptedUnder, standingReason, type StandingCover } from "./reconcile.ts";
import { fromRow } from "./rows.ts";
import { reopenedByPerson, statusSetBy } from "./standing.ts";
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

/** A Device now under other Standing acceptances: its Findings are stood again under them. */
export interface DeviceReStand {
  /** The Device's id: the ref of its `device` Asset. */
  device: string;
  /** The covers in force for the Device now, as the Guard module reads them at the change's time. */
  covers: readonly StandingCover[];
  /** The person whose action it was: a reopen's Actor. */
  by: string;
  /** Why other acceptances cover the Device, as a reopen's history row says it after naming the Device. */
  because: string;
}

/** What a change to Devices does to their Findings: a close, and a re-stand of each Device in `restand`. */
export interface DeviceFindingsChange {
  close?: DeviceClose;
  restand?: readonly DeviceReStand[];
}

/** The history row's reason for a Finding on `device` a re-stand reopened, out of the Standing acceptance `from`. */
export const uncoveredReason = (device: string, because: string, from: string) =>
  `Device ${device}: ${because}, so Standing acceptance ${from} no longer covers it`;

/**
 * How a close's history reason ends. The Overview's Fix rate reads it to leave a closed Finding out: nothing fixed it.
 */
export const CLOSE_REASON_END = ", so no later report can fix it";

/** The history row's reason for a Finding on `device` that a close Fixed. */
export const closeReason = (device: string, because: string) =>
  `Device ${device}: ${because}${CLOSE_REASON_END}`;

/** Applies `change` to the Team's Findings, as the header says, and returns the ids of those it changed. */
export async function applyDeviceChange(
  tx: Transaction<Database>,
  team: string,
  { close, restand = [] }: DeviceFindingsChange,
): Promise<string[]> {
  const closed = close === undefined ? [] : await applyClose(tx, team, close);
  const stood: string[] = [];
  for (const device of restand) stood.push(...(await applyReStand(tx, team, device)));
  return [...closed, ...stood];
}

/** Stands the Findings on one Device again under the covers in force for it now, and returns their ids, by id. */
async function applyReStand(
  tx: Transaction<Database>,
  team: string,
  { device, covers, by, because }: DeviceReStand,
): Promise<string[]> {
  const candidates = (
    await tx
      .selectFrom("findings")
      .selectAll()
      .where("team_id", "=", team)
      .where("asset_kind", "=", "device")
      .where("asset_ref", "=", device)
      .where("status", "in", ["open", "accepted"])
      .where("moved_to", "is", null)
      .orderBy("id")
      .execute()
  ).map(fromRow);
  const setBy = await statusSetBy(
    tx,
    team,
    candidates.map((finding) => finding.id),
  );
  const coverOf = new Map(covers.map((cover) => [cover.ruleId, cover]));

  const changed: string[] = [];
  for (const finding of candidates) {
    const row = setBy.get(finding.id);
    const cover = coverOf.get(finding.rule_id);
    const from = row?.standing_acceptance_id ?? null;
    if (finding.status === "accepted") {
      // A Lead's acceptance names no Standing acceptance: it stays.
      if (from === null || cover?.acceptanceId === from) continue;
      if (cover === undefined) {
        await writeChanges(
          tx,
          team,
          [
            {
              before: finding,
              after: { ...finding, status: "open", accepted_reason: null, accepted_until: null },
              reason: uncoveredReason(device, because, from),
            },
          ],
          { actor_kind: "person", actor_id: by, standing_acceptance_id: from },
        );
        changed.push(finding.id);
        continue;
      }
    } else if (cover === undefined || reopenedByPerson(row)) continue;
    await writeChanges(
      tx,
      team,
      [
        {
          before: finding,
          after: { ...finding, ...acceptedUnder(cover) },
          reason: standingReason(cover),
        },
      ],
      { actor_kind: "person", actor_id: cover.by, standing_acceptance_id: cover.acceptanceId },
    );
    changed.push(finding.id);
  }
  return changed;
}

/** Closes the Findings on `close`'s Devices, as the header says, and returns their ids, by id. */
async function applyClose(
  tx: Transaction<Database>,
  team: string,
  close: DeviceClose,
): Promise<string[]> {
  if (close.devices.length === 0) return [];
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
