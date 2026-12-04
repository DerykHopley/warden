// The real server process: its configuration check at start-up, staying up when the database is gone, shutting down
// cleanly, the modules it wires in, and wiring the GitHub client when its settings are given.
import { randomUUID } from "node:crypto";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type pg from "pg";
import { ControlsBody, FindingsBody, OverviewBody } from "@warden/contracts";
import { createRepoAssets } from "../src/modules/guard/repo-assets.ts";
import { createTeamCatalogues } from "../src/modules/vouch/team-catalogues.ts";
import { createWithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { type Attach, failureReport } from "./failure-report.ts";
import {
  activeOrganization,
  ADMIN,
  gitHubAppKey,
  linkRepos,
  newTeam,
  repoRef,
  seedProduct,
  seedTeam,
  sessionToken,
  testKey,
  testPublishableKey,
} from "./helpers.ts";
import { closedPort, silentServer } from "./ports.ts";
import { pgConnection, startServer as start, waitForListening } from "./server-process.ts";

/**
 * A server's environment: the test Clerk settings, the `database` settings, any free port (PORT 0), then `extra`. The
 * server names the port it took: a port picked here and released could be taken by another file's socket first (#1056).
 */
function serverEnv(database: Record<string, string>, extra: Record<string, string> = {}) {
  return {
    CLERK_SECRET_KEY: "clerk-secret-value",
    VITE_CLERK_PUBLISHABLE_KEY: testPublishableKey,
    ...database,
    PORT: "0",
    ...extra,
  };
}

/** Database settings whose database refuses connections. */
async function noDatabaseEnv() {
  return {
    PGHOST: "127.0.0.1",
    PGPORT: String(await closedPort()),
    PGUSER: "warden",
    PGDATABASE: "warden",
  };
}

/**
 * A server with `serverEnv(database, extra)`, once it's listening, with the port it took. `attach` (a
 * `failureReport`'s) keeps the server's output for the test's failure.
 */
async function startWith(
  database: Record<string, string>,
  extra: Record<string, string> = {},
  attach?: Attach,
) {
  const server = start(serverEnv(database, extra));
  attach?.("the server's output", server.output);
  const port = await waitForListening(server.output, server.closed);
  return { ...server, port };
}

/** A server on the suite's database as warden_app, with `CLERK_JWT_KEY` set to `publicPem`. */
function startAsApp(publicPem: string, attach?: Attach) {
  return startWith(
    { ...pgConnection(), PGUSER: "warden_app", PGDATABASE: inject("testDatabase") },
    { CLERK_JWT_KEY: publicPem },
    attach,
  );
}

/** A server whose database refuses connections, listening on a spare port. */
async function startWithoutDatabase() {
  return startWith(await noDatabaseEnv());
}

describe("start-up", () => {
  it("exits 1 naming a missing required variable", async () => {
    const server = start({
      VITE_CLERK_PUBLISHABLE_KEY: testPublishableKey,
      PGHOST: "127.0.0.1",
      PGUSER: "warden",
      PGDATABASE: "warden",
    });

    expect(await server.exited).toBe(1);
    const entry = JSON.parse(server.output().trim().split("\n").at(-1) ?? "");
    expect(entry).toMatchObject({ severity: "ERROR", variables: ["CLERK_SECRET_KEY"] });
  });

  it("stays up and answers 503 while the database can't be reached", async () => {
    const server = await startWithoutDatabase();

    const res = await fetch(`http://127.0.0.1:${server.port}/api/health`);

    expect(res.status).toBe(503);
    expect(server.child.exitCode).toBeNull();
  });

  // The modules' routes are wired in index.ts: an unwired one would answer the API's 404.
  it("mounts Guard's routes: GET /api/repos asks for a sign-in", async () => {
    const server = await startWithoutDatabase();

    const res = await fetch(`http://127.0.0.1:${server.port}/api/repos`);

    expect(res.status).toBe(401);
  });

  it("mounts the hook routes: GET /api/hook asks for a sign-in", async () => {
    const server = await startWithoutDatabase();

    const res = await fetch(`http://127.0.0.1:${server.port}/api/hook`);

    expect(res.status).toBe(401);
  });

  // Vouch's routes read the Catalogue loaded at start-up; a load error would have stopped the server before it listened.
  it("mounts Vouch's routes: GET /api/vouch/catalogues asks for a sign-in", async () => {
    const server = await startWithoutDatabase();

    const res = await fetch(`http://127.0.0.1:${server.port}/api/vouch/catalogues`);

    expect(res.status).toBe(401);
  });

  // The review route is mounted with the review store wired (spec #341, slice 3).
  it("mounts Vouch's review route: POST .../controls/:ref/reviews asks for a sign-in", async () => {
    const server = await startWithoutDatabase();

    const res = await fetch(
      `http://127.0.0.1:${server.port}/api/vouch/catalogues/vda-isa-2027.1/controls/1.3.3/reviews`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome: "confirm" }),
      },
    );

    expect(res.status).toBe(401);
  });

  // A port picked and released can be taken by another file's socket before the server listens on it (#1056): the
  // server then exits, and the wait for it says so at once, with its output, rather than running out the test's time.
  it("exits naming EADDRINUSE when its port is taken, and the start-up wait says so at once", async () => {
    const taken = await silentServer();
    try {
      const server = start(serverEnv(await noDatabaseEnv(), { PORT: String(taken.port) }));

      await expect(waitForListening(server.output, server.closed)).rejects.toThrow(
        /exited with code 1 before listening[\s\S]*EADDRINUSE/,
      );
    } finally {
      await taken.close();
    }
  });

  it("exits 0 on SIGTERM", async () => {
    const server = await startWithoutDatabase();

    server.child.kill("SIGTERM");

    expect(await server.exited).toBe(0);
  });
});

describe("start-up with or without the GitHub app's settings", () => {
  let key: CryptoKey;
  let publicPem: string;
  let pool: pg.Pool;

  beforeAll(async () => {
    ({ privateKey: key, publicPem } = await testKey());
    pool = poolAs("warden_app", inject("testDatabase"));
  });

  afterAll(async () => {
    await pool.end();
  });

  const GITHUB_APP = {
    GITHUB_APP_CLIENT_ID: "Iv23li-the-client-id",
    GITHUB_APP_CLIENT_SECRET: "the-client-secret-value",
    GITHUB_APP_PRIVATE_KEY: gitHubAppKey(),
  };

  /**
   * An Admin's link with an empty body, to a server on the suite's database as warden_app: the route refuses the body
   * (400) when GitHub is set up, before any call to GitHub, and answers 503 when it isn't.
   */
  async function linkStatus(env: Record<string, string>) {
    const server = await startWith(
      {
        PGHOST: process.env.PGHOST ?? "",
        PGPORT: process.env.PGPORT ?? "",
        PGUSER: "warden_app",
        PGDATABASE: inject("testDatabase"),
        ...(process.env.PGPASSWORD ? { PGPASSWORD: process.env.PGPASSWORD } : {}),
      },
      { CLERK_JWT_KEY: publicPem, ...env },
    );
    const team = await newTeam(createWithTeam(pool));
    const token = await sessionToken(key, ADMIN, 60, activeOrganization(team));
    const res = await fetch(`http://127.0.0.1:${server.port}/api/github/installations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    return res.status;
  }

  it("builds the GitHub client when GITHUB_APP_* are set: the link route doesn't answer 503", async () => {
    expect(await linkStatus(GITHUB_APP)).toBe(400);
  });

  it("starts without them, and the link route answers 503", async () => {
    expect(await linkStatus({})).toBe(503);
  });
});

describe("the start-up file's wiring", () => {
  // Vouch's Controls read the Team's Findings and its held Assets through the TeamAssets the start-up file builds from
  // Guard's Repo Assets and Patch's Products.
  it("answers a Member each Control's Rules held on the Team's Repo Asset and Product", async () => {
    const database = inject("testDatabase");
    const pool = poolAs("warden_app", database);
    const withTeam = createWithTeam(pool);
    const team = `org_${randomUUID()}`;
    try {
      await seedTeam(withTeam, team, [["user_member", "member"]]);
      await linkRepos(createRepoAssets({ withTeam }), team, [repoRef("app")]);
      await seedProduct(withTeam, team, { name: "Shop" });
    } finally {
      await pool.end();
    }
    const { privateKey, publicPem } = await testKey();
    const { port } = await startAsApp(publicPem);
    const token = await sessionToken(privateKey, "user_member", 60, activeOrganization(team));

    const res = await fetch(
      `http://127.0.0.1:${port}/api/vouch/catalogues/vda-isa-2027.1/controls`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );

    expect(res.status).toBe(200);
    const { controls } = ControlsBody.parse(await res.json());
    const held = new Set(
      controls.flatMap(({ evidence }) =>
        evidence.rules.map(({ asset_kind, assets_held }) => `${asset_kind} ${assets_held}`),
      ),
    );
    expect([...held].sort()).toEqual(["product 1", "repo 1"]);
  });

  // Spec #341, slice 4: the Overview's answer to "Are we ready for the audit?" comes from the Vouch module the start-up
  // file wires as the app's `audit`, so a Team with ISA2027 on reads its four Controls there. A failure (its timeout
  // included) gives each step's time and the server's output (#1056).
  it("answers the Overview with Vouch's answer for a Team with ISA2027 on", async () => {
    const { step, attach } = failureReport();
    const database = inject("testDatabase");
    const pool = poolAs("warden_app", database);
    const withTeam = createWithTeam(pool);
    const team = `org_${randomUUID()}`;
    try {
      await step("seed", () => seedTeam(withTeam, team, [[ADMIN, "admin"]]));
      await step("Catalogue set", () =>
        createTeamCatalogues({ withTeam }).set(team, {
          catalogue: "vda-isa-2027.1",
          on: true,
          setBy: ADMIN,
        }),
      );
    } finally {
      await pool.end();
    }
    const { privateKey, publicPem } = await step("signing key", testKey);
    const server = await step("server start", () => startAsApp(publicPem, attach));
    const token = await sessionToken(privateKey, ADMIN, 60, activeOrganization(team, "admin"));

    const res = await step("Overview request", async () => {
      const answer = await fetch(`http://127.0.0.1:${server.port}/api/overview`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: answer.status, body: await answer.json() };
    });

    expect(res.status).toBe(200);
    const { audit, level } = OverviewBody.parse(res.body);
    expect(audit.answer).toBe("not_yet");
    expect(audit.controls.map(({ ref }) => ref)).toEqual(["1.3.3", "1.3.4", "4.1.3", "5.2.4"]);
    expect(level).toBe("quick");
  });

  // Story 3 end to end: the start-up file gives Patch's routes the Patch Scan, so a saved Product's CVEs are Findings.
  it("answers a Lead's saved Product with its CVE Findings", async () => {
    const database = inject("testDatabase");
    const pool = poolAs("warden_app", database);
    const team = `org_${randomUUID()}`;
    try {
      await seedTeam(createWithTeam(pool), team, [["user_lead", "lead"]]);
    } finally {
      await pool.end();
    }
    const { privateKey, publicPem } = await testKey();
    const { port } = await startAsApp(publicPem);
    const token = await sessionToken(privateKey, "user_lead", 60, activeOrganization(team));
    const request = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });

    const saved = await request("/api/products", {
      method: "POST",
      body: JSON.stringify({
        name: "Chatbot",
        repo_urls: [],
        dependencies: [
          { framework: "langchain", version: "0.0.200", usage: "library", internet_facing: false },
        ],
      }),
    });
    const { findings } = FindingsBody.parse(await (await request("/api/findings")).json());

    expect(saved.status).toBe(201);
    expect(findings.map(({ location }) => location)).toContainEqual({
      kind: "dependency",
      package: "pkg:pypi/langchain",
      version: "0.0.200",
      vulnerability: "CVE-2023-36188",
    });
  });
});
