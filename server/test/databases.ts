// Throwaway test databases, made through the PG* superuser: the roles, then owned by warden_migrate, then dropped.
// The developer's compose database is only where CREATE and DROP DATABASE are issued from; nothing is written to it.
// Used by the global setup (no vitest imports here) and by tests that need a fresh database of their own.
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  connectionFailure,
  createPool,
  DATABASE_ROLE_NAMES,
  type DatabaseRoleNames,
  isPgError,
} from "../src/database.ts";
import { createLogger } from "../src/log.ts";
import { migrate, MIGRATIONS_FOLDER } from "../src/migrate.ts";
import { loadCveSnapshot } from "../src/modules/patch/cve-snapshot.ts";
import { createRoles } from "../src/roles.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { runCommand } from "./child-process.ts";

/** Returns once the superuser's Postgres takes a connection and answers. A container started seconds before the
 * run resets connections until Postgres listens on TCP (initdb's first server listens on its socket only, which is
 * what an in-container `pg_isready` checks), then may answer "the database system is starting up" (57P03); the
 * global setup's first query failing there ended the run before any test file, with no summary (#99). Either is
 * tried again every `intervalMs` until `timeoutMs`, then the error names the address; any other error, such as a
 * refused login, throws at once. */
export async function waitForPostgres(
  connection: pg.PoolConfig = {},
  { timeoutMs = 30_000, intervalMs = 200 } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await withPool(connection, (pool) => pool.query("select 1"));
      return;
    } catch (error) {
      if (connectionFailure(error) !== "unreachable" && !isPgError(error, "57P03")) throw error;
      if (Date.now() >= deadline) {
        const host = connection.host ?? process.env.PGHOST;
        const port = connection.port ?? process.env.PGPORT;
        throw new Error(
          `Postgres at ${host}:${port} took no connection within ${timeoutMs / 1000} s`,
          { cause: error },
        );
      }
    }
    await setTimeout(intervalMs);
  }
}

/** A database role (not a person's Role in a Team). */
export type DatabaseRole = (typeof DATABASE_ROLE_NAMES)[keyof typeof DATABASE_ROLE_NAMES];

const logger = createLogger(() => {});

/** A test database's name carries when it was made, so a later run can tell a killed run's leftovers from a live one. */
const PREFIX = "warden_test_";
const STALE_AFTER_SECONDS = 3600;

/** A new database with the roles in place and the migration role as its owner, and a way to drop it. `connection`
 * reaches the superuser; left empty, the PG* variables do. `names` is the role set: the live one by default.
 * Creating or dropping a database waits on a Postgres checkpoint, which took over vitest's 5 s default in full runs:
 * each test or hook that creates or drops one passes a 30 s timeout (`30_000`), and the other tests keep the default. */
export async function createTestDatabase(
  connection: pg.PoolConfig = {},
  names: DatabaseRoleNames = DATABASE_ROLE_NAMES,
) {
  const name = testName();
  const drop = () => dropDatabase(connection, name);
  await withPool(connection, (pool) => pool.query(`create database ${name}`));
  try {
    await withPool({ ...connection, database: name }, async (pool) => {
      await createRoles(pool, { names, logger });
      await pool.query(`alter database ${name} owner to ${pg.escapeIdentifier(names.migrate)}`);
    });
  } catch (error) {
    await drop();
    throw error;
  }
  return { name, drop };
}

/** createTestDatabase, then every shipped migration as warden_migrate. A failed migration drops it and throws. */
export async function createMigratedTestDatabase(connection: pg.PoolConfig = {}) {
  const database = await createTestDatabase(connection);
  try {
    await migrateTestDatabase(database.name, MIGRATIONS_FOLDER, connection);
  } catch (error) {
    await database.drop();
    throw error;
  }
  return database;
}

/** Loads Patch's CVE snapshot into the test database `name`, as warden_migrate, as the release does after migrating. */
export async function loadTestCveSnapshot(name: string, connection: pg.PoolConfig = {}) {
  const pool = createPool(logger, {
    ...connection,
    user: "warden_migrate",
    database: name,
    max: 1,
  });
  try {
    await loadCveSnapshot(pool);
  } finally {
    await pool.end();
  }
}

/** Applies `folder`'s migrations not yet applied to the test database `name`, as warden_migrate; throws if one fails. */
async function migrateTestDatabase(name: string, folder: string, connection: pg.PoolConfig = {}) {
  const pool = createPool(logger, {
    ...connection,
    user: "warden_migrate",
    database: name,
    max: 1,
  });
  try {
    const result = await migrate(pool, folder);
    if (result.error)
      throw new Error("migrating the test database failed", { cause: result.error });
  } finally {
    await pool.end();
  }
}

/** A folder holding copies of the shipped migrations up to and including `last` (its name without `.sql`), and a way
 * to remove it. Throws when no shipped migration is `last`: a typo would otherwise copy a different set. */
async function migrationsUpTo(last: string) {
  const shipped = await shippedMigrationNames();
  if (!shipped.includes(last)) throw new Error(`no shipped migration ${last}.sql`);
  return migrationsNamed(shipped.filter((name) => name <= last));
}

/** The migrations Warden ships, by name (a file name without `.sql`), in byte order: the order the runner applies
 * them in. */
export async function shippedMigrationNames(): Promise<string[]> {
  return (await readdir(MIGRATIONS_FOLDER))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => file.slice(0, -".sql".length))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A folder holding copies of exactly the shipped migrations `names` (each without `.sql`), and a way to remove it:
 * a set some database has run, such as a release's, where a name cut-off would also take in a file added since that
 * sorts below it. Throws when one isn't shipped. */
export async function migrationsNamed(names: readonly string[]) {
  const shipped = await shippedMigrationNames();
  const missing = names.filter((name) => !shipped.includes(name));
  if (missing.length > 0) throw new Error(`no shipped migration ${missing.join(", ")}`);
  const folder = await mkdtemp(join(tmpdir(), "warden-migrations-"));
  for (const name of names) {
    await copyFile(join(MIGRATIONS_FOLDER, `${name}.sql`), join(folder, `${name}.sql`));
  }
  return { folder, remove: () => rm(folder, { recursive: true }) };
}

/**
 * A migrated database of a test file's own, with a pool and a `withTeam` as each of `roles`: for a file that locks a
 * table other files write (a truncate, a drop), which on the suite's shared database can deadlock them. With
 * `upTo`, it is migrated only up to that shipped migration first, `before` writes data as that schema held it, and
 * then the later migrations run: what an upgrade does to stored data. `name` is the database's, for a command run as
 * its own process. `end` closes the pools and drops the database.
 * Making it waits on a checkpoint: the hook passes a 30 s timeout.
 */
export async function ownDatabase<R extends DatabaseRole>(
  roles: readonly R[],
  {
    upTo,
    before,
  }: { upTo?: string; before?: (withTeamAs: Record<R, WithTeam>) => Promise<void> } = {},
) {
  const database =
    upTo === undefined ? await createMigratedTestDatabase() : await createTestDatabase();
  const pools = {} as Record<R, pg.Pool>;
  const withTeamAs = {} as Record<R, WithTeam>;
  for (const role of roles) {
    pools[role] = poolAs(role, database.name);
    withTeamAs[role] = createWithTeam(pools[role]);
  }
  const end = async () => {
    for (const role of roles) await pools[role].end();
    await database.drop();
  };
  if (upTo !== undefined) {
    const older = await migrationsUpTo(upTo);
    try {
      await migrateTestDatabase(database.name, older.folder);
      await before?.(withTeamAs);
      await migrateTestDatabase(database.name, MIGRATIONS_FOLDER);
    } catch (error) {
      await end();
      throw error;
    } finally {
      await older.remove();
    }
  }
  return { name: database.name, pools, withTeamAs, end };
}

/** A name for a test database or test role: the prefix, when, in seconds, then 12 hex digits. A test role may add a
 * `_word` suffix. */
export function testName(): string {
  return `${PREFIX}${Math.floor(Date.now() / 1000)}_${randomBytes(6).toString("hex")}`;
}

/** The names testName makes. */
const TIMED_NAME = /^warden_test_(\d+)_[0-9a-f]{12}$/;
/** The test roles' names: testName's, with an optional suffix. */
const TIMED_ROLE = /^warden_test_(\d+)_[0-9a-f]{12}(_[a-z]+)?$/;
/** The names it made before names carried a time. */
const UNTIMED_NAME = /^warden_test_[0-9a-f]{12}$/;

/** Drops test roles made over an hour ago: what a killed run left. Run it after dropStaleTestDatabases, as a stale
 * role's objects were in a stale database. A role with the prefix that testName didn't name is someone's own. */
export async function dropStaleTestRoles(connection: pg.PoolConfig = {}): Promise<void> {
  const { rows } = await withPool(connection, (pool) =>
    pool.query<{ rolname: string }>("select rolname from pg_roles where starts_with(rolname, $1)", [
      PREFIX,
    ]),
  );
  const now = Math.floor(Date.now() / 1000);
  for (const { rolname } of rows) {
    const made = TIMED_ROLE.exec(rolname)?.[1];
    if (made !== undefined && now - Number(made) > STALE_AFTER_SECONDS) {
      await withPool(connection, (pool) =>
        pool.query(`drop role if exists ${pg.escapeIdentifier(rolname)}`),
      );
    }
  }
}

/** Drops test databases made over an hour ago, or named before names carried a time: what a killed run left. A run
 * in progress (the suite takes seconds, CI stops at 10 minutes) keeps its own, and a database with the prefix that
 * testName didn't name is someone's own and stays. */
export async function dropStaleTestDatabases(connection: pg.PoolConfig = {}): Promise<void> {
  const { rows } = await withPool(connection, (pool) =>
    pool.query<{ datname: string }>(
      "select datname from pg_database where starts_with(datname, $1)",
      [PREFIX],
    ),
  );
  const now = Math.floor(Date.now() / 1000);
  for (const { datname } of rows) {
    const made = TIMED_NAME.exec(datname)?.[1];
    const stale =
      made === undefined ? UNTIMED_NAME.test(datname) : now - Number(made) > STALE_AFTER_SECONDS;
    if (stale) {
      await dropDatabase(connection, datname);
    }
  }
}

/** A pool on `database` as `role`, through createPool's overrides. The caller ends it. */
export function poolAs(role: DatabaseRole, database: string): pg.Pool {
  return createPool(logger, { user: role, database, max: 2 });
}

function dropDatabase(connection: pg.PoolConfig, name: string) {
  return withPool(connection, (pool) =>
    pool.query(`drop database if exists "${name}" with (force)`),
  );
}

async function withPool<T>(connection: pg.PoolConfig, use: (pool: pg.Pool) => Promise<T>) {
  const pool = createPool(logger, { ...connection, max: 1 });
  try {
    return await use(pool);
  } finally {
    await pool.end();
  }
}

const serverDir = fileURLToPath(new URL("..", import.meta.url));

/** Runs `command` in the server package as its own process, with `env` over the test's environment (so PGPASSWORD
 * and PGSSL* reach it too). A command that can't start fails the test with the spawn error. */
export function runInServer(command: [string, ...string[]], env: Record<string, string>) {
  return runCommand(command, env, { cwd: serverDir });
}
