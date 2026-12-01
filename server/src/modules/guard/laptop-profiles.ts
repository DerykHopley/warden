// A Team's Laptop profiles (Guard Local spec #562, story 1; #807), one row each in `laptop_profiles` (0028). Every
// call runs inside `withTeam`, never across Teams (ADR 0006). The Application key is sealed with the server's
// profile secrets key before it's stored (profile-secrets.ts), and nothing here hands it back: a Laptop profile as
// this store answers it has no Application key. With no profile secrets key, creates and edits are refused, and the
// list still answers.
import { randomUUID } from "node:crypto";
import {
  LAPTOP_PROFILES_MAX,
  type LaptopProfile,
  type LaptopProfileAgent,
  type LaptopProfileCreateBody,
  type LaptopProfileEditBody,
  type LaptopProfileMode,
} from "@warden/contracts";
import { sql, type Generated, type Transaction } from "kysely";
import { isPgError } from "../../database.ts";
import type { Database } from "../../schema.ts";
import type { WithTeam } from "../../with-team.ts";
import { sealApplicationKey } from "./profile-secrets.ts";

/** Guard's Laptop profiles table, added to `withTeam`'s transaction with `$extendTables`, so `schema.ts` stays as it is. */
export type LaptopProfileTables = {
  laptop_profiles: {
    team_id: string;
    id: string;
    name: string;
    agents: LaptopProfileAgent[];
    mode: LaptopProfileMode;
    allowed_orgs: string[];
    langfuse_host: string;
    /** The Application key pair, sealed: IV, auth tag, ciphertext. */
    application_key: Buffer;
    created_by: string;
    created_at: Generated<Date>;
    updated_by: string;
    updated_at: Generated<Date>;
  };
};

/** 0028_laptop_profiles' unique index on a profile's name in its Team, whatever its case. */
const NAME_KEY = "laptop_profiles_team_name_key";

export type LaptopProfileCreated =
  | { kind: "created"; profile: LaptopProfile }
  | { kind: "name_taken" }
  | { kind: "too_many_profiles" }
  | { kind: "not_set_up" };

export type LaptopProfileEdited =
  | { kind: "edited"; profile: LaptopProfile }
  | { kind: "no_such_profile" }
  | { kind: "name_taken" }
  | { kind: "not_set_up" };

export interface LaptopProfiles {
  /** Every Laptop profile of the Team, oldest first, without its Application key. */
  list(team: string): Promise<LaptopProfile[]>;
  /** A new Laptop profile, made by `by`, unless the name is taken or the Team already holds 20. */
  create(team: string, input: LaptopProfileCreateBody, by: string): Promise<LaptopProfileCreated>;
  /** Replaces a Laptop profile's fields; its Application key only when the input carries one. */
  edit(
    team: string,
    id: string,
    input: LaptopProfileEditBody,
    by: string,
  ): Promise<LaptopProfileEdited>;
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

export function createLaptopProfiles({
  withTeam,
  profileSecretsKey,
}: {
  withTeam: WithTeam;
  /** WARDEN_PROFILE_SECRETS_KEY's 32 bytes, or undefined when this server has none. */
  profileSecretsKey: Buffer | undefined;
}): LaptopProfiles {
  /** Runs `work` as the Team, answering `name_taken` when it trips the Team's name index. */
  async function withNameCheck<T>(
    team: string,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T | { kind: "name_taken" }> {
    try {
      return await withTeam(team, (tx) => work(tx.$extendTables<LaptopProfileTables>()));
    } catch (error) {
      if (isPgError(error, "23505") && error.constraint === NAME_KEY) return { kind: "name_taken" };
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
      if (profileSecretsKey === undefined) return { kind: "not_set_up" };
      const key = profileSecretsKey;
      return withNameCheck(team, async (tx): Promise<LaptopProfileCreated> => {
        // One create at a time in the Team, so two at once can't both be its 20th.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`laptop_profiles:${team}`}, 0))`.execute(
          tx,
        );
        const { count } = await tx
          .selectFrom("laptop_profiles")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .executeTakeFirstOrThrow();
        if (Number(count) >= LAPTOP_PROFILES_MAX) return { kind: "too_many_profiles" };
        const id = randomUUID();
        const row = await tx
          .insertInto("laptop_profiles")
          .values({
            team_id: team,
            id,
            name: input.name,
            agents: input.agents,
            mode: input.mode,
            allowed_orgs: input.allowedOrgs,
            langfuse_host: input.langfuseHost,
            application_key: sealApplicationKey(key, { team, profile: id }, applicationKey),
            created_by: by,
            updated_by: by,
          })
          .returning(COLUMNS)
          .executeTakeFirstOrThrow();
        return { kind: "created", profile: toProfile(row) };
      });
    },

    async edit(team, id, { applicationKey, ...input }, by) {
      if (profileSecretsKey === undefined) return { kind: "not_set_up" };
      const key = profileSecretsKey;
      return withNameCheck(team, async (tx): Promise<LaptopProfileEdited> => {
        const row = await tx
          .updateTable("laptop_profiles")
          .set({
            name: input.name,
            agents: input.agents,
            mode: input.mode,
            allowed_orgs: input.allowedOrgs,
            langfuse_host: input.langfuseHost,
            ...(applicationKey === undefined
              ? {}
              : {
                  application_key: sealApplicationKey(key, { team, profile: id }, applicationKey),
                }),
            updated_by: by,
            updated_at: sql<Date>`now()`,
          })
          .where("id", "=", id)
          .returning(COLUMNS)
          .executeTakeFirst();
        return row === undefined
          ? { kind: "no_such_profile" }
          : { kind: "edited", profile: toProfile(row) };
      });
    },
  };
}
