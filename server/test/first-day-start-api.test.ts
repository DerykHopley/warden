// What every Role's first day reads (#945, #1336): `GET /api/me/first-day/start` answers each check the first day's
// path needs: whether the Team has a GitHub installation, a Repo Asset, a second person in it and a Product, whether
// any module's Scan has run and whether it has any Finding (#951), and nothing else. Every page load reads it, so it
// never asks Clerk and never reads the whole Overview. Through the real app on the suite's shared database, each case
// with a Team of its own.
import { randomUUID } from "node:crypto";
import {
  FirstDayStartBody,
  MembersBody,
  type Observation,
  type Role,
  type Scan,
  type SpotRun,
} from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { createRepoAssets, type RepoAssets } from "../src/modules/guard/repo-assets.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ADMIN,
  call,
  leftRow,
  linkRepos,
  newTeam,
  noClerk,
  repoRef,
  seedProduct,
  testApp,
  testKey,
} from "./helpers.ts";

const PATH = "/api/me/first-day/start";

/** A new Team's start: nothing done yet. */
const NOTHING_STARTED: FirstDayStartBody = {
  productAdded: false,
  scanRun: false,
  hasFinding: false,
  githubConnected: false,
  reposChosen: false,
  invited: false,
};

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let findings: Findings;
let repoAssets: RepoAssets;
let app: Hono<AppEnv>;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  findings = createFindings({ withTeam, moveRules: {} });
  repoAssets = createRepoAssets({ withTeam });
  ({ app } = testApp({ publicPem, withTeam }));
});

afterAll(async () => {
  await pool.end();
});

const patchScan = (team: string): Scan => ({
  id: `scan-${randomUUID()}`,
  team,
  module: "patch",
  started_at: "2026-12-01T09:00:00Z",
  assets: [{ kind: "product", ref: "prod_search" }],
  rules: ["patch/known-cve"],
  observations: [],
});

const spotRun = (team: string, observations: Observation[] = []): SpotRun => ({
  id: `spot-${randomUUID()}`,
  team,
  module: "guard",
  started_at: "2026-12-01T09:00:00Z",
  observations,
});

/** What the Agent hook's Judge reports from one agent session: a Guard Finding with no Scan behind it. */
const onSession: Observation = {
  asset: { kind: "agent_session", ref: "5e550000-0000-4000-8000-000000000001" },
  rule_id: "guard/agent-sends-secrets",
  location: { kind: "session" },
  severity: "high",
  title: "The agent sent a secret to a pastebin",
  evidence: {
    summary: "The agent read .env and posted its key",
    session: {
      events: [{ seq: 1, at: "2026-12-01T09:00:00.000Z", name: "PostToolUse", text: "x" }],
      events_read: 2,
      events_hash: `sha256:${"0".repeat(64)}`,
    },
  },
};

/** The `joined` Role history row a person's first visit writes, as a Member. */
const joinedRow = (user_id: string) => ({
  user_id,
  role_before: null,
  role_after: "member" as const,
  change: "joined" as const,
  actor_id: user_id,
});

const startOf = async (team: string) => {
  const res = await call(app, key, "GET", PATH, { as: ADMIN, teamId: team });
  expect(res.status).toBe(200);
  return FirstDayStartBody.parse(res.body);
};

describe("GET /api/me/first-day/start: what every Role's first day needs", () => {
  it("answers nothing started for a new Team", async () => {
    const team = await newTeam(withTeam);

    expect(await startOf(team)).toEqual(NOTHING_STARTED);
  });

  it("answers a Product added once the Team has one, and only its own", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await seedProduct(withTeam, other, { name: "Another Team's" });
    expect((await startOf(team)).productAdded).toBe(false);

    await seedProduct(withTeam, team, { name: "Search" });

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, productAdded: true });
  });

  it("answers GitHub connected once the Team has an installation, and only its own", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await linkRepos(repoAssets, other, [repoRef("another-teams")]);
    expect((await startOf(team)).githubConnected).toBe(false);

    await linkRepos(repoAssets, team, []);

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, githubConnected: true });
  });

  it("answers Repos chosen once the Team has a Repo Asset, and only its own", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await linkRepos(repoAssets, other, [repoRef("another-teams")]);
    await linkRepos(repoAssets, team, []);
    expect((await startOf(team)).reposChosen).toBe(false);

    await linkRepos(repoAssets, team, [repoRef("search")]);

    expect(await startOf(team)).toEqual({
      ...NOTHING_STARTED,
      githubConnected: true,
      reposChosen: true,
    });
  });

  it("answers invited once a second person is in the Team, never for a second person in another Team", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam, [
      [ADMIN, "admin"],
      ["user_other_teams", "member"],
    ]);
    // The other Team has a leaver too: only in its Role history, as the leave step leaves them (#1343).
    await withTeam(other, (tx) =>
      tx
        .insertInto("role_history")
        .values([
          { team_id: other, ...joinedRow("user_other_leaver") },
          { team_id: other, ...leftRow("user_other_leaver", "member") },
        ])
        .execute(),
    );
    expect((await startOf(team)).invited).toBe(false);

    await withTeam(team, (tx) =>
      tx
        .insertInto("team_members")
        .values({ team_id: team, user_id: "user_invited", role: "member" })
        .execute(),
    );

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, invited: true });
  });

  it("keeps invited once the second person has left the Clerk Organization, before and after the leave step (#1343)", async () => {
    const team = await newTeam(withTeam, [
      [ADMIN, "admin"],
      ["user_leaver", "member"],
    ]);
    // Clerk's list holds only the Admin: the second person has left the Organization.
    const { app: leftApp } = testApp({
      publicPem,
      withTeam,
      clerkOrganizations: { ...noClerk, memberIds: async () => [ADMIN] },
    });
    const as = { as: ADMIN, teamId: team };

    // Nothing has run the leave step yet.
    expect((await startOf(team)).invited).toBe(true);

    // People's read runs it: the leaver's membership goes, and a `left` row is written.
    const people = await call(leftApp, key, "GET", "/api/team/members", as);
    expect(people.status).toBe(200);
    expect(MembersBody.parse(people.body).members.map((m) => m.userId)).toEqual([ADMIN]);

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, invited: true });
  });

  it("answers invited for a person known only from the Role history: they joined, then left (#1343)", async () => {
    const team = await newTeam(withTeam);
    await withTeam(team, (tx) =>
      tx
        .insertInto("role_history")
        .values([
          { team_id: team, ...joinedRow("user_gone") },
          { team_id: team, ...leftRow("user_gone", "member") },
        ])
        .execute(),
    );

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, invited: true });
  });

  it("never answers invited for the Admin's own history: they made the Team, left and came back, one person (#1343)", async () => {
    const team = await newTeam(withTeam);
    await withTeam(team, (tx) =>
      tx
        .insertInto("role_history")
        .values([
          {
            team_id: team,
            user_id: ADMIN,
            role_before: null,
            role_after: "admin",
            change: "created_team",
            actor_id: ADMIN,
          },
          { team_id: team, ...leftRow(ADMIN, "admin") },
          { team_id: team, ...joinedRow(ADMIN) },
        ])
        .execute(),
    );

    expect(await startOf(team)).toEqual(NOTHING_STARTED);
  });

  it("answers a Scan run once any module's Scan has run, never for a Spot run alone", async () => {
    const team = await newTeam(withTeam);
    await findings.report(spotRun(team));
    expect((await startOf(team)).scanRun).toBe(false);

    await findings.reconcile(patchScan(team));

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, scanRun: true });
  });

  it("answers a Finding once the Team has one, from a Spot run with no Scan too, and only its own (#951)", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await findings.report(spotRun(other, [onSession]));
    expect((await startOf(team)).hasFinding).toBe(false);

    await findings.report(spotRun(team, [onSession]));

    expect(await startOf(team)).toEqual({ ...NOTHING_STARTED, hasFinding: true });
  });

  it("never answers a Scan run for a Device's report alone: it's a Scan of a laptop, as on the Overview (#823)", async () => {
    const team = await newTeam(withTeam);
    await findings.reconcile({
      id: `scan-${randomUUID()}`,
      team,
      module: "guard",
      started_at: "2026-12-01T09:00:00Z",
      assets: [{ kind: "device", ref: randomUUID() }],
      rules: ["guard/device-login-outside-org"],
      observations: [],
    });

    expect((await startOf(team)).scanRun).toBe(false);
  });

  it.each<Role>(["member", "lead"])(
    "answers a %s their own Team's facts: every Role's first day reads it",
    async (role) => {
      const team = await newTeam(withTeam, [
        [ADMIN, "admin"],
        ["user_person", role],
      ]);
      await seedProduct(withTeam, team, { name: "Search" });
      const other = await newTeam(withTeam);
      await linkRepos(repoAssets, other, [repoRef("another-teams")]);

      const res = await call(app, key, "GET", PATH, { as: "user_person", teamId: team });

      expect(res.status).toBe(200);
      expect(FirstDayStartBody.parse(res.body)).toEqual({
        ...NOTHING_STARTED,
        productAdded: true,
        invited: true,
      });
    },
  );
});
