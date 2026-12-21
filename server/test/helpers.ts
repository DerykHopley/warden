// Test seams: a key pair standing in for a Clerk instance, and an app wired as production wires it.
import { generateKeyPairSync, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportSPKI, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import type pg from "pg";
import {
  fingerprint,
  type Asset,
  type AuditAnswer,
  type Finding,
  type HealthBody,
  type Module,
  type Observation,
  type ProductInput,
  type Role,
} from "@warden/contracts";
import type { Hono } from "hono";
import { sql, Transaction } from "kysely";
import { expect, inject } from "vitest";
import {
  createApp,
  type AgentSessionReads,
  type AppDeps,
  type AppEnv,
  type AuditReads,
  type MountRoutes,
} from "../src/app.ts";
import { createClerkVerifier } from "../src/auth.ts";
import { judgeSettings, type TeamCreationLimit } from "../src/config.ts";
import {
  createFindings,
  DAILY_JOB_LIMITS,
  type Findings,
  type TransactionLimits,
} from "../src/findings/index.ts";
import { createDeletion, type ClerkDeletion } from "../src/deletion.ts";
import { createFeedback, type SenderEmails } from "../src/feedback.ts";
import { toRow } from "../src/findings/rows.ts";
import { createFirstDayStart } from "../src/first-day-start.ts";
import type { Database } from "../src/schema.ts";
import { createLogger, type Logger } from "../src/log.ts";
import {
  createMembers,
  writeCreatedTeam,
  type ClerkOrganizations,
  type CloseLeaversDevices,
  type Members,
} from "../src/members.ts";
import type { AgentSessionTables } from "../src/modules/guard/agent-sessions.ts";
import { createHookSettings, type HookTables } from "../src/modules/guard/hook-settings.ts";
import { AGENT_SENDS_SECRETS } from "../src/modules/guard/judge-rules.ts";
import { createLaptopProfiles, takeAwayProfile } from "../src/modules/guard/laptop-profiles.ts";
import { guardMoveRule } from "../src/modules/guard/move-rule.ts";
import { pseudonym } from "../src/modules/guard/pseudonym.ts";
import { createRepoAssets, type RepoAssets } from "../src/modules/guard/repo-assets.ts";
import { createSessionActivity } from "../src/modules/guard/session-activity.ts";
import { createPatchAssessment } from "../src/modules/patch/assessment.ts";
import { patchMoveRule } from "../src/modules/patch/move-rule.ts";
import { createProducts } from "../src/modules/patch/products.ts";
import { createPatchRefresh, type PatchRefresh } from "../src/modules/patch/refresh.ts";
import { patchRoutes } from "../src/modules/patch/routes.ts";
import { createSaveLimit, type SaveLimit } from "../src/modules/patch/save-limit.ts";
import { createPatchScan, PATCH_RULE, type PatchScan } from "../src/modules/patch/scan.ts";
import { createAuditReads } from "../src/modules/vouch/audit.ts";
import { createVouchDeps } from "../src/modules/vouch/deps.ts";
import { vouchRoutes } from "../src/modules/vouch/routes.ts";
import { runJudgeJob } from "../src/scan-job.ts";
import {
  createTeamCreation,
  type ClerkTeamOrganizations,
  type DiscordChecker,
  type SessionTasks,
} from "../src/team-creation.ts";
import {
  createScans,
  type AssetChecks,
  type ScanJobStarter,
  type Scanners,
  type Scans,
} from "../src/scans.ts";
import { judge } from "../src/wiring.ts";
import type { WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { fakeOpenRouter, verdict } from "./fake-openrouter.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";
import { tempFolder } from "./temp-folders.ts";

/** Each module's move rule, as the start-up file wires them. */
const MOVE_RULES = { guard: guardMoveRule, patch: patchMoveRule };

/** A logger that keeps nothing, for a test that doesn't read the log. */
const silent = () => createLogger(() => {});

/**
 * The Patch Scan as the start-up file wires it: reporting to a Findings module with the start-up file's move rules,
 * on `withTeam`. `logger` takes its log lines (none are kept unless given). `limits` are its transaction's, as the
 * daily Job gives them (a save's Scan has none).
 */
export function patchScan(
  withTeam: WithTeam,
  logger: Logger = silent(),
  limits?: TransactionLimits,
): PatchScan {
  return createPatchScan({
    findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
    logger,
    limits,
  });
}

/**
 * Patch's daily step as the daily Job wires it: the Products store and the Patch Scan, on `withTeam`. `logger` takes
 * the step's and the Scans' log lines; `limits` stand in for the Job's (DAILY_JOB_LIMITS by default).
 */
export function patchRefresh(
  withTeam: WithTeam,
  logger: Logger = silent(),
  limits: TransactionLimits = DAILY_JOB_LIMITS,
): PatchRefresh {
  const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
  return createPatchRefresh({
    products: createProducts({ withTeam }),
    findings,
    scan: createPatchScan({ findings, logger, limits }),
    logger,
  });
}

/**
 * Patch's routes as the start-up file mounts them: the Products store, the Patch Scan and the assessment, on
 * `withTeam`. `scan` stands in for the Patch Scan; `logger` takes the routes' log lines (none are kept unless given);
 * `saveLimit` stands in for the start-up file's (a fresh one by default); `now` is the assessment's clock (the real
 * time by default).
 */
export function patchMount(
  withTeam: WithTeam,
  {
    scan,
    logger = silent(),
    saveLimit = createSaveLimit(),
    now,
  }: { scan?: PatchScan; logger?: Logger; saveLimit?: SaveLimit; now?: () => Date } = {},
): MountRoutes {
  return patchRoutes({
    products: createProducts({ withTeam }),
    scan: scan ?? patchScan(withTeam, logger),
    assessment: createPatchAssessment({
      findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
      withTeam,
      now,
    }),
    logger,
    saveLimit,
  });
}

/**
 * Resolves once `check` holds, checking every `every` ms, and throws `gaveUp` after `tries` checks that don't hold (by
 * default every 10 ms for 5 s): the one wait the race tests' helpers build on.
 */
export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  gaveUp = "Gave up waiting after 5 s",
  { tries = 500, every = 10 } = {},
): Promise<void> {
  for (let tried = 0; tried < tries; tried++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  throw new Error(gaveUp);
}

/**
 * Resolves once a transaction is waiting for the advisory lock `pg_advisory_xact_lock(hashtextextended(key, 0))`
 * takes, read through `probe`'s view of `pg_locks`, checking every 20 ms for 2 s. `what` names the lock in the error
 * when none is queued.
 */
export async function queuedBehindLock(probe: pg.Pool, key: string, what: string): Promise<void> {
  await waitUntil(
    async () => {
      const { rows } = await probe.query<{ waiting: number }>(
        `select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and not granted and objsubid = 1
            and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [key],
      );
      return rows[0]!.waiting > 0;
    },
    `nothing queued behind ${what}`,
    { tries: 100, every: 20 },
  );
}

/**
 * Resolves once a transaction is waiting for `team`'s Findings lock (the one reconcile and decisions take), read
 * through `probe`'s view of `pg_locks`.
 */
export const queuedBehindFindingsLock = (probe: pg.Pool, team: string) =>
  queuedBehindLock(probe, team, "the Team's Findings lock");

/**
 * Resolves once `n` sessions wait on a lock `client`'s open transaction holds, directly or behind one that does, or
 * once `until` (an act that may never have to wait) has settled; gives up after 5 s. It reads `pg_stat_activity`
 * through `probe`, a connection with no open transaction, never through `client`: an open transaction's view of it is
 * fixed at its first read, so it would never show a session opened after it (#848, #851).
 */
async function queuedBehind(
  probe: pg.Pool,
  client: pg.PoolClient | Transaction<Database>,
  n: number,
  until?: Promise<unknown>,
): Promise<void> {
  let settled = false;
  void until?.then(
    () => (settled = true),
    () => (settled = true),
  );
  const pid = sql<{ pid: number }>`select pg_backend_pid() as pid`;
  const { rows } =
    client instanceof Transaction
      ? await pid.execute(client)
      : await client.query<{ pid: number }>("select pg_backend_pid() as pid");
  await waitUntil(async () => {
    if (settled) return true;
    const waiting = await probe.query<{ n: number }>(
      `with waits as (select pid, pg_blocking_pids(pid) as behind from pg_stat_activity)
       select count(*)::int as n from waits
        where $1 = any(behind) or behind && array(select pid from waits where $1 = any(behind))`,
      [rows[0]!.pid],
    );
    return waiting.rows[0]!.n >= n;
  }, `Gave up after 5 s waiting for ${n} sessions queued behind pid ${rows[0]!.pid}`);
}

/**
 * Resolves once a session waits on a lock `client`'s open transaction holds, as `heldOpen`'s `queued(1)` does, for a
 * test that runs more than one statement in its own open transaction, or that holds the app's own transaction (a
 * Kysely one) part way through. `until` is `queuedBehind`'s: an act that may never have to wait.
 */
export async function waitUntilBlockedBy(
  client: pg.PoolClient | Transaction<Database>,
  until?: Promise<unknown>,
): Promise<void> {
  const probe = poolAs("warden_app", inject("testDatabase"));
  try {
    await queuedBehind(probe, client, 1, until);
  } finally {
    await probe.end();
  }
}

/**
 * A transaction of its own in Team `t` that has run `statement`, held open until `end` (which a second call makes a
 * no-op): a gate a race test queues sessions behind. `queued(n)` resolves once `n` sessions wait behind it, directly or
 * behind one that does, or once `until` (an act that may never have to wait) has settled; it reads through another
 * connection of the gate's pool, with no open transaction (`queuedBehind`).
 */
export async function heldOpen(t: string, statement: string, values: unknown[]) {
  const own = poolAs("warden_app", inject("testDatabase"));
  const client = await own.connect();
  await client.query("begin");
  await client.query("select set_config('warden.team_id', $1, true)", [t]);
  await client.query(statement, values);
  let ended = false;
  return {
    queued: (n: number, until?: Promise<unknown>) => queuedBehind(own, client, n, until),
    end: async (how: "commit" | "rollback") => {
      if (ended) return;
      ended = true;
      try {
        await client.query(how);
      } finally {
        client.release();
        await own.end();
      }
    },
  };
}

export const FRONTEND_API_HOST = "warden-test.clerk.accounts.dev";

/** The dashboard origin test tokens are made for (their `azp`), and the one the test app accepts. */
export const DASHBOARD_ORIGIN = "http://localhost:5173";

/** A publishable key naming FRONTEND_API_HOST, as Clerk encodes it: base64 of `<host>$`. */
export const testPublishableKey = `pk_test_${Buffer.from(`${FRONTEND_API_HOST}$`).toString("base64")}`;

/** The settings loadConfig requires, and nothing else, so each case adds only what it reads. */
export const minimalEnv = {
  CLERK_SECRET_KEY: "clerk-secret-value",
  VITE_CLERK_PUBLISHABLE_KEY: testPublishableKey,
  PGHOST: "127.0.0.1",
  PGUSER: "warden",
  PGDATABASE: "warden",
};

/** A signing key and its PEM public key, as Clerk's dashboard shows it for networkless verification. */
export async function testKey() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { privateKey, publicPem: await exportSPKI(publicKey) };
}

let appKey: string | undefined;

/**
 * A GitHub App's private key as GitHub downloads it: a 2048-bit RSA PKCS#1 PEM, `BEGIN RSA PRIVATE KEY`. Made once per
 * test file, on first use, since an RSA key takes a moment to generate.
 */
export function gitHubAppKey(): string {
  appKey ??= generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
  return appKey;
}

/** A v2 session token's active Organization claim, as Clerk writes it: `rol` without the `org:` prefix. */
export function activeOrganization(id: string, role: "admin" | "member" = "member") {
  return { v: 2, o: { id, rol: role, slg: "test-team" } };
}

/**
 * A session token shaped like Clerk's, signed with `key`. `expiresIn` is seconds from now; negative is past.
 * `claims` adds to the payload, such as `activeOrganization(...)`.
 */
export function sessionToken(
  key: CryptoKey,
  userId: string,
  expiresIn = 60,
  claims: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return (
    new SignJWT({ sid: "sess_test", azp: DASHBOARD_ORIGIN, ...claims })
      // `cat` is the category Clerk's SDK puts on a session token's header, and checks.
      .setProtectedHeader({ alg: "RS256", kid: "ins_test", typ: "JWT", cat: "cl_B7d4PD111AAA" })
      .setSubject(userId)
      .setIssuer(`https://${FRONTEND_API_HOST}`)
      .setIssuedAt(now - 120)
      .setNotBefore(now - 120)
      .setExpirationTime(now + expiresIn)
      .sign(key)
  );
}

/** A built dashboard's files in a temp folder, removed after the test file. */
export function dashboardDir(): string {
  const dir = tempFolder("warden-dashboard-");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Warden</title>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('warden');");
  return dir;
}

const healthy: HealthBody = { status: "ok", database: "ok", vector: "available" };

/** A Team that already exists, with these people in it at these Roles, written through `withTeam`. */
export async function seedTeam(
  withTeam: WithTeam,
  team: string,
  people: [userId: string, role: Role][],
) {
  await withTeam(team, async (tx) => {
    await tx.insertInto("teams").values({ id: team }).execute();
    for (const [user_id, role] of people) {
      await tx.insertInto("team_members").values({ team_id: team, user_id, role }).execute();
    }
  });
}

/**
 * A Team written as Warden writes one (spec #845): `writeCreatedTeam` for `admin`, then the others' rows as `seedTeam`
 * writes them. For a case that reads what an invited person's first visit adds to a created Team.
 */
export async function createdTeam(
  withTeam: WithTeam,
  team: string,
  admin: string,
  others: [userId: string, role: Role][],
) {
  await writeCreatedTeam(withTeam, { team, userId: admin });
  await withTeam(team, async (tx) => {
    for (const [user_id, role] of others) {
      await tx.insertInto("team_members").values({ team_id: team, user_id, role }).execute();
    }
  });
}

/** The Admin `newTeam` seeds by default, who links the installations `linkRepos` records. */
export const ADMIN = "user_admin";

/** A Team with an id no other case uses and these people in it (its Admin by default), written through `withTeam`. */
export async function newTeam(
  withTeam: WithTeam,
  people: [userId: string, role: Role][] = [[ADMIN, "admin"]],
) {
  const team = `org_${randomUUID()}`;
  await seedTeam(withTeam, team, people);
  return team;
}

/**
 * Makes the Team one Laptop profile, sealed with a throwaway key, and answers its id. It's given to each of `givenTo`
 * (people in the Team), if any; with none, nobody holds it.
 */
export async function makeLaptopProfile(withTeam: WithTeam, team: string, givenTo: string[] = []) {
  const profiles = createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) });
  const created = await profiles.create(team, laptopProfileInput(), ADMIN);
  if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
  for (const userId of givenTo) {
    const given = await profiles.give(team, userId, created.profile.id, ADMIN);
    if (given !== "given") throw new Error(`No Laptop profile given to ${userId}: ${given}`);
  }
  return created.profile.id;
}

/**
 * Takes `userId`'s Laptop profile away in `team`, by `by`, as the Admin's route does: under the Team's Findings lock,
 * closing the Findings on their Devices (#886). Its answer.
 */
export async function takeAway(withTeam: WithTeam, team: string, userId: string, by = ADMIN) {
  const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
  return (await findings.deviceChange(team, (tx) => takeAwayProfile(tx, userId, by))).kind;
}

/** The Team's hook_tokens rows, oldest first, read as that Team. */
export const hookTokenRows = (withTeam: WithTeam, team: string) =>
  withTeam(team, (tx) =>
    tx.$extendTables<HookTables>().selectFrom("hook_tokens").selectAll().orderBy("id").execute(),
  );

/** The time `minutes` minutes before now. */
export const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** A GitHub repo's ref, as GitHub's `html_url` names it. */
export const repoRef = (name: string) => `https://github.com/example/${name}`;

/** An installation id no other case uses: GitHub's are positive integers. */
export const newInstallation = () => randomInt(1, 2 ** 47);

/** Links a new installation listing `refs` to the Team, and answers its id. */
export async function linkRepos(
  repoAssets: RepoAssets,
  team: string,
  refs: string[],
  linkedBy = ADMIN,
) {
  const installationId = newInstallation();
  await repoAssets.link(team, {
    installationId,
    linkedBy,
    repos: refs.map((ref, i) => ({ ref, githubId: i + 1 })),
  });
  return installationId;
}

/** Queues a Scan of `module` over `assets` for the Team, as its Admin's start does, and answers the stored Scan. */
export async function queueScan(scans: Scans, team: string, module: Module, assets: Asset[]) {
  const outcome = await scans.queue(team, {
    module,
    assets,
    rules: ["guard/secret-in-repo"],
    requestedBy: ADMIN,
  });
  if (outcome.kind !== "queued") throw new Error("the test's Scan was rate limited");
  return outcome.scan;
}

/**
 * Sets the Team's Scan `id` back to running since `minutes` minutes ago, queued a minute before that, as if its Job
 * moved it to running then and died. The schema keeps `queued_at` unwritable, so the row is set back in SQL.
 */
export async function setRunningSince(
  withTeam: WithTeam,
  team: string,
  id: string,
  minutes: number,
) {
  const started = minutesAgo(minutes);
  await withTeam(team, (tx) =>
    sql`update scan_requests set state = 'running', started_at = ${started},
          queued_at = ${started}::timestamptz - interval '1 minute'
        where id = ${id}`.execute(tx),
  );
}

/**
 * A request to `app` as `as`, signed in to Team `teamId` with a session token signed by `key`: `body` sent as JSON,
 * or as it is when it's already a string. Its status, Retry-After, body read as JSON (undefined when empty) and text.
 */
export async function call(
  app: Hono<AppEnv>,
  key: CryptoKey,
  method: string,
  path: string,
  { as, teamId, body }: { as: string; teamId?: string; body?: unknown },
) {
  // No `teamId`: a signed-in person with no active Team, as `/api/me` takes them.
  const token = await sessionToken(
    key,
    as,
    60,
    teamId === undefined ? {} : activeOrganization(teamId),
  );
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
}

/**
 * A Product of `team`'s put straight into the Products tables through `withTeam`, as the store reads them, with no
 * Repo URLs and no dependencies unless given. Returns its id.
 */
export async function seedProduct(
  withTeam: WithTeam,
  team: string,
  { name, repo_urls = [], dependencies = [] }: Partial<ProductInput> & { name: string },
): Promise<string> {
  const id = randomUUID();
  await withTeam(team, async (tx) => {
    await tx.insertInto("products").values({ team_id: team, id, name, repo_urls }).execute();
    for (const dependency of dependencies) {
      await tx
        .insertInto("product_dependencies")
        .values({ team_id: team, product_id: id, ...dependency })
        .execute();
    }
  });
  return id;
}

/** What a test Patch Finding is built from: its CVE, package and version, and any field it sets otherwise. */
export type PatchFindingFields = { cve: string; pkg?: string; version?: string } & Partial<Finding>;

/**
 * An Open `patch/known-vulnerability` Finding for `cve` on Product `productId` of `team`, as a Scan before this one
 * would have left it, with any other field `overrides` set. Built only: nothing is written.
 */
export function patchFinding(
  team: string,
  productId: string,
  { cve, pkg = "pkg:pypi/langchain", version = "0.0.200", ...overrides }: PatchFindingFields,
): Finding {
  const location = { kind: "dependency", package: pkg, version, vulnerability: cve } as const;
  return {
    id: randomUUID(),
    team,
    asset: { kind: "product", ref: productId },
    module: "patch",
    rule_id: PATCH_RULE,
    fingerprint: fingerprint(PATCH_RULE, location),
    location,
    severity: "high",
    title: `${cve}: a known vulnerability`,
    evidence: { summary: `Version ${version} is affected.` },
    status: "open",
    unconfirmed_fix: null,
    accepted_reason: null,
    accepted_until: null,
    first_seen_scan: "scan-0",
    last_seen_scan: "scan-0",
    moved_to: null,
    ...overrides,
  };
}

/**
 * `patchFinding`'s Finding, written straight into `findings` through `withTeam`: no Scan runs, so the Product needn't
 * exist. Returns it.
 */
export async function seedPatchFinding(
  withTeam: WithTeam,
  team: string,
  productId: string,
  fields: PatchFindingFields,
): Promise<Finding> {
  const finding = patchFinding(team, productId, fields);
  await withTeam(team, (tx) => tx.insertInto("findings").values(toRow(finding)).execute());
  return finding;
}

/** A Finding's lifecycle fields, as `seedFinding` writes them. */
export type FindingLifecycle = Pick<Finding, "status" | "accepted_reason" | "accepted_until">;

const OPEN: FindingLifecycle = { status: "open", accepted_reason: null, accepted_until: null };

/**
 * A Guard Finding from `observation` on `team`, written straight into `findings` through `withTeam` with `lifecycle`
 * (Open by default). Returns it.
 */
export async function seedFinding(
  withTeam: WithTeam,
  team: string,
  observation: Observation,
  lifecycle: FindingLifecycle = OPEN,
): Promise<Finding> {
  const finding: Finding = {
    ...observation,
    ...lifecycle,
    id: randomUUID(),
    team,
    module: "guard",
    fingerprint: fingerprint(observation.rule_id, observation.location),
    unconfirmed_fix: null,
    first_seen_scan: "scan-0",
    last_seen_scan: "scan-0",
    moved_to: null,
  };
  await withTeam(team, (tx) => tx.insertInto("findings").values(toRow(finding)).execute());
  return finding;
}

/**
 * The Judge's settings from `env`, as `judgeSettings` reads them, with no Total spending limit (#1710). The suite runs
 * in one database, and its shared people (ADMIN above all: every untied session is charged to the Admin who issued
 * the hook token) are charged for Judge runs across many files, so they'd reach $0.50 part way through it. The limit
 * itself is judge-total-spending.test.ts's.
 */
export const judgeSettingsWithoutTotal = (env: Record<string, string | undefined>) => ({
  ...judgeSettings(env),
  totalSpendingLimitUsd: undefined,
});

/**
 * What `person`'s paid calls have cost in all, across every Team, in US dollars (#1710): their `person_spending` row,
 * read in a transaction of `team` as the server's spending store reads it; 0 when they have none.
 */
export const spentInTotal = (withTeam: WithTeam, team: string, person: string) =>
  withTeam(team, async (tx) => {
    const row = await tx
      .selectFrom("person_spending")
      .select("spent_usd")
      .where("user_id", "=", person)
      .executeTakeFirst();
    return Number(row?.spent_usd ?? 0);
  });

/**
 * Judges `team`'s ended session `sessionId` as the Judge Job does, on `withTeam`, with OpenRouter faked to break
 * AGENT_SENDS_SECRETS on its first event: one Open Finding on the session.
 */
export async function judgeSession(withTeam: WithTeam, team: string, sessionId: string) {
  const fake = fakeOpenRouter(() =>
    verdict([{ rule_id: AGENT_SENDS_SECRETS, summary: "The agent read .env", event_seqs: [1] }]),
  );
  const code = await runJudgeJob({
    team,
    sessionId,
    judge: judge({
      withTeam,
      settings: judgeSettingsWithoutTotal({
        OPENROUTER_API_KEY: "sk-or-v1-test",
        WARDEN_JUDGE_MODEL: "m/judge",
      }),
      fetch: fake.fetch,
      logger: silent(),
    }),
    logger: silent(),
  });
  expect(code).toBe(0);
}

/**
 * `count` Agent sessions under the pseudonym `pseudonymKey` gives `userName` in `team`, one a minute apart, oldest
 * first, written straight into the table. Answers their ids in that order.
 */
export async function seedSessions(
  withTeam: WithTeam,
  pseudonymKey: Buffer,
  team: string,
  userName: string,
  count: number,
): Promise<string[]> {
  const base = Date.parse("2026-11-01T09:00:00.000Z");
  const ids = Array.from(
    { length: count },
    (_, i) => `sess-${String(i).padStart(3, "0")}-${randomUUID()}`,
  );
  await withTeam(team, (tx) =>
    tx
      .$extendTables<AgentSessionTables>()
      .insertInto("agent_sessions")
      .values(
        ids.map((session_id, i) => ({
          team_id: team,
          session_id,
          developer: pseudonym(pseudonymKey, team, userName),
          agent: "claude-code" as const,
          started_at: new Date(base + i * 60_000),
          ended_at: null,
          judged_at: null,
          outcome: null,
        })),
      )
      .execute(),
  );
  return ids;
}

/** Members and Findings for a test that never reaches the database: any call fails it. */
const noDatabase = () => Promise.reject(new Error("this test app has no database: pass withTeam"));
const noMembers: Members = {
  open: noDatabase,
  list: noDatabase,
  stillInTeam: noDatabase,
  changeRole: noDatabase,
  invite: noDatabase,
  pendingInvitations: noDatabase,
  revokeInvitation: noDatabase,
  claimPseudonym: noDatabase,
  pseudonymLink: noDatabase,
  pseudonymLinks: noDatabase,
  confirmPseudonymClaim: noDatabase,
  clearPseudonymLink: noDatabase,
  firstDay: noDatabase,
  changeFirstDay: noDatabase,
  dropPerson: noDatabase,
};
/** A pool for a test that never reaches the database outside withTeam: a connection fails it. */
const noPool = { connect: noDatabase, end: async () => {} } as unknown as pg.Pool;
const noFindings: Findings = {
  reconcile: noDatabase,
  report: noDatabase,
  scan: noDatabase,
  scanLocked: noDatabase,
  list: noDatabase,
  byIds: noDatabase,
  assetRefs: noDatabase,
  listByRules: noDatabase,
  coverageSince: noDatabase,
  lastSpotRunAt: noDatabase,
  lastScanCoverage: noDatabase,
  history: noDatabase,
  overview: noDatabase,
  accept: noDatabase,
  markFalsePositive: noDatabase,
  confirmFix: noDatabase,
  markMoved: noDatabase,
  reopen: noDatabase,
  propose: noDatabase,
  approveProposal: noDatabase,
  rejectProposal: noDatabase,
  pendingProposals: noDatabase,
  expireAcceptances: noDatabase,
  acceptStanding: noDatabase,
  deviceChange: noDatabase,
  deviceChangeIn: noDatabase,
};

const noScans: Scans = {
  queue: noDatabase,
  get: noDatabase,
  lastFor: noDatabase,
  move: noDatabase,
  appliedStart: noDatabase,
  recordProgress: noDatabase,
};

/** Vouch's answer for a Team with no Catalogue on. */
export const NO_CATALOGUE: AuditAnswer = {
  answer: "no_catalogue",
  gaps: 0,
  waiting: 0,
  catalogues: [],
  controls: [],
};

/** Vouch's reads for a test that doesn't look at Vouch: no Catalogue on, so never Audit-ready. */
const noCatalogueOn: AuditReads = {
  answer: async () => NO_CATALOGUE,
  auditReady: async () => false,
};

/** Guard's session counts for a test with no database: no hook event and no session judged, so never Standard. */
const noAgentSessions: AgentSessionReads = {
  activity: async () => ({ hook_active: false, judged: 0, needs_human_review: 0 }),
};

/**
 * Vouch as the start-up file wires it, on `withTeam`: its routes, and the app's Vouch reads from the same stores and
 * VDA ISA 2027.1, for `testApp`'s `moduleRoutes` and `audit`.
 */
export function vouchWiring(withTeam: WithTeam): { routes: MountRoutes; audit: AuditReads } {
  const vouch = createVouchDeps({
    withTeam,
    findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
    repoAssets: createRepoAssets({ withTeam }),
    products: createProducts({ withTeam }),
  });
  return { routes: vouchRoutes(vouch), audit: createAuditReads(vouch) };
}

/** The `created_team` Role history row `writeCreatedTeam` writes for the Team's Admin, first in its history. */
export const createdRow = (user_id: string) => ({
  user_id,
  role_before: null,
  role_after: "admin" as const,
  change: "created_team" as const,
  actor_id: user_id,
});

/** The `joined` Role history row a person's first visit writes, with the Role they joined as and by whose hand. */
export const joinedRow = (user_id: string, role_after: Role, actor_id: string) => ({
  user_id,
  role_before: null,
  role_after,
  change: "joined" as const,
  actor_id,
});

/** The `left` Role history row a People read writes for someone who left the Clerk Organization, as a test reads it. */
export const leftRow = (user_id: string, role_before: Role) => ({
  user_id,
  role_before,
  role_after: null,
  change: "left" as const,
  actor_id: user_id,
});

const clerkRefuses = () =>
  Promise.reject(new Error("this test app has no Clerk: pass clerkOrganizations"));

/**
 * A Clerk seam for a test that doesn't look at Clerk: everyone joining holds a membership with no invitation metadata
 * (so a first visit joins as a Member), and every other call is refused (a Role change or an invitation answers 502; a
 * join's org:member reset logs it; a People read keeps everyone, and logs that it couldn't check them). A test's fake
 * spreads it and replaces the calls it looks at.
 */
export const noClerk: ClerkOrganizations = {
  setMembershipRole: clerkRefuses,
  invite: clerkRefuses,
  invitationsSince: clerkRefuses,
  invitedRole: async () => ({}),
  memberIds: clerkRefuses,
  pendingInvitations: clerkRefuses,
  revokeInvitation: clerkRefuses,
};

/** Clerk's Organization create and delete for a test that doesn't look at Team creation: both refused. */
const noTeamClerk: ClerkTeamOrganizations = { create: clerkRefuses, delete: clerkRefuses };

/** Clerk's calls for a test that doesn't look at deleting a Team or an account: every one refused. */
const noDeletionClerk: ClerkDeletion = {
  organizationName: clerkRefuses,
  deleteOrganization: clerkRefuses,
  organizationsOf: clerkRefuses,
  deleteUser: clerkRefuses,
};

/** Clerk's session task lookup for a test that doesn't look at pending sessions: refused. */
const noSessionTasks: SessionTasks = { currentTask: clerkRefuses };

/**
 * The app with a real Clerk verifier over `publicPem`, and the log lines it writes. With `withTeam`, the real members
 * module on it, calling `clerkOrganizations` (a fake) to keep Clerk's org:admin in step, and the real Findings module
 * with Guard's and Patch's move rules, as the start-up file wires them. It runs as on Cloud Run, so
 * a test picks the client's address with an X-Forwarded-For header. `mount` adds throwaway routes, behind the app's
 * own middleware.
 */
export function testApp(options: {
  publicPem: string;
  /** The built dashboard's folder; by default `dashboardDir()`'s two stand-in files. */
  dashboardDir?: string;
  checkHealth?: () => Promise<HealthBody>;
  withTeam?: WithTeam;
  clerkOrganizations?: ClerkOrganizations;
  /** How long the members module waits for Clerk; short in a test of Clerk not answering. */
  clerkTimeoutMs?: number;
  /** Config's authorized parties, as the invitation route reads them; the dashboard's origin by default. */
  authorizedParties?: string[];
  mount?: MountRoutes;
  /** Each module's scanner for `POST /api/scans`; none by default, as index.ts wires them in this slice. */
  scanners?: Scanners;
  /** The Scan Job starter; none by default, so a start answers 503. */
  startScanJob?: ScanJobStarter;
  /** The queued Scans, in place of the real ones on `withTeam`. */
  scans?: Scans;
  /** The members module, in place of the real one on `withTeam`. */
  members?: Members;
  /** Config's Team creators list (#723), as Team creation reads it; empty by default. */
  teamCreators?: string[];
  /**
   * Team creation's settings, Clerk and Discord check (spec #845). By default the `discord` limit with no Discord
   * server, so only `teamCreators` pass, and a Clerk that refuses every call.
   */
  teamCreation?: {
    limit?: TeamCreationLimit;
    discordServerId?: string;
    discordCheck?: DiscordChecker;
    clerk?: ClerkTeamOrganizations;
    /** Clerk's lookup of a pending session's task (#939); by default one that throws, so a pending session is refused. */
    sessionTasks?: SessionTasks;
    /** How long Team creation waits for Clerk; short in a test of Clerk not answering. */
    clerkTimeoutMs?: number;
    /** The rate limit's clock. */
    now?: () => number;
  };
  /** Each module's routes, such as Guard's; none by default. */
  moduleRoutes?: MountRoutes[];
  /** Each module's check of a start's Assets; none by default, so any Assets the body's shape allows are queued. */
  assetChecks?: AssetChecks;
  /** Vouch's reads for the Overview and the Level; by default no Catalogue on and not Audit-ready, so Quick. */
  audit?: AuditReads;
  /** Guard's session counts; by default the real ones on `withTeam`, or none (never Standard) without it. */
  agentSessions?: AgentSessionReads;
  /** A laptop user name's pseudonym, for linking; none by default, so a claim answers 503. */
  pseudonymOf?: AppDeps["pseudonymOf"];
  /** The Team's Privacy tier; by default Guard's hook settings on `withTeam`, as index.ts wires it. */
  privacyTierOf?: AppDeps["privacyTierOf"];
  /**
   * Whether a typed link checks for a Laptop profile, as index.ts wires it (#848); off by default, so a test types a
   * link for a person who holds one, as a typed link made before #848 stands.
   */
  holdsLaptopProfile?: boolean;
  /**
   * The leave step's close of a leaver's Device Findings, as index.ts wires it from Guard's Devices store (#1063); none
   * by default, so the leave step closes nothing.
   */
  closeLeaversDevices?: CloseLeaversDevices;
  /**
   * Feedback's pool (the app's role), Operators and Clerk email lookup (#1712), as index.ts wires them; none by default,
   * so its routes fail as with no database.
   */
  feedback?: { pool: pg.Pool; operators?: string[]; senderEmails?: SenderEmails };
  /**
   * Deleting a Team or an account (#1725): Clerk's calls, by default all refused, and the app's pool for the person's
   * rows outside row-level security (Feedback, Total spending); none by default, so those fail as with no database.
   */
  deletion?: { clerk?: ClerkDeletion; pool?: pg.Pool };
}) {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line));
  const { withTeam } = options;
  const hookSettings = withTeam ? createHookSettings({ withTeam }) : undefined;
  const laptopProfiles = withTeam
    ? createLaptopProfiles({ withTeam, profileSecretsKey: randomBytes(32) })
    : undefined;
  const members =
    options.members ??
    (options.withTeam
      ? createMembers({
          withTeam: options.withTeam,
          clerkOrganizations: options.clerkOrganizations ?? noClerk,
          logger,
          clerkTimeoutMs: options.clerkTimeoutMs,
          giveInvitedProfile: laptopProfiles?.giveInvited,
          holdsLaptopProfile: options.holdsLaptopProfile
            ? laptopProfiles?.holdsLaptopProfile
            : undefined,
          closeLeaversDevices: options.closeLeaversDevices,
        })
      : noMembers);
  const app = createApp(
    {
      logger,
      verifySessionToken: createClerkVerifier({
        secretKey: "unused-in-tests",
        jwtKey: options.publicPem,
        authorizedParties: [DASHBOARD_ORIGIN],
      }),
      members,
      teamCreation: createTeamCreation({
        withTeam: options.withTeam ?? noDatabase,
        logger,
        clerk: options.teamCreation?.clerk ?? noTeamClerk,
        sessionTasks: options.teamCreation?.sessionTasks ?? noSessionTasks,
        teamCreators: options.teamCreators ?? [],
        limit: options.teamCreation?.limit ?? "discord",
        discordServerId: options.teamCreation?.discordServerId,
        discordCheck: options.teamCreation?.discordCheck,
        clerkTimeoutMs: options.teamCreation?.clerkTimeoutMs,
        now: options.teamCreation?.now,
      }),
      feedback: options.feedback
        ? createFeedback({
            pool: options.feedback.pool,
            operators: options.feedback.operators ?? [],
            senderEmails: options.feedback.senderEmails ?? { emailsOf: clerkRefuses },
            logger,
          })
        : { send: noDatabase, list: noDatabase, remove: noDatabase },
      deletion: createDeletion({
        withTeam: options.withTeam ?? noDatabase,
        pool: options.deletion?.pool ?? noPool,
        members,
        clerk: options.deletion?.clerk ?? noDeletionClerk,
        logger,
      }),
      findings: options.withTeam
        ? createFindings({ withTeam: options.withTeam, moveRules: MOVE_RULES })
        : noFindings,
      scans:
        options.scans ?? (options.withTeam ? createScans({ withTeam: options.withTeam }) : noScans),
      scanners: options.scanners ?? {},
      startScanJob: options.startScanJob,
      moduleRoutes: options.moduleRoutes ?? [],
      assetChecks: options.assetChecks ?? {},
      audit: options.audit ?? noCatalogueOn,
      agentSessions:
        options.agentSessions ??
        (options.withTeam
          ? createSessionActivity({ withTeam: options.withTeam })
          : noAgentSessions),
      behindCloudRun: true,
      checkHealth: options.checkHealth ?? (async () => healthy),
      frontendApiHost: FRONTEND_API_HOST,
      authorizedParties: options.authorizedParties ?? [DASHBOARD_ORIGIN],
      dashboardDir: options.dashboardDir ?? dashboardDir(),
      pseudonymOf: options.pseudonymOf,
      privacyTierOf: options.privacyTierOf ?? hookSettings?.privacyTier ?? noDatabase,
      laptopProfiles: laptopProfiles ?? { exists: noDatabase },
      firstDayStartOf: withTeam ? createFirstDayStart({ withTeam }) : noDatabase,
    },
    options.mount,
  );
  return { app, lines };
}

/** The log lines in `output` (a process's output, or a logger's lines joined), parsed. */
export function logEntries(output: string): Record<string, unknown>[] {
  return output
    .trim()
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

/** The error `promise` rejects with; a promise that resolves fails the test. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("the promise resolved");
}

/** What `promise` was refused with: its class's name and its words (undefined when it resolved). */
export async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  return error instanceof Error ? { name: error.name, message: error.message } : error;
}
