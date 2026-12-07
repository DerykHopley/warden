// Standing acceptances (Guard Local spec #562, story 3; #837; GLOSSARY.md): an Admin accepts one Device Rule on one
// kind of Device in a Laptop profile, with a reason and a review date. The table (0034_standing_acceptances) is
// append-only: setting one again adds a row, and the newest row for a profile, Rule and kind is the one in force while
// its review date is later than now. Setting one runs inside `Findings.acceptStanding`, which then accepts the
// Findings it covers, and reading the covers for a Device runs inside its report's Scan, a kind change
// (`Devices.setKind`) or a profile given (`giveProfile`), all in the caller's transaction; the Admin's listing is the
// store's own. Only the Findings module writes a Finding's Status (ADR 0005).
import type {
  DeviceKind,
  StandingAcceptance,
  StandingAcceptanceRule,
  StandingAcceptanceSetBody,
} from "@warden/contracts";
import { sql, type Generated, type Selectable, type Transaction } from "kysely";
import { isoDateTime, type StandingCover, type StandingSet } from "../../findings/index.ts";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";
import type { Device, DeviceTables } from "./devices.ts";
import { profileExists, type LaptopProfileTables } from "./laptop-profiles.ts";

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

type Row = Pick<
  Selectable<StandingAcceptanceTables["standing_acceptances"]>,
  (typeof COLUMNS)[number]
>;

const toAcceptance = (row: Row): StandingAcceptance => ({
  id: row.id,
  laptopProfileId: row.laptop_profile_id,
  ruleId: row.rule_id,
  deviceKind: row.device_kind,
  reason: row.reason,
  reviewAt: isoDateTime(row.review_at),
  setBy: row.set_by,
  setAt: isoDateTime(row.set_at),
});

const tables = (tx: Transaction<Database>) =>
  tx.$extendTables<StandingAcceptanceTables & LaptopProfileTables & DeviceTables>();

/**
 * What setting a Standing acceptance answers: the row with what `Findings.acceptStanding` then accepts, or
 * `no_such_profile` for a profile the Team doesn't have, with nothing written.
 */
export type StandingAcceptanceAdded =
  | { kind: "set"; acceptance: StandingAcceptance; standing: StandingSet }
  | { kind: "no_such_profile" };

/**
 * Adds a Standing acceptance to the profile `profileId` (a UUID) of the Team `tx` runs as, set by `by`, and answers it
 * with its cover (each Device in the Team of its kind whose person holds the profile now) and the earlier acceptances
 * of the same profile, Rule and kind it renews. `team` is the Team `tx` runs as.
 */
export async function addStandingAcceptance(
  tx: Transaction<Database>,
  team: string,
  profileId: string,
  input: StandingAcceptanceSetBody,
  by: string,
): Promise<StandingAcceptanceAdded> {
  if (!(await profileExists(tx, profileId, { lock: true }))) return { kind: "no_such_profile" };

  const db = tables(tx);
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

  // Locked `for share` until the set ends, so a kind change (which locks its Device `for update`) takes turns with it
  // (#887): the cover holds the Devices of the kind they have now, and a kind change after re-stands them.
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
    .forShare("devices")
    .execute();

  const earlier = await db
    .selectFrom("standing_acceptances")
    .select("id")
    .where("laptop_profile_id", "=", profileId)
    .where("rule_id", "=", input.ruleId)
    .where("device_kind", "=", input.deviceKind)
    .where("id", "!=", row.id)
    .execute();

  const acceptance = toAcceptance(row);
  return {
    kind: "set",
    acceptance,
    standing: {
      cover: coverOf(
        acceptance,
        devices.map(({ id }) => id),
      ),
      renews: earlier.map(({ id }) => id),
    },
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

/** The Admin's listing of the Team's Standing acceptances. */
export interface StandingAcceptances {
  /**
   * The Team's Standing acceptances as Setup lists them: for each profile, the newest per Rule and kind, past review
   * dates included, ordered by profile, Rule and kind.
   */
  list(team: string): Promise<StandingAcceptance[]>;
}

export function createStandingAcceptances({
  withTeam,
}: {
  withTeam: WithTeam;
}): StandingAcceptances {
  return {
    list: (team) => withTeam(team, async (tx) => (await newest(tx).execute()).map(toAcceptance)),
  };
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
