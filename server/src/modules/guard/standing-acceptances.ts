// Standing acceptances (Guard Local spec #562, story 3; #837; GLOSSARY.md): an Admin accepts one Device Rule on one
// kind of Device in a Laptop profile, with a reason and a review date. The table (0031_standing_acceptances) is
// append-only: setting one again adds a row, and the newest row for a profile, Rule and kind is the one in force while
// its review date is later than now. These run in the caller's transaction: setting one inside
// `Findings.acceptStanding`, which then accepts the Open Findings it covers; reading the covers for a Device inside its
// report's Scan; listing them for the Admin. Only the Findings module writes a Finding's Status (ADR 0005).
import type {
  DeviceKind,
  StandingAcceptance,
  StandingAcceptanceRule,
  StandingAcceptanceSetBody,
} from "@warden/contracts";
import { sql, type Generated, type Transaction } from "kysely";
import type { StandingCover } from "../../findings/index.ts";
import type { Database } from "../../schema.ts";
import type { Device, DeviceTables } from "./devices.ts";
import type { LaptopProfileTables } from "./laptop-profiles.ts";

/** Guard's Standing acceptances table, added to `withTeam`'s transaction with `$extendTables`. */
export type StandingAcceptanceTables = {
  standing_acceptances: {
    team_id: string;
    id: Generated<string>;
    laptop_profile_id: string;
    rule_id: StandingAcceptanceRule;
    device_kind: DeviceKind;
    reason: string;
    review_at: Date;
    set_by: string;
    set_at: Generated<Date>;
  };
};

type Row = {
  id: string;
  laptop_profile_id: string;
  rule_id: StandingAcceptanceRule;
  device_kind: DeviceKind;
  reason: string;
  review_at: Date;
  set_by: string;
  set_at: Date;
};

const COLUMNS = [
  "id",
  "laptop_profile_id",
  "rule_id",
  "device_kind",
  "reason",
  "review_at",
  "set_by",
  "set_at",
] as const;

/** A date-time as the API answers one: whole seconds without `.000`. */
const dateTime = (date: Date) => date.toISOString().replace(/\.000Z$/, "Z");

const toAcceptance = (row: Row): StandingAcceptance => ({
  id: row.id,
  laptopProfileId: row.laptop_profile_id,
  ruleId: row.rule_id,
  deviceKind: row.device_kind,
  reason: row.reason,
  reviewAt: dateTime(row.review_at),
  setBy: row.set_by,
  setAt: dateTime(row.set_at),
});

/** Thrown by `addStandingAcceptance` for a profile the Team doesn't have, so the transaction writes nothing. */
export class NoSuchLaptopProfile extends Error {
  constructor(id: string) {
    super(`No Laptop profile ${id} in the Team`);
    this.name = "NoSuchLaptopProfile";
  }
}

const tables = (tx: Transaction<Database>) =>
  tx.$extendTables<StandingAcceptanceTables & LaptopProfileTables & DeviceTables>();

/**
 * Adds a Standing acceptance to the profile `profileId` (a UUID) of the Team `tx` runs as, set by `by`, and answers it
 * with its cover: each Device in the Team of its kind whose person holds the profile now. Throws
 * NoSuchLaptopProfile for a profile the Team doesn't have. `team` is the Team `tx` runs as.
 */
export async function addStandingAcceptance(
  tx: Transaction<Database>,
  team: string,
  profileId: string,
  input: StandingAcceptanceSetBody,
  by: string,
): Promise<{ acceptance: StandingAcceptance; cover: StandingCover }> {
  const db = tables(tx);
  const profile = await db
    .selectFrom("laptop_profiles")
    .select("id")
    .where("id", "=", profileId)
    // Held against a delete until the transaction ends.
    .forKeyShare()
    .executeTakeFirst();
  if (profile === undefined) throw new NoSuchLaptopProfile(profileId);

  const row = await db
    .insertInto("standing_acceptances")
    .values({
      team_id: team,
      laptop_profile_id: profileId,
      rule_id: input.ruleId,
      device_kind: input.deviceKind,
      reason: input.reason,
      review_at: new Date(input.reviewAt),
      set_by: by,
      // The time of the write, not the transaction's start: a row set later in the same transaction is newer.
      set_at: sql<Date>`clock_timestamp()`,
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();

  const devices = await db
    .selectFrom("devices")
    .innerJoin(
      "laptop_profile_assignments",
      "laptop_profile_assignments.user_id",
      "devices.user_id",
    )
    .select("devices.id")
    .where("laptop_profile_assignments.laptop_profile_id", "=", profileId)
    .where("devices.kind", "=", input.deviceKind)
    .orderBy("devices.id")
    .execute();

  const acceptance = toAcceptance(row);
  return {
    acceptance,
    cover: coverOf(
      acceptance,
      devices.map(({ id }) => id),
    ),
  };
}

const coverOf = (acceptance: StandingAcceptance, deviceIds: readonly string[]): StandingCover => ({
  acceptanceId: acceptance.id,
  ruleId: acceptance.ruleId,
  assets: deviceIds.map((ref) => ({ kind: "device", ref })),
  by: acceptance.setBy,
  reason: acceptance.reason,
  until: acceptance.reviewAt,
});

/** The newest row per profile, Rule and kind of the Team `tx` runs as, past review dates included. */
function newest(tx: Transaction<Database>) {
  return tables(tx)
    .selectFrom("standing_acceptances")
    .select(COLUMNS)
    .distinctOn(["laptop_profile_id", "rule_id", "device_kind"])
    .orderBy("laptop_profile_id")
    .orderBy("rule_id")
    .orderBy("device_kind")
    .orderBy("set_at", "desc")
    .orderBy("id", "desc");
}

/**
 * The Team's Standing acceptances as Setup lists them: for each profile, the newest per Rule and kind, past review
 * dates included, ordered by profile, Rule and kind.
 */
export async function standingAcceptancesOf(
  tx: Transaction<Database>,
): Promise<StandingAcceptance[]> {
  return (await newest(tx).execute()).map(toAcceptance);
}

/**
 * The covers in force for `device` at `at`: of the newest Standing acceptance per Rule for its person's profile and its
 * kind, those whose review date is later than `at`, each covering only this Device. None when its person holds no
 * profile.
 */
export async function standingCoversFor(
  tx: Transaction<Database>,
  device: Pick<Device, "id" | "userId" | "kind">,
  at: Date,
): Promise<StandingCover[]> {
  const rows = await newest(tx)
    .where(
      "laptop_profile_id",
      "=",
      tables(tx)
        .selectFrom("laptop_profile_assignments")
        .select("laptop_profile_id")
        .where("user_id", "=", device.userId),
    )
    .where("device_kind", "=", device.kind)
    .execute();
  return rows
    .filter((row) => row.review_at > at)
    .map((row) => coverOf(toAcceptance(row), [device.id]));
}
