// Before the browser tests: a throwaway Postgres database with every migration and Patch's CVE snapshot loaded (as the
// release does, so a Product's save opens its CVE Findings), a key pair standing in for Clerk's, the dashboard built in
// Vite's `e2e` mode, and the real server process on a free port serving that build, each Scan Job it starts held for a
// moment first (`scan-job-start-delay.ts`). The server has the write app's settings, with a key pair made for the run,
// and it and its Scan Jobs reach GitHub only through the fake (`fake-github.ts`, installed by `fake-github-preload.ts`),
// which logs each of the server's calls to a file in a temporary folder (`E2E_FAKE_GITHUB_LOG`, handed to the server
// and the test workers; a Scan Job doesn't get it, so the fake refuses its writes). Every Team is written with its
// Admin (`writeTeams`), then Acme, Bluebird, Cedar, Dahlia, Elm and Fir are opened through the API as their Admins
// would (each Team's Member joins too); everyone opened here has their first day read as well, so none makes a first
// visit (spec #561, story 6); each Admin's first day is hidden, so the header shows every page (#945), and so is Acme's
// Member Grace's, so she lands by Role at `/`, not on Me, where a shown first day lands anyone (spec #1275, story 5);
// Hazel's Mae is never opened, for Me's own test; Acme's Grace gets a Laptop profile, sealed with a profile secrets key
// made for the run and handed to the server (`seedGraceLaptopProfile`), so she can approve a laptop at /device; Kauri
// gets one given to no one, for People's Laptop profile select (`seedKauriLaptopProfile`); Larch's Lise gets one and
// her Admin Hertha none, for story 7's verified link (`seedLarchLaptopProfile`); Maple's Rachel gets one, for story 8's
// Devices on People (`seedMapleLaptopProfile`); Nikau gets one given to no one, for its Admin Vera's "Use on my laptop"
// on Setup (`seedNikauLaptopProfile`, #1222); Oak gets two given to no one, for its Admin Henrietta's give from a stale
// tab (`seedOakLaptopProfiles`, #1247); Pine gets none, for its Admin Cecilia to add one and use it on her laptop in
// one Save (#1267); Cedar gets two Repo Assets and a stale Guard Scan of them (`seedCedarRepos`); Dahlia gets one Repo
// Asset, a write grant and two Open Findings, for story 6's Fix PR and story 11's why-not line (`seedDahliaFixPr`);
// Fir gets one Repo Asset and a Guard Scan of it with an Open Finding under
// 1.3.3 for the Control card (`seedFirControl`); Ginkgo gets two hook tokens, issued 50 and 25 hours before the run
// (`seedGinkgoHookTokens`, handed to the test workers as `E2E_HOOK_TOKENS`), and the server a pseudonym key made for
// the run, so the hook endpoint stores events (story 7); Hazel gets a hook token at the Content tier and its Judge
// on its own model, a fake OpenAI-compatible server on 127.0.0.1 run here (`startHazelModel`), so a session it sends
// is judged without OpenRouter (story 9); the server reaches OpenRouter only through its fake (`fake-openrouter.ts`,
// installed by `fake-openrouter-preload.ts`), with a stand-in key, so Ask Warden answers with the fake's canned stream
// and the server's own requests are logged to `E2E_FAKE_OPENROUTER_LOG` as the GitHub fake does (spec #1072); any
// other Judge run's call gets the fake's 400, unlogged, as a Judge run is a child process the log's variable isn't
// handed on to; Ivy is opened by Irene, its Admin, and Jean, its Member, and never by
// Karen, whom the invitation tests invite and open Warden as (spec #561, stories 1 and 3), the server's Clerk calls
// answered by the Clerk fake (`fake-clerk.ts`, installed by `fake-clerk-preload.ts`), which logs them to
// `E2E_FAKE_CLERK_LOG` as the GitHub fake does, answers each Team's membership list from its people here
// (`E2E_FAKE_CLERK_PEOPLE`), leaves out whoever a test writes to `E2E_FAKE_CLERK_LEFT` (story 4), and adds whoever a
// test writes to `E2E_FAKE_CLERK_JOINED` (#1725); the server
// reaches Discord only through its fake (`fake-discord.ts`, installed by `fake-discord-preload.ts`), which logs to
// `E2E_FAKE_DISCORD_LOG` likewise and answers 503 to each token a test writes to `E2E_FAKE_DISCORD_DOWN` (spec #845),
// and the server's Discord check asks it about the fake's server (`WARDEN_DISCORD_SERVER_ID`, #855); the Team creators
// list (`WARDEN_TEAM_CREATORS`) holds Ruth, Marlyn, Rózsa and Florence, whom nothing here opens;
// Acme and Bluebird are then filled by the demo seed (`server/src/seed.ts`) without its demo Product
// (`--no-product`), so the Findings their tests count stay the demo ones. Returns the teardown: the server stopped,
// the database dropped, the build and the fakes' logs removed.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exportJWK, exportSPKI, generateKeyPair } from "jose";
import { createPool } from "../server/src/database.ts";
import { createFindings } from "../server/src/findings/index.ts";
import { createLogger } from "../server/src/log.ts";
import { writeCreatedTeam } from "../server/src/members.ts";
import { createHookSettings } from "../server/src/modules/guard/hook-settings.ts";
import { createJudgeModels } from "../server/src/modules/guard/judge-models.ts";
import { createLaptopProfiles } from "../server/src/modules/guard/laptop-profiles.ts";
import { createRepoAssets } from "../server/src/modules/guard/repo-assets.ts";
import { createWriteGrants } from "../server/src/modules/guard/write-grants.ts";
import { MOVE_RULES } from "../server/src/wiring.ts";
import { createWithTeam } from "../server/src/with-team.ts";
import {
  createMigratedTestDatabase,
  loadTestCveSnapshot,
  waitForPostgres,
} from "../server/test/databases.ts";
import { laptopProfileInput } from "../server/test/laptop-profile-fixtures.ts";
import { OWNER_PGPORT, refuseOwnerDatabase } from "../server/test/owner-database.ts";
import {
  ACME,
  ADA,
  ANNIE,
  BARBARA,
  BLUEBIRD,
  CEDAR,
  CEDAR_REPOS,
  DAHLIA,
  DAHLIA_REPO,
  DOROTHY,
  ELM,
  EVELYN,
  FIR,
  FIR_REPO,
  FLORENCE,
  FRANCES,
  FRONTEND_API_HOST,
  GINKGO,
  GRACE,
  GRETE,
  HAZEL,
  HAZEL_VERDICT,
  HEDY,
  IVY,
  JANE,
  JEAN,
  JOAN,
  CHIEN_SHIUNG,
  JUNIPER,
  KATHERINE,
  KAURI,
  KAURI_SHARED_LAPTOPS,
  LARCH,
  LARCH_LAPTOPS,
  LISE,
  LOIS,
  MAPLE,
  MAPLE_LAPTOPS,
  MARGARET,
  MARLYN,
  NIKAU,
  NIKAU_LAPTOPS,
  OAK,
  OAK_CONTRACTORS,
  OAK_LAPTOPS,
  PINE,
  RACHEL,
  RADIA,
  ROSALIND,
  ROZSA,
  RUTH,
  sessionToken,
  SOPHIE,
  type Person,
  type Team,
} from "./session.ts";
import { DISCORD_SERVER } from "./fake-discord.ts";
import { EDITH } from "./fake-clerk.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The Postgres the server's tests use: the PG* variables, or the compose database (refused outside CI unless asked). */
const postgres = {
  host: process.env.PGHOST ?? "127.0.0.1",
  port: process.env.PGPORT ?? OWNER_PGPORT,
  user: process.env.PGUSER ?? "warden",
  database: process.env.PGDATABASE ?? "warden",
};

/** Runs a command from the repo root to the end; throws with its output when it fails. */
function run(command: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} failed:\n${output}`)),
    );
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(),
      );
    });
  });
}

/** Starts `node server/src/index.ts` with only `env` (plus PATH and HOME), and waits for it to listen. */
async function startServer(env: Record<string, string>) {
  const { PATH = "", HOME = "" } = process.env;
  const child = spawn(process.execPath, ["server/src/index.ts"], {
    cwd: repoRoot,
    env: { PATH, HOME, ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  for (let i = 0; i < 200; i++) {
    if (output.includes('"message":"listening"')) return { child, exited };
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill();
  throw new Error(`the server didn't start:\n${output}`);
}

/** Runs `seed` with a `withTeam` on a one-connection warden_app pool to `database`, and ends the pool after it. */
async function withAppPool(
  connection: { host: string; port: number },
  database: string,
  seed: (withTeam: ReturnType<typeof createWithTeam>) => Promise<void>,
) {
  const pool = createPool(
    createLogger(() => {}),
    {
      ...connection,
      user: "warden_app",
      database,
      max: 1,
    },
  );
  try {
    await seed(createWithTeam(pool));
  } finally {
    await pool.end();
  }
}

/** Each of `teams` written through `writeCreatedTeam`, with its Admin, as warden_app inside withTeam (spec #845). */
async function writeTeams(
  connection: { host: string; port: number },
  database: string,
  teams: Team[],
) {
  await withAppPool(connection, database, async (withTeam) => {
    for (const team of teams) {
      await writeCreatedTeam(withTeam, { team: team.id, userId: team.admin.userId });
    }
  });
}

/**
 * Cedar's repos for story 2's Setup tests, as warden_app inside withTeam: its two Repo Assets, as Hedy's link of
 * installation 4242 would write them, and a Guard Scan of both queued 2 hours ago that never started.
 */
async function seedCedarRepos(connection: { host: string; port: number }, database: string) {
  await withAppPool(connection, database, async (withTeam) => {
    await createRepoAssets({ withTeam }).link(CEDAR.id, {
      installationId: 4242,
      linkedBy: HEDY.userId,
      repos: CEDAR_REPOS.map((ref, i) => ({ ref, githubId: i + 1 })),
    });
    // Written straight to the table, as the server's Scan tests do: `queued_at` is set once, on insert.
    await withTeam(CEDAR.id, (tx) =>
      tx
        .insertInto("scan_requests")
        .values({
          team_id: CEDAR.id,
          id: randomUUID(),
          module: "guard",
          assets: JSON.stringify(CEDAR_REPOS.map((ref) => ({ kind: "repo", ref }))),
          rules: ["guard/secret-in-repo"],
          requested_by: HEDY.userId,
          queued_at: new Date(Date.now() - 2 * 3_600_000),
        })
        .execute(),
    );
  });
}

/** The installation of the read app Dahlia's Repo Asset is linked through: not one Cedar's or the Setup tests' use. */
const DAHLIA_READ_INSTALLATION = 5150;

/** The installation of the write app Dahlia's grant names: not one Cedar's or the Setup tests' links use. */
const DAHLIA_WRITE_INSTALLATION = 5151;

/**
 * Dahlia's Fix PR for story 6, as warden_app inside withTeam: its one Repo Asset, as Dorothy's link of a read-app
 * installation would write it; a write grant on another installation, as Dorothy's would; and two fixable Open Findings
 * at `.claude/settings.json` on that Asset, from a Guard Scan reconciled as the demo seed's are: a
 * `guard/agent-can-read-env` one, for story 6's Fix PR and Ask Warden's story 3, and a `guard/blanket-bash-allow` one
 * that story 11 accepts and reopens, so story 3 never reads a Finding while it's Accepted (#1326).
 */
async function seedDahliaFixPr(connection: { host: string; port: number }, database: string) {
  await withAppPool(connection, database, async (withTeam) => {
    await createRepoAssets({ withTeam }).link(DAHLIA.id, {
      installationId: DAHLIA_READ_INSTALLATION,
      linkedBy: DOROTHY.userId,
      repos: [DAHLIA_REPO],
    });
    await createWriteGrants({ withTeam }).grant(DAHLIA.id, {
      installationId: DAHLIA_WRITE_INSTALLATION,
      grantedBy: DOROTHY.userId,
    });
    const path = ".claude/settings.json";
    const asset = { kind: "repo", ref: DAHLIA_REPO.ref } as const;
    await createFindings({ withTeam, moveRules: MOVE_RULES }).reconcile({
      id: "e2e-dahlia-guard-1",
      team: DAHLIA.id,
      module: "guard",
      started_at: new Date(Date.now() - 3_600_000).toISOString(),
      assets: [asset],
      rules: ["guard/agent-can-read-env", "guard/blanket-bash-allow"],
      observations: [
        {
          asset,
          rule_id: "guard/agent-can-read-env",
          location: { kind: "file", path },
          severity: "high",
          title: "The agent can read .env files",
          evidence: { summary: `permissions.allow in ${path} lets the agent read .env` },
        },
        {
          asset,
          rule_id: "guard/blanket-bash-allow",
          location: { kind: "file", path },
          severity: "high",
          title: "A broad Bash allow gets round the agent's deny rules",
          evidence: { summary: `permissions.allow in ${path} holds Bash(*)` },
        },
      ],
    });
  });
}

/** The installation Fir's Repo Asset is linked through: not one another Team's or the Setup tests' links use. */
const FIR_INSTALLATION = 5250;

/**
 * Fir's Control card for spec #341 (slice 7a), as warden_app inside withTeam: its one Repo Asset, as Frances's link
 * would write it, and a Guard Scan of it an hour ago under both of 1.3.3's Rules, reconciled as the demo seed's are,
 * with one Open `guard/unapproved-ai-tool` Finding: one Rule is Partly evidenced and the other Evidenced, so 1.3.3 is
 * Partly evidenced, "1 Open Finding on 1 Repo".
 */
async function seedFirControl(connection: { host: string; port: number }, database: string) {
  await withAppPool(connection, database, async (withTeam) => {
    await createRepoAssets({ withTeam }).link(FIR.id, {
      installationId: FIR_INSTALLATION,
      linkedBy: FRANCES.userId,
      repos: [FIR_REPO],
    });
    const asset = { kind: "repo", ref: FIR_REPO.ref } as const;
    await createFindings({ withTeam, moveRules: MOVE_RULES }).reconcile({
      id: "e2e-fir-guard-1",
      team: FIR.id,
      module: "guard",
      started_at: new Date(Date.now() - 3_600_000).toISOString(),
      assets: [asset],
      rules: ["guard/unapproved-ai-tool", "guard/mcp-server-unpinned"],
      observations: [
        {
          asset,
          rule_id: "guard/unapproved-ai-tool",
          location: { kind: "file", path: ".cursor" },
          severity: "medium",
          title: "Another AI tool's config is in the repo",
          evidence: { summary: "Cursor config in 1 path (.cursor/rules)." },
        },
      ],
    });
  });
}

/**
 * Ginkgo's hook tokens for story 7, as warden_app inside withTeam: one issued 50 hours ago and the next 25 hours ago, as
 * Barbara's rotations then would have written them. The older stopped working an hour ago, 24 hours after the newer.
 */
async function seedGinkgoHookTokens(
  connection: { host: string; port: number },
  database: string,
): Promise<{ issued50hAgo: string; issued25hAgo: string }> {
  const tokens: string[] = [];
  await withAppPool(connection, database, async (withTeam) => {
    for (const hoursAgo of [50, 25]) {
      const settings = createHookSettings({
        withTeam,
        now: () => Date.now() - hoursAgo * 3_600_000,
      });
      tokens.push((await settings.issueToken(GINKGO.id, { issuedBy: BARBARA.userId })).token);
    }
  });
  const [issued50hAgo, issued25hAgo] = tokens as [string, string];
  return { issued50hAgo, issued25hAgo };
}

/**
 * Grace's Laptop profile for the Guard Local spec's story 6 (#809), as warden_app inside withTeam: an Acme profile made
 * and given to her as Ada's would be, sealed with the run's `profileSecretsKey`, so her approval at `/device` links her
 * laptop. Ada, Acme's Admin, has none: approving a code, she's told to ask for one.
 */
async function seedGraceLaptopProfile(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const store = createLaptopProfiles({ withTeam, profileSecretsKey });
    const created = await store.create(
      ACME.id,
      laptopProfileInput({ name: "Acme laptops" }),
      ADA.userId,
    );
    if (created.kind !== "created") throw new Error(`Acme's Laptop profile: ${created.kind}`);
    const given = await store.give(ACME.id, GRACE.userId, created.profile.id, ADA.userId);
    if (given !== "given") throw new Error(`Grace's Laptop profile: ${given}`);
  });
}

/**
 * Larch's "Larch laptops" for the Guard Local spec's story 7 (#849), as warden_app inside withTeam: made as Hertha's
 * would be and given to Lise, so she approves a laptop login at /device (e2e/verified-link.spec.ts), and Hertha, with
 * none, may type a laptop user name in on her Me.
 */
async function seedLarchLaptopProfile(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const store = createLaptopProfiles({ withTeam, profileSecretsKey });
    const created = await store.create(
      LARCH.id,
      laptopProfileInput({ name: LARCH_LAPTOPS }),
      LARCH.admin.userId,
    );
    if (created.kind !== "created") throw new Error(`Larch's Laptop profile: ${created.kind}`);
    const given = await store.give(LARCH.id, LISE.userId, created.profile.id, LARCH.admin.userId);
    if (given !== "given") throw new Error(`Lise's Laptop profile: ${given}`);
  });
}

/**
 * Maple's "Maple laptops" for the Guard Local spec's story 8 (#896), as warden_app inside withTeam: made as Emmy's
 * would be and given to Rachel and Jane, so they approve their laptops' logins at /device (e2e/devices.spec.ts, and
 * e2e/device-leaver.spec.ts for story 18, #1160), and to Emmy herself, so her Guard card on Me has the Connect step
 * (e2e/connect-laptop.spec.ts, #1214).
 */
async function seedMapleLaptopProfile(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const store = createLaptopProfiles({ withTeam, profileSecretsKey });
    const created = await store.create(
      MAPLE.id,
      laptopProfileInput({ name: MAPLE_LAPTOPS }),
      MAPLE.admin.userId,
    );
    if (created.kind !== "created") throw new Error(`Maple's Laptop profile: ${created.kind}`);
    const given = await store.give(MAPLE.id, RACHEL.userId, created.profile.id, MAPLE.admin.userId);
    if (given !== "given") throw new Error(`Rachel's Laptop profile: ${given}`);
    const janes = await store.give(MAPLE.id, JANE.userId, created.profile.id, MAPLE.admin.userId);
    if (janes !== "given") throw new Error(`Jane's Laptop profile: ${janes}`);
    const emmys = await store.give(
      MAPLE.id,
      MAPLE.admin.userId,
      created.profile.id,
      MAPLE.admin.userId,
    );
    if (emmys !== "given") throw new Error(`Emmy's Laptop profile: ${emmys}`);
  });
}

/**
 * Kauri's "Kauri shared laptops" for the Guard Local spec's story 2 (#818), as warden_app inside withTeam: made as
 * Rosalind's would be and given to no one, so People's test (e2e/laptop-profile-people.spec.ts) gives it from a row and
 * sends it with an invitation. Setup's own test (e2e/laptop-profiles.spec.ts) adds its profiles beside it.
 */
async function seedKauriLaptopProfile(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const created = await createLaptopProfiles({ withTeam, profileSecretsKey }).create(
      KAURI.id,
      laptopProfileInput({ name: KAURI_SHARED_LAPTOPS }),
      ROSALIND.userId,
    );
    if (created.kind !== "created") throw new Error(`Kauri's Laptop profile: ${created.kind}`);
  });
}

/**
 * Nikau's "Nikau laptops" for story 4 from Setup (#1222), as warden_app inside withTeam: made as Vera's would be and
 * given to no one, so Vera, its Admin, gives it to herself with Setup's "Use on my laptop" (e2e/laptop-profiles.spec.ts).
 */
async function seedNikauLaptopProfile(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const created = await createLaptopProfiles({ withTeam, profileSecretsKey }).create(
      NIKAU.id,
      laptopProfileInput({ name: NIKAU_LAPTOPS }),
      NIKAU.admin.userId,
    );
    if (created.kind !== "created") throw new Error(`Nikau's Laptop profile: ${created.kind}`);
  });
}

/**
 * Oak's two Laptop profiles for Setup's give from a stale tab (#1247), as warden_app inside withTeam: made as
 * Henrietta's would be and given to no one, so she gives herself one in one tab and is refused the other in a second
 * (e2e/laptop-profiles.spec.ts).
 */
async function seedOakLaptopProfiles(
  connection: { host: string; port: number },
  database: string,
  profileSecretsKey: Buffer,
) {
  await withAppPool(connection, database, async (withTeam) => {
    const store = createLaptopProfiles({ withTeam, profileSecretsKey });
    for (const name of [OAK_LAPTOPS, OAK_CONTRACTORS]) {
      const created = await store.create(OAK.id, laptopProfileInput({ name }), OAK.admin.userId);
      if (created.kind !== "created") throw new Error(`Oak's ${name}: ${created.kind}`);
    }
  });
}

/**
 * Hazel's own Judge model for story 9: a fake OpenAI-compatible server on 127.0.0.1, answering every chat completion
 * with `HAZEL_VERDICT`, as a JSON-schema answer would. Nothing leaves the machine. Its URL, and the close.
 */
async function startHazelModel(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({ broken_rules: [HAZEL_VERDICT] }),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/**
 * Hazel's hook for story 9, as warden_app inside withTeam: a hook token at the Content tier and its own Judge model at
 * `modelUrl`, as Radia's issue, tier pick and model save would write them. The token.
 */
async function seedHazelHook(
  connection: { host: string; port: number },
  database: string,
  modelUrl: string,
): Promise<string> {
  let token = "";
  await withAppPool(connection, database, async (withTeam) => {
    const settings = createHookSettings({ withTeam });
    ({ token } = await settings.issueToken(HAZEL.id, { issuedBy: RADIA.userId }));
    await settings.setPrivacyTier(HAZEL.id, { tier: "content", setBy: RADIA.userId });
    await createJudgeModels({ withTeam }).set(HAZEL.id, {
      url: modelUrl,
      model: "e2e-fake-judge",
      setBy: RADIA.userId,
    });
  });
  return token;
}

export default async function globalSetup() {
  const cleanup: (() => Promise<unknown> | void)[] = [];
  const teardown = async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  };
  try {
    refuseOwnerDatabase(postgres.port, "pnpm e2e"); // outside CI, unless asked (#286)
    const connection = { ...postgres, port: Number(postgres.port) };
    await waitForPostgres(connection); // a container started just before the run (#236)
    const database = await createMigratedTestDatabase(connection);
    cleanup.push(database.drop);
    // As warden_migrate, before the server starts: what the release does after migrating.
    await loadTestCveSnapshot(database.name, connection);

    const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });

    const dashboard = mkdtempSync(join(tmpdir(), "warden-e2e-dashboard-"));
    cleanup.push(() => rmSync(dashboard, { recursive: true, force: true }));
    await run("pnpm", [
      "--filter",
      "@warden/dashboard",
      "exec",
      "vite",
      "build",
      "--mode",
      "e2e",
      "--outDir",
      dashboard,
      "--emptyOutDir",
    ]);

    // The fake's log, which the server appends to and the test workers read.
    const fakeGitHub = mkdtempSync(join(tmpdir(), "warden-e2e-github-"));
    cleanup.push(() => rmSync(fakeGitHub, { recursive: true, force: true }));
    const githubLog = join(fakeGitHub, "calls.jsonl");
    writeFileSync(githubLog, "");
    // The Clerk fake's log, likewise (`fake-clerk.ts`).
    const fakeClerk = mkdtempSync(join(tmpdir(), "warden-e2e-clerk-"));
    cleanup.push(() => rmSync(fakeClerk, { recursive: true, force: true }));
    const clerkLog = join(fakeClerk, "calls.jsonl");
    writeFileSync(clerkLog, "");
    // Who has left their Clerk Organization, one user id a line: a test appends to it, and the fake reads it on each
    // membership list (story 4).
    const clerkLeft = join(fakeClerk, "left.txt");
    writeFileSync(clerkLeft, "");
    // Who has joined an Organization, one `<organization id> <user id>` a line, likewise (#1725).
    const clerkJoined = join(fakeClerk, "joined.txt");
    writeFileSync(clerkJoined, "");
    // The Discord fake's log, likewise (`fake-discord.ts`), and whose Discord is down, one token a line: a test appends
    // its own person's token, so Discord stays up for every other test, and the fake reads it on each call.
    const fakeDiscord = mkdtempSync(join(tmpdir(), "warden-e2e-discord-"));
    cleanup.push(() => rmSync(fakeDiscord, { recursive: true, force: true }));
    const discordLog = join(fakeDiscord, "calls.jsonl");
    writeFileSync(discordLog, "");
    const discordDown = join(fakeDiscord, "down.txt");
    writeFileSync(discordDown, "");
    // The OpenRouter fake's log, likewise (`fake-openrouter.ts`).
    const fakeOpenRouter = mkdtempSync(join(tmpdir(), "warden-e2e-openrouter-"));
    cleanup.push(() => rmSync(fakeOpenRouter, { recursive: true, force: true }));
    const openRouterLog = join(fakeOpenRouter, "calls.jsonl");
    writeFileSync(openRouterLog, "");
    // Each Team the setup opens, and so each Organization the Clerk fake lists people for: `open` refuses any other.
    const teams: Team[] = [
      ACME,
      BLUEBIRD,
      CEDAR,
      DAHLIA,
      ELM,
      FIR,
      GINKGO,
      HAZEL,
      IVY,
      JUNIPER,
      KAURI,
      LARCH,
      MAPLE,
      NIKAU,
      OAK,
      PINE,
    ];
    const clerkPeople = Object.fromEntries(
      teams.map((team) => [team.id, team.people.map((person) => person.userId)]),
    );
    // The write app's key for this run: only the fake ever sees what it signs.
    const writeAppKey = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    const preload = (file: string) => `--import=${pathToFileURL(join(repoRoot, file)).href}`;

    const db = {
      PGHOST: postgres.host,
      PGPORT: postgres.port,
      PGUSER: "warden_app",
      PGDATABASE: database.name,
    };
    const jwtKey = await exportSPKI(publicKey);
    // The Laptop profiles' secrets key for this run: the server opens what Grace's profile seed seals with it (#809).
    const profileSecretsKey = randomBytes(32);
    // A free port can be taken by another process before the server binds it: then once more, on another.
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let origin = "";
    for (let attempt = 1; server === undefined; attempt++) {
      const port = await freePort();
      origin = `http://127.0.0.1:${port}`;
      try {
        server = await startServer({
          ...db,
          PORT: String(port),
          // Never sent: the stand-in's tokens are checked with CLERK_JWT_KEY, and the Backend API calls (a first visit's,
          // an invitation's) answer from the Clerk fake (`fake-clerk.ts`, installed by `fake-clerk-preload.ts`).
          CLERK_SECRET_KEY: "sk_test_unused_by_the_browser_tests",
          E2E_FAKE_CLERK_LOG: clerkLog,
          E2E_FAKE_CLERK_PEOPLE: JSON.stringify(clerkPeople),
          E2E_FAKE_CLERK_LEFT: clerkLeft,
          E2E_FAKE_CLERK_JOINED: clerkJoined,
          CLERK_JWT_KEY: jwtKey,
          VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(`${FRONTEND_API_HOST}$`).toString("base64")}`,
          CLERK_AUTHORIZED_PARTIES: origin,
          WARDEN_DASHBOARD_DIR: dashboard,
          // The write app, through the fake: its client secret is never sent, as no test signs in through it.
          GITHUB_WRITE_APP_CLIENT_ID: "Iv23li-e2e-writer",
          GITHUB_WRITE_APP_CLIENT_SECRET: "e2e-write-app-secret-unused",
          GITHUB_WRITE_APP_PRIVATE_KEY: writeAppKey,
          E2E_FAKE_GITHUB_LOG: githubLog,
          E2E_FAKE_DISCORD_LOG: discordLog,
          E2E_FAKE_DISCORD_DOWN: discordDown,
          // A stand-in, never a real key: every OpenRouter call is answered by the fake (`fake-openrouter.ts`). Ask
          // Warden's route needs a key to answer, and it's handed on to Judge runs too (`JUDGE_VARIABLES`).
          OPENROUTER_API_KEY: "e2e-openrouter-key-unused",
          E2E_FAKE_OPENROUTER_LOG: openRouterLog,
          // The Team creation limit is `discord` (its default), on the fake's server, so a Create runs the Discord
          // check (#855).
          WARDEN_DISCORD_SERVER_ID: DISCORD_SERVER.id,
          // The Team creators list: Ruth, in no Team and none of the Discord fake's people, so the Name your Team tests
          // have someone the list lets in (spec #845, story 3); and Marlyn, likewise, whose new Team's Admin skips
          // inviting on Me (e2e/me.spec.ts, #1533); and Rózsa and Florence, likewise, whose Teams the deletion tests
          // make (e2e/deletion.spec.ts, #1725).
          WARDEN_TEAM_CREATORS: [RUTH, MARLYN, ROZSA, FLORENCE].map((p) => p.userId).join(","),
          // The Operators list (#1712): Edith alone, in no Team, so e2e/feedback.spec.ts reads and deletes Feedback
          // as her, and everyone else, Admins included, gets the Feedback page's 404.
          WARDEN_OPERATORS: EDITH.userId,
          // A key made for this run, so the hook endpoint stores events (story 7): no other copy of it exists.
          WARDEN_PSEUDONYM_KEY: randomBytes(32).toString("hex"),
          WARDEN_PROFILE_SECRETS_KEY: profileSecretsKey.toString("hex"),
          // The Judge's model URL rule lets an Admin name localhost: Hazel's own-model Judge, seeded here, calls its
          // fake model on 127.0.0.1 (story 9), and `PUT /api/judge/model` may still save one (Setup's section is
          // hidden, spec #1072 Q16).
          WARDEN_JUDGE_LOCALHOST: "1",
          // Handed on to each Scan Job: the fake in both, and the delay, which holds a Scan Job before it runs and
          // lets the server run at once.
          NODE_OPTIONS: [
            preload("e2e/fake-github-preload.ts"),
            preload("e2e/fake-clerk-preload.ts"),
            preload("e2e/fake-discord-preload.ts"),
            preload("e2e/fake-openrouter-preload.ts"),
            preload("e2e/scan-job-start-delay.ts"),
          ].join(" "),
        });
      } catch (error) {
        if (attempt > 1 || !String(error).includes("EADDRINUSE")) throw error;
      }
    }
    cleanup.push(async () => {
      server!.child.kill();
      await server!.exited;
    });

    // Each Team is written as Warden writes one, with its Admin (spec #845): opening Warden never creates a Team.
    await writeTeams(connection, database.name, teams);
    // Opening Warden as each Team's Admin reads their first day; Grace's first visit joins Acme as a Member, and
    // Margaret's joins Bluebird as one. Each then reads the Me page's first day, as their first visit's Me page would,
    // so none makes a first visit: only a person never opened here does (e2e/me.spec.ts). A shown first day (any Role)
    // lands on Me at `/` (spec #1275, story 5), so the Admins and Grace, whose first days are hidden below, land by Role
    // (Admin → Overview, Member → Findings), and every other seeded Member lands on Me.
    const open = async (
      person: Person,
      team: Team,
      role: "admin" | "member",
      { hideFirstDay = role === "admin" } = {},
    ) => {
      if (!teams.includes(team)) {
        throw new Error(`${team.name} isn't in teams: add it, so the Clerk fake lists its people`);
      }
      const token = await sessionToken(privateKey, origin, person, team, role);
      for (const path of ["/api/me", "/api/me/first-day"]) {
        const res = await fetch(`${origin}${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok)
          throw new Error(`opening ${team.name} as ${person.userId}: ${path} ${res.status}`);
      }
      // An Admin's first day narrows the header until it's hidden (#945): these Admins have hidden theirs, so every
      // test sees the six page links. A creator's own new Team shows it (e2e/name-your-team.spec.ts). Anyone whose
      // first day shows lands on Me (spec #1275, story 5), so the Member the tests land at `/` has hidden hers too.
      if (hideFirstDay) {
        const res = await fetch(`${origin}/api/me/first-day`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ dismissed: true }),
        });
        if (!res.ok)
          throw new Error(`hiding ${person.userId}'s first day in ${team.name}: ${res.status}`);
      }
    };
    await open(ACME.admin, ACME, "admin");
    // Grace is the Member the tests land at `/` (findings.spec.ts, ask-warden.spec.ts, landing.spec.ts), so her first
    // day is hidden and she lands on Findings; every other seeded Member's shows.
    await open(GRACE, ACME, "member", { hideFirstDay: true });
    // Grace approves her laptop's code at /device (e2e/device-login.spec.ts): that needs a Laptop profile (#809).
    await seedGraceLaptopProfile(connection, database.name, profileSecretsKey);
    await open(BLUEBIRD.admin, BLUEBIRD, "admin");
    await open(MARGARET, BLUEBIRD, "member");
    // Cedar gets no demo seed: the Products tests create its Products, and their saves open its CVE Findings.
    await open(CEDAR.admin, CEDAR, "admin");
    await open(KATHERINE, CEDAR, "member");
    await seedCedarRepos(connection, database.name);
    // Dahlia is story 6's alone (e2e/fix-pr.spec.ts): Annie, its Member, opens the Fix PR.
    await open(DAHLIA.admin, DAHLIA, "admin");
    await open(ANNIE, DAHLIA, "member");
    await seedDahliaFixPr(connection, database.name);
    // Elm is spec #341's stories 8 and 9's alone (e2e/overview.spec.ts): no seed, no Scan.
    await open(ELM.admin, ELM, "admin");
    await open(EVELYN, ELM, "member");
    // Fir is the Control card's (e2e/control-card.spec.ts): Joan, its Member, reads the review. e2e/me.spec.ts signs in
    // as Joan too, and opens Fir's Findings with her first day hidden (#1553): it changes no Finding, but leaves her
    // findingsSeen set.
    await open(FIR.admin, FIR, "admin");
    await open(JOAN, FIR, "member");
    await seedFirControl(connection, database.name);
    // Grete, Fir's Lead (e2e/me.spec.ts, spec #1275 story 3): opened as a Member, then made a Lead by Frances, as People
    // would; her first day still shows.
    await open(GRETE, FIR, "member");
    {
      const token = await sessionToken(privateKey, origin, FRANCES, FIR, "admin");
      const res = await fetch(`${origin}/api/team/members/${GRETE.userId}/role`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "lead" }),
      });
      if (!res.ok) throw new Error(`making ${GRETE.userId} Fir's Lead: ${res.status}`);
    }
    // Ginkgo is story 7's alone (e2e/hook.spec.ts): two hook tokens, issued 50 and 25 hours ago.
    await open(BARBARA, GINKGO, "admin");
    const hookTokens = await seedGinkgoHookTokens(connection, database.name);
    // Hazel is story 9's alone (e2e/agent-session.spec.ts): a hook token, and its Judge on its own fake model.
    await open(RADIA, HAZEL, "admin");
    await open(SOPHIE, HAZEL, "member");
    const hazelModel = await startHazelModel();
    cleanup.push(hazelModel.close);
    const hazelToken = await seedHazelHook(connection, database.name, hazelModel.url);
    // Ivy is the People spec's alone: Karen, invited there (e2e/invitation.spec.ts), opens Warden in the test, not here;
    // Jean, its Member, leaves its Clerk Organization in e2e/people-left.spec.ts.
    await open(IVY.admin, IVY, "admin");
    await open(JEAN, IVY, "member");
    // Juniper is story 9's alone (e2e/people-link.spec.ts): Lois links her laptop there, and Lynn clears it.
    await open(JUNIPER.admin, JUNIPER, "admin");
    await open(LOIS, JUNIPER, "member");
    // Kauri is Guard Local's alone: story 1's Laptop profiles are made in its test (e2e/laptop-profiles.spec.ts), and
    // story 2's (e2e/laptop-profile-people.spec.ts) gives "Kauri shared laptops", made here.
    await open(KAURI.admin, KAURI, "admin");
    await open(CHIEN_SHIUNG, KAURI, "member");
    await seedKauriLaptopProfile(connection, database.name, profileSecretsKey);
    // Larch is story 7's alone (e2e/verified-link.spec.ts): Hertha types a user name in, and Lise's laptop login claims it.
    await open(LARCH.admin, LARCH, "admin");
    await open(LISE, LARCH, "member");
    await seedLarchLaptopProfile(connection, database.name, profileSecretsKey);
    // Maple is the Devices' alone: Rachel's laptops log in and report, and Emmy changes their kind (e2e/devices.spec.ts);
    // Jane's laptop logs in, and she leaves (e2e/device-leaver.spec.ts).
    await open(MAPLE.admin, MAPLE, "admin");
    await open(RACHEL, MAPLE, "member");
    await open(JANE, MAPLE, "member");
    await seedMapleLaptopProfile(connection, database.name, profileSecretsKey);
    // Nikau is story 4 from Setup's alone (e2e/laptop-profiles.spec.ts): Vera gives herself its one profile there.
    await open(NIKAU.admin, NIKAU, "admin");
    await seedNikauLaptopProfile(connection, database.name, profileSecretsKey);
    // Oak is Setup's give from a stale tab alone (e2e/laptop-profiles.spec.ts, #1247): Henrietta gives herself one of
    // its two profiles in one tab, and is refused the other in a second.
    await open(OAK.admin, OAK, "admin");
    await seedOakLaptopProfiles(connection, database.name, profileSecretsKey);
    // Pine is the add form's "Use this profile on my laptop" alone (e2e/laptop-profiles.spec.ts, #1267): Cecilia, who
    // holds none, adds one and uses it on her laptop in one Save.
    await open(PINE.admin, PINE, "admin");
    for (const team of [ACME, BLUEBIRD]) {
      await run(process.execPath, ["server/src/seed.ts", team.id, "--no-product"], {
        ...db,
        WARDEN_SEED_DEMO: database.name,
      });
    }

    process.env.E2E_BASE_URL = origin;
    process.env.E2E_FAKE_GITHUB_LOG = githubLog;
    process.env.E2E_FAKE_CLERK_LOG = clerkLog;
    process.env.E2E_FAKE_CLERK_LEFT = clerkLeft;
    process.env.E2E_FAKE_CLERK_JOINED = clerkJoined;
    process.env.E2E_FAKE_DISCORD_LOG = discordLog;
    process.env.E2E_FAKE_DISCORD_DOWN = discordDown;
    process.env.E2E_FAKE_OPENROUTER_LOG = openRouterLog;
    process.env.E2E_SIGNING_JWK = JSON.stringify(await exportJWK(privateKey));
    process.env.E2E_HOOK_TOKENS = JSON.stringify(hookTokens);
    process.env.E2E_HAZEL_HOOK_TOKEN = hazelToken;
    // For e2e/me.spec.ts, which reads the pseudonym the hook stored, as warden_app inside withTeam.
    process.env.E2E_DATABASE = JSON.stringify({
      host: connection.host,
      port: connection.port,
      database: database.name,
    });
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
