// A Team's Laptop profiles (Guard Local spec #562, story 1; #807), one row each in `laptop_profiles` (0031). Every
// call runs inside `withTeam`, never across Teams (ADR 0006). The Application key is sealed with the server's
// profile secrets key before it's stored (profile-secrets.ts), and nothing here hands it back: a Laptop profile as
// this store answers it has no Application key. With no profile secrets key, a create or an edit with an Application
// key to seal is refused; one with none (a profile with no Langfuse, or an edit keeping the stored key) is taken, and
// the list still answers.
import { randomUUID } from "node:crypto";
import {
  LAPTOP_PROFILES_MAX,
  type LaptopProfile,
  type LaptopProfileAgent,
  type LaptopProfileAssignment,
  type LaptopProfileCreateBody,
  type LaptopProfileEditBody,
  type LaptopProfileMode,
} from "@warden/contracts";
import { sql, type Generated, type RawBuilder, type Transaction } from "kysely";
import { z } from "zod";
import { isPgError } from "../../database.ts";
import type { DeviceFindingsChange, DeviceReStand } from "../../findings/index.ts";
import type { GiveInvitedProfile, HoldsLaptopProfile } from "../../members.ts";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";
import type { DeviceTables } from "./devices.ts";
import { sealApplicationKey } from "./profile-secrets.ts";
import { standingCoversFor } from "./standing-acceptances.ts";

/**
 * Guard's Laptop profiles tables, added to `withTeam`'s transaction with `$extendTables`, so `schema.ts` stays as it is:
 * the profiles (0031), and who has which (0032).
 */
export type LaptopProfileTables = {
  laptop_profile_assignments: {
    team_id: string;
    user_id: string;
    laptop_profile_id: string;
    given_by: string;
    given_at: Generated<Date>;
  };
  laptop_profiles: {
    team_id: string;
    id: string;
    name: string;
    agents: LaptopProfileAgent[];
    mode: LaptopProfileMode;
    allowed_orgs: string[];
    /** Null for a profile with no Langfuse, whose key is null too (0039: both or neither). */
    langfuse_host: string | null;
    /** The Application key pair, sealed: IV, auth tag, ciphertext. Null with the host. */
    application_key: Buffer | null;
    created_by: string;
    created_at: Generated<Date>;
    updated_by: string;
    updated_at: Generated<Date>;
  };
};

/** 0031_laptop_profiles' unique index on a profile's name in its Team, whatever its case. */
const NAME_KEY = "laptop_profiles_team_name_key";

/** 0039_laptop_profile_optional_langfuse's check: a Langfuse host and an Application key, or neither. */
const BOTH_OR_NEITHER = "laptop_profiles_langfuse_both_or_neither";

/** 0032_laptop_profile_assignments' foreign keys: to the person's Role row, and to the profile. */
const MEMBER_KEY = "laptop_profile_assignments_member";
const PROFILE_KEY = "laptop_profile_assignments_profile";

/** Giving a person a profile: given, or refused as the person or the profile isn't in the Team. */
export type LaptopProfileGiven = "given" | "no_such_member" | "no_such_profile";

/**
 * An Admin's give (`giveProfile`): given, or, for a give only if none is held (#1247), refused as the person holds
 * another profile.
 */
export type LaptopProfileGive = "given" | "profile_held";

/** Taking a person's profile away: taken (or they had none), or refused as the person isn't in the Team. */
export type LaptopProfileTaken = "taken" | "no_such_member";

/**
 * A create: done, or refused. `application_key_needed` is half a Langfuse target from a caller past the body's schema,
 * refused by 0039's check as an edit's is (#1221). `not_set_up` is an Application key with no profile secrets key to
 * seal it.
 */
export type LaptopProfileCreated =
  | { kind: "created"; profile: LaptopProfile }
  | { kind: "name_taken" }
  | { kind: "too_many_profiles" }
  | { kind: "application_key_needed" }
  | { kind: "not_set_up" };

/**
 * An edit: done, or refused. `application_key_needed` is an edit giving a Langfuse host and no Application key to a
 * profile with no stored key to keep (#1221), or with another host than the stored one (#1670). `not_set_up` is a new
 * Application key with no profile secrets key to seal it.
 */
export type LaptopProfileEdited =
  | { kind: "edited"; profile: LaptopProfile }
  | { kind: "no_such_profile" }
  | { kind: "name_taken" }
  | { kind: "application_key_needed" }
  | { kind: "not_set_up" };

export interface LaptopProfiles {
  /** Every Laptop profile of the Team, oldest first, without its Application key. */
  list(team: string): Promise<LaptopProfile[]>;
  /** A new Laptop profile, made by `by`, unless the name is taken or the Team already holds 20. */
  create(team: string, input: LaptopProfileCreateBody, by: string): Promise<LaptopProfileCreated>;
  /**
   * Replaces a Laptop profile's fields; its Application key only when the input carries one, or drops it with a null
   * Langfuse host. An input with another host than the stored one and no key is refused (#1670).
   */
  edit(
    team: string,
    id: string,
    input: LaptopProfileEditBody,
    by: string,
  ): Promise<LaptopProfileEdited>;
  /** Who has which profile in the Team, by person. */
  assignments(team: string): Promise<LaptopProfileAssignment[]>;
  /**
   * Gives `userId` the profile `id`, by `by`, replacing any they have. It changes no Finding: the Admin's give goes
   * through `giveProfile`, which re-stands the person's Devices (#887); this one is for seeds and test setup.
   */
  give(team: string, userId: string, id: string, by: string): Promise<LaptopProfileGiven>;
  /** Whether `userId` has a profile in the Team. */
  has(team: string, userId: string): Promise<boolean>;
  /** Whether the Team has a profile with the id `id`. */
  exists(team: string, id: string): Promise<boolean>;
  /** `GiveInvitedProfile`, in the caller's transaction. */
  giveInvited: GiveInvitedProfile;
  /** `HoldsLaptopProfile` (`holdsProfile`), in the caller's transaction. */
  holdsLaptopProfile: HoldsLaptopProfile;
}

type Tx = Transaction<Database & LaptopProfileTables>;

const COLUMNS = ["id", "name", "agents", "mode", "allowed_orgs", "langfuse_host"] as const;

type ProfileRow = Pick<LaptopProfileTables["laptop_profiles"], (typeof COLUMNS)[number]>;

const toProfile = (row: ProfileRow): LaptopProfile => ({
  id: row.id,
  name: row.name,
  agents: row.agents,
  mode: row.mode,
  allowedOrgs: row.allowed_orgs,
  langfuseHost: row.langfuse_host,
});

/** `toProfile` the other way: a create's or an edit's fields as the row's columns, the Application key aside. */
const toColumns = (input: Omit<LaptopProfileEditBody, "applicationKey">) => ({
  name: input.name,
  agents: input.agents,
  mode: input.mode,
  allowed_orgs: input.allowedOrgs,
  langfuse_host: input.langfuseHost,
});

export function createLaptopProfiles({
  withTeam,
  profileSecretsKey,
}: {
  withTeam: WithTeam;
  /** WARDEN_PROFILE_SECRETS_KEY's 32 bytes, or undefined when this server has none. */
  profileSecretsKey: Buffer | undefined;
}): LaptopProfiles {
  /**
   * Runs `work` as the Team, answering `name_taken` when it trips the Team's name index, and `application_key_needed`
   * when it trips 0039's both-or-neither check.
   */
  async function withChecks<T>(
    team: string,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T | { kind: "name_taken" } | { kind: "application_key_needed" }> {
    try {
      return await withTeam(team, (tx) => work(tx.$extendTables<LaptopProfileTables>()));
    } catch (error) {
      if (isPgError(error, "23505") && error.constraint === NAME_KEY) return { kind: "name_taken" };
      if (isPgError(error, "23514") && error.constraint === BOTH_OR_NEITHER) {
        return { kind: "application_key_needed" };
      }
      throw error;
    }
  }

  return {
    async list(team) {
      const rows = await withTeam(team, (tx) =>
        tx
          .$extendTables<LaptopProfileTables>()
          .selectFrom("laptop_profiles")
          .select(COLUMNS)
          .orderBy("created_at")
          .orderBy("id")
          .execute(),
      );
      return rows.map(toProfile);
    },

    async create(team, { applicationKey, ...input }, by) {
      const id = randomUUID();
      // Only an Application key needs the profile secrets key: a profile with no Langfuse seals nothing (#1221).
      let sealed: Buffer | null = null;
      if (applicationKey !== undefined) {
        if (profileSecretsKey === undefined) return { kind: "not_set_up" };
        sealed = sealApplicationKey(profileSecretsKey, { team, profile: id }, applicationKey);
      }
      return withChecks(team, async (tx): Promise<LaptopProfileCreated> => {
        // One create at a time in the Team, so two at once can't both be its 20th.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`laptop_profiles:${team}`}, 0))`.execute(
          tx,
        );
        const { count } = await tx
          .selectFrom("laptop_profiles")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .executeTakeFirstOrThrow();
        // Dated by the insert, after the lock, not by the transaction's start (the columns' `now()`): the Team's
        // creates are then dated in the order they're made, which is the list's oldest first.
        const at = sql<Date>`statement_timestamp()`;
        if (Number(count) >= LAPTOP_PROFILES_MAX) return { kind: "too_many_profiles" };
        const row = await tx
          .insertInto("laptop_profiles")
          .values({
            team_id: team,
            id,
            ...toColumns(input),
            // The input's type takes both halves or neither; 0039's check refuses half from a caller that casts past it.
            application_key: sealed,
            created_by: by,
            created_at: at,
            updated_by: by,
            updated_at: at,
          })
          .returning(COLUMNS)
          .executeTakeFirstOrThrow();
        return { kind: "created", profile: toProfile(row) };
      });
    },

    async edit(team, id, { applicationKey, ...input }, by) {
      // Postgres finds the row whatever the id's case, and stores it in lower case: the key is sealed with the id as
      // stored, so it opens with the id every later read hands back.
      const profile = id.toLowerCase();
      // A null host drops the stored key with it. A host with no key keeps the stored one only while the host stays as
      // stored: a key meant for one Langfuse host never goes to another unless it's entered again (#1670). Otherwise
      // the key is set null, and the both-or-neither check refuses the edit, as it does when there's no key to keep,
      // so nothing is written (the body's schema refuses a key with a null host). Only a new key needs the profile
      // secrets key (#1221).
      let sealed: Buffer | null | RawBuilder<Buffer | null>;
      if (input.langfuseHost === null) sealed = null;
      else if (applicationKey !== undefined) {
        if (profileSecretsKey === undefined) return { kind: "not_set_up" };
        sealed = sealApplicationKey(profileSecretsKey, { team, profile }, applicationKey);
      } else {
        // The update's own read of the row, so an edit of the host committing meanwhile can't slip a key past it.
        sealed = sql<Buffer | null>`case when langfuse_host = ${input.langfuseHost} then application_key end`;
      }
      return withChecks(team, async (tx): Promise<LaptopProfileEdited> => {
        const row = await tx
          .updateTable("laptop_profiles")
          .set({
            ...toColumns(input),
            application_key: sealed,
            updated_by: by,
            updated_at: sql<Date>`now()`,
          })
          .where("id", "=", profile)
          .returning(COLUMNS)
          .executeTakeFirst();
        return row === undefined
          ? { kind: "no_such_profile" }
          : { kind: "edited", profile: toProfile(row) };
      });
    },

    async assignments(team) {
      const rows = await withTeam(team, (tx) =>
        tx
          .$extendTables<LaptopProfileTables>()
          .selectFrom("laptop_profile_assignments")
          .select(["user_id", "laptop_profile_id"])
          .orderBy("user_id")
          .execute(),
      );
      return rows.map((row) => ({ userId: row.user_id, laptopProfileId: row.laptop_profile_id }));
    },

    give: (team, userId, id, by) =>
      givenOrRefused(async () => {
        await withTeam(team, (tx) =>
          upsert(tx, { team, userId, laptopProfileId: id, givenBy: by }),
        );
        return "given" as const;
      }),

    has: (team, userId) => withTeam(team, (tx) => holdsProfile(tx, userId)),

    async exists(team, id) {
      if (!z.uuid().safeParse(id).success) return false;
      return withTeam(team, (tx) => profileExists(tx, id));
    },

    giveInvited,
    holdsLaptopProfile: holdsProfile,
  };
}

/**
 * A give run by `work`, answered as `work` answers, or refused as the person or the profile isn't in the Team. The
 * foreign keys are the check, so a person leaving or a profile going meanwhile can't slip past one; a refusal's
 * transaction is rolled back, so it writes nothing.
 */
export async function givenOrRefused<K extends string>(
  work: () => Promise<K>,
): Promise<K | Exclude<LaptopProfileGiven, "given">> {
  try {
    return await work();
  } catch (error) {
    if (isPgError(error, "23503") && error.constraint === MEMBER_KEY) return "no_such_member";
    if (isPgError(error, "23503") && error.constraint === PROFILE_KEY) return "no_such_profile";
    throw error;
  }
}

/**
 * Gives `userId` the Laptop profile `id` (a UUID) in `team`, the Team `tx` runs as, by `by` (an Admin), replacing any
 * they hold, for `Findings.deviceChange` to run under the Team's Findings lock (#887). Other Standing acceptances cover
 * their Devices now, so when the profile is another than the one they held, the answer carries a re-stand of each of
 * their Devices under the covers in force for it, `by` as a reopen's Actor. The profile they hold already changes no
 * Finding. A person or profile not in the Team throws the foreign key's error, for `givenOrRefused` to answer.
 *
 * With `onlyIfNoneHeld` (Setup's give, #1247), it gives only while they hold none: one they hold already is `given`
 * with nothing written, and another is refused, `profile_held`, with nothing written. Under the Findings lock, no other
 * Admin's give or take-away lands between the read and the write.
 */
export async function giveProfile(
  tx: Transaction<Database>,
  team: string,
  userId: string,
  id: string,
  by: string,
  { onlyIfNoneHeld = false }: { onlyIfNoneHeld?: boolean } = {},
): Promise<{ kind: LaptopProfileGive; change?: DeviceFindingsChange }> {
  const held = await tx
    .$extendTables<LaptopProfileTables>()
    .selectFrom("laptop_profile_assignments")
    .select("laptop_profile_id")
    .where("user_id", "=", userId)
    .executeTakeFirst();
  // Postgres finds the profile whatever the id's case, and stores it in lower case.
  const same = held?.laptop_profile_id === id.toLowerCase();
  if (onlyIfNoneHeld && held !== undefined) return { kind: same ? "given" : "profile_held" };
  await upsert(tx, { team, userId, laptopProfileId: id, givenBy: by });
  if (same) return { kind: "given" };
  const devices = await tx
    .$extendTables<DeviceTables>()
    .selectFrom("devices")
    .select(["id", "kind"])
    .where("user_id", "=", userId)
    .orderBy("id")
    .execute();
  const at = new Date();
  const restand: DeviceReStand[] = [];
  for (const device of devices) {
    restand.push({
      device: device.id,
      covers: await standingCoversFor(tx, { id: device.id, userId, kind: device.kind }, at),
      by,
      because: "its person was given another Laptop profile",
    });
  }
  return { kind: "given", change: { restand } };
}

/**
 * Takes `userId`'s Laptop profile away in the Team `tx` runs as, by `by` (an Admin), for `Findings.deviceChange` to
 * run under the Team's Findings lock (#886). Their Devices can't report without one (#870), so when an assignment was
 * deleted, the answer carries a close of the Findings on each of their Devices, `by` as its Actor. Nothing to take is
 * done already for a person in the Team, and closes nothing; no such person writes nothing.
 */
export async function takeAwayProfile(
  tx: Transaction<Database>,
  userId: string,
  by: string,
): Promise<{ kind: LaptopProfileTaken; change?: DeviceFindingsChange }> {
  const taken = await tx
    .$extendTables<LaptopProfileTables>()
    .deleteFrom("laptop_profile_assignments")
    .where("user_id", "=", userId)
    .executeTakeFirst();
  if (taken.numDeletedRows === 0n) {
    return { kind: (await inTeam(tx, userId)) ? "taken" : "no_such_member" };
  }
  const devices = await tx
    .$extendTables<DeviceTables>()
    .selectFrom("devices")
    .select("id")
    .where("user_id", "=", userId)
    .orderBy("id")
    .execute();
  const close = {
    devices: devices.map((row) => row.id),
    by,
    // Not the person's user id: the Device names whose it was, and a reason is free text docs/data.md doesn't list.
    because: "their Laptop profile was taken away",
  };
  return { kind: "taken", change: { close } };
}

/**
 * Whether `userId` is in the Team `tx` runs as. Their Role row is locked against the leave step's delete (`for key
 * share`) until `tx` ends.
 */
export async function inTeam(tx: Transaction<Database>, userId: string): Promise<boolean> {
  const row = await tx
    .selectFrom("team_members")
    .select("user_id")
    .where("user_id", "=", userId)
    .forKeyShare()
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Whether `userId` has a Laptop profile in the Team `tx` runs as. Their assignment is locked against a take-away (`for
 * key share`) until `tx` ends, so what the caller does on a yes is done while they still hold it; a take-away under way
 * is waited for, and then it's a no.
 */
export async function holdsProfile(tx: Transaction<Database>, userId: string): Promise<boolean> {
  const row = await tx
    .$extendTables<LaptopProfileTables>()
    .selectFrom("laptop_profile_assignments")
    .select("user_id")
    .where("user_id", "=", userId)
    .forKeyShare()
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * The allowed orgs (lower case) of the Laptop profile `userId` holds in the Team `tx` runs as, or undefined when they
 * hold none (#823). Their assignment is locked against a take-away (`for key share`) until `tx` ends, as
 * `holdsProfile` locks it.
 */
export async function allowedOrgsOf(
  tx: Transaction<Database>,
  userId: string,
): Promise<string[] | undefined> {
  const row = await tx
    .$extendTables<LaptopProfileTables>()
    .selectFrom("laptop_profile_assignments")
    .innerJoin(
      "laptop_profiles",
      "laptop_profiles.id",
      "laptop_profile_assignments.laptop_profile_id",
    )
    .select("laptop_profiles.allowed_orgs")
    .where("laptop_profile_assignments.user_id", "=", userId)
    .forKeyShare("laptop_profile_assignments")
    .executeTakeFirst();
  return row?.allowed_orgs;
}

/** A Laptop profile's Langfuse target as it's stored: its host, and its Application key still sealed under its id. */
export type SealedLangfuseTarget = { profileId: string; host: string; sealedKey: Buffer };

/**
 * The allowed orgs (lower case) and the Langfuse target, its key still sealed, of the Laptop profile `userId` holds in
 * the Team `tx` runs as, or undefined when they hold none (#1093). The target is null for a profile with no Langfuse
 * (#1221). One statement reads them all, so they are one
 * profile's as it stood at one moment: a person given another profile, or an Admin's edit of theirs, committing
 * meanwhile can't pair one profile's orgs with another's host or key. The assignment's `for key share` lock only
 * holds off a take-away; it doesn't stop either of those. Locked as `allowedOrgsOf` locks it.
 */
export async function profileWithLangfuseOf(
  tx: Transaction<Database>,
  userId: string,
): Promise<{ orgs: string[]; langfuse: SealedLangfuseTarget | null } | undefined> {
  const row = await tx
    .$extendTables<LaptopProfileTables>()
    .selectFrom("laptop_profile_assignments")
    .innerJoin(
      "laptop_profiles",
      "laptop_profiles.id",
      "laptop_profile_assignments.laptop_profile_id",
    )
    .select([
      "laptop_profiles.allowed_orgs",
      "laptop_profiles.id",
      "laptop_profiles.langfuse_host",
      "laptop_profiles.application_key",
    ])
    .where("laptop_profile_assignments.user_id", "=", userId)
    .forKeyShare("laptop_profile_assignments")
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const { langfuse_host: host, application_key: sealedKey } = row;
  return {
    orgs: row.allowed_orgs,
    // 0039's check holds both or neither; both are read so the type says so too.
    langfuse: host === null || sealedKey === null ? null : { profileId: row.id, host, sealedKey },
  };
}

/**
 * Whether the Team `tx` runs as has the profile `id` (a UUID). With `lock`, the profile is held against a delete (`for
 * key share`) until `tx` ends, so what the caller writes on a yes still names a profile.
 */
export async function profileExists(
  tx: Transaction<Database>,
  id: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<boolean> {
  const row = await tx
    .$extendTables<LaptopProfileTables>()
    .selectFrom("laptop_profiles")
    .select("id")
    .where("id", "=", id)
    .$if(lock, (query) => query.forKeyShare())
    .executeTakeFirst();
  return row !== undefined;
}

/** Gives the person the profile, replacing any they have; the foreign keys refuse a person or profile not in the Team. */
async function upsert(
  tx: Transaction<Database>,
  given: { team: string; userId: string; laptopProfileId: string; givenBy: string },
): Promise<void> {
  const values = {
    laptop_profile_id: given.laptopProfileId,
    given_by: given.givenBy,
    given_at: sql<Date>`now()`,
  };
  await tx
    .$extendTables<LaptopProfileTables>()
    .insertInto("laptop_profile_assignments")
    .values({ team_id: given.team, user_id: given.userId, ...values })
    .onConflict((conflict) => conflict.columns(["team_id", "user_id"]).doUpdateSet(values))
    .execute();
}

/**
 * `GiveInvitedProfile`. The profile is read first, as a refused foreign key would abort the join's transaction: a
 * profile deleted since the invitation (or metadata that names no profile) gives none, and the join goes on.
 */
export const giveInvited: GiveInvitedProfile = async (tx, invited) => {
  const id = z.uuid().safeParse(invited.laptopProfileId);
  if (!id.success || !(await profileExists(tx, id.data))) return "no_such_profile";
  await upsert(tx, { ...invited, laptopProfileId: id.data });
  return "given";
};
