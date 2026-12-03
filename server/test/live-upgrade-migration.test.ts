// Live's database, upgraded to the shipped migrations (#1006). The runner refuses a database whose run migrations
// aren't the first ones in file-name order, so a migration added on a branch that sorts below one live has already
// run stops the release's migration job. Live's set is named here, file by file, as main shipped it: a name cut-off
// would also take in any file added since that sorts below it, which is the case this test is for.
import { readdir } from "node:fs/promises";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate, MIGRATIONS_FOLDER } from "../src/migrate.ts";
import { createTestDatabase, migrationsNamed, poolAs } from "./databases.ts";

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
  const shipped = (await readdir(MIGRATIONS_FOLDER))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => file.slice(0, -".sql".length))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
