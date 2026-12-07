// Live's database, upgraded to the shipped migrations (#1006). The runner refuses a database whose run migrations
// aren't the first ones in file-name order, so a migration added on a branch that sorts below one live has already
// run stops the release's migration job. Live's set is named here, file by file, as main shipped it: a name cut-off
// would also take in any file added since that sorts below it, which is the case this test is for.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/migrate.ts";
import { sealApplicationKey } from "../src/modules/guard/profile-secrets.ts";
import { createTestDatabase, migrationsNamed, poolAs, shippedMigrationNames } from "./databases.ts";

/** The migrations live has run: main's set at 0236116 (Feature #945). */
const LIVE_MIGRATIONS = [
  "0001_app_grants",
  "0002_teams",
  "0003_findings",
  "0004_team_members",
  "0005_person_decisions",
  "0006_proposals",
  "0007_one_pending_proposal",
  "0008_products",
  "0009_cve_reference",
  "0010_scan_requests",
  "0011_repo_assets",
  "0012_repo_assets_per_installation",
  "0013_hook_tokens",
  "0014_guard_settings",
  "0015_github_write_grants",
  "0016_fix_prs",
  "0017_team_catalogues",
  "0018_control_reviews",
  "0019_agent_sessions",
  "0020_judge_models",
  "0021_spending_ledger",
  "0022_agent_session_claims",
  "0023_role_history_left",
  "0024_pseudonym_links",
  "0025_first_days",
  "0026_pseudonym_link_clears",
  "0027_first_day_place",
];

/**
 * Main's set once spec #1072 (Ask Warden) landed, its last release before this spec: live's, then 1072's two. This
 * spec's migrations were renumbered from 0030 to sort after them.
 */
const MAIN_AT_ASK_WARDEN_MIGRATIONS = [
  ...LIVE_MIGRATIONS,
  "0028_spending_ledger_chat",
  "0029_chat_conversations",
];

let pool: pg.Pool;
let end: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const database = await createTestDatabase();
  pool = poolAs("warden_migrate", database.name);
  end = async () => {
    await pool.end();
    await database.drop();
  };
}, 30_000);

afterAll(() => end?.(), 30_000);

it("takes a database at live's migrations to every shipped migration, in file-name order, with no refusal", async () => {
  const shipped = await shippedMigrationNames();
  const live = await migrationsNamed(LIVE_MIGRATIONS);
  try {
    const atLive = await migrate(pool, live.folder);
    expect(atLive.error).toBeUndefined();
    expect(atLive.applied).toEqual(LIVE_MIGRATIONS);
  } finally {
    await live.remove();
  }

  const upgrade = await migrate(pool);

  expect(upgrade.error).toBeUndefined();
  expect(upgrade.applied).toEqual(shipped.filter((name) => !LIVE_MIGRATIONS.includes(name)));
  const { rows } = await pool.query<{ name: string }>(
    "select name from kysely_migration order by timestamp, name",
  );
  expect(rows.map((row) => row.name)).toEqual(shipped);
}, 30_000);

it("takes a database main stored at Ask Warden's migrations to every shipped migration, keeping its conversations, with no refusal", async () => {
  const database = await createTestDatabase();
  const db = poolAs("warden_migrate", database.name);
  const client = await db.connect();
  try {
    const shipped = await shippedMigrationNames();
    const main = await migrationsNamed(MAIN_AT_ASK_WARDEN_MIGRATIONS);
    try {
      const atMain = await migrate(db, main.folder);
      expect(atMain.error).toBeUndefined();
      expect(atMain.applied).toEqual(MAIN_AT_ASK_WARDEN_MIGRATIONS);
    } finally {
      await main.remove();
    }
    // The tables' row-level security is forced, on their owner too: the client runs as one Team.
    const team = `org_upgrade_${randomUUID()}`;
    await client.query("select set_config('warden.team_id', $1, false)", [team]);
    await client.query("insert into teams (id) values ($1)", [team]);
    await client.query(
      "insert into team_members (team_id, user_id, role) values ($1, 'user_admin', 'admin')",
      [team],
    );
    await client.query(
      "insert into chat_conversations (team_id, id, user_id) values ($1, 'chat_1', 'user_admin')",
      [team],
    );

    const upgrade = await migrate(db);

    expect(upgrade.error).toBeUndefined();
    expect(upgrade.applied).toEqual(
      shipped.filter((name) => !MAIN_AT_ASK_WARDEN_MIGRATIONS.includes(name)),
    );
    const { rows } = await client.query<{ name: string }>(
      "select name from kysely_migration order by timestamp, name",
    );
    expect(rows.map((row) => row.name)).toEqual(shipped);
    const kept = await client.query("select id, user_id from chat_conversations");
    expect(kept.rows).toEqual([{ id: "chat_1", user_id: "user_admin" }]);
    // This spec's tables take the stored person: a Device for the Admin main stored.
    await client.query(
      "insert into devices (team_id, user_id, kind, token_hash) values ($1, 'user_admin', 'company', $2)",
      [team, "a".repeat(64)],
    );
  } finally {
    client.release();
    await db.end();
    await database.drop();
  }
}, 30_000);

/** The migration that makes a Laptop profile's Langfuse target optional, both or neither (#1221). */
const OPTIONAL_LANGFUSE = "0039_laptop_profile_optional_langfuse";

it("keeps a stored Laptop profile's Langfuse target across 0039, then takes one with neither half and refuses one with a half", async () => {
  const database = await createTestDatabase();
  const db = poolAs("warden_migrate", database.name);
  const client = await db.connect();
  try {
    const shipped = await shippedMigrationNames();
    expect(shipped).toContain(OPTIONAL_LANGFUSE);
    const before = await migrationsNamed(shipped.filter((name) => name < OPTIONAL_LANGFUSE));
    try {
      expect((await migrate(db, before.folder)).error).toBeUndefined();
    } finally {
      await before.remove();
    }
    // The tables' row-level security is forced, on their owner too: the client runs as one Team.
    const team = `org_upgrade_${randomUUID()}`;
    await client.query("select set_config('warden.team_id', $1, false)", [team]);
    await client.query("insert into teams (id) values ($1)", [team]);
    const insert = (id: string, host: string | null, sealed: Buffer | null) =>
      client.query(
        `insert into laptop_profiles
           (team_id, id, name, agents, mode, allowed_orgs, langfuse_host, application_key, created_by, updated_by)
         values ($1, $2, $3, array['claude-code'], 'flag', array[$4::uuid], $5, $6, 'user_admin', 'user_admin')`,
        [team, id, `Laptops ${id}`, randomUUID(), host, sealed],
      );
    const stored = randomUUID();
    const sealed = sealApplicationKey(
      randomBytes(32),
      { team, profile: stored },
      { publicKey: "pk-lf-upgrade", secretKey: "sk-lf-upgrade" },
    );
    await insert(stored, "https://cloud.langfuse.com", sealed);

    const upgrade = await migrate(db);

    expect(upgrade.error).toBeUndefined();
    expect(upgrade.applied).toContain(OPTIONAL_LANGFUSE);
    const kept = await client.query<{ langfuse_host: string; application_key: Buffer }>(
      "select langfuse_host, application_key from laptop_profiles where id = $1",
      [stored],
    );
    expect(kept.rows).toEqual([
      { langfuse_host: "https://cloud.langfuse.com", application_key: sealed },
    ]);

    await insert(randomUUID(), null, null);
    for (const [host, key] of [
      ["https://cloud.langfuse.com", null],
      [null, sealed],
    ] as const) {
      await expect(insert(randomUUID(), host, key)).rejects.toMatchObject({
        code: "23514",
        constraint: "laptop_profiles_langfuse_both_or_neither",
      });
    }
    const { rows } = await client.query("select id from laptop_profiles");
    expect(rows).toHaveLength(2);
  } finally {
    client.release();
    await db.end();
    await database.drop();
  }
}, 30_000);
