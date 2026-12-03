// What the header reads while an Admin's first day shows (#945): `GET /api/me/first-day/start` answers whether the
// Team has a Product and whether any module's Scan has run, and nothing else, so every page load reads two facts in
// place of the whole Overview. Through the real app on the suite's shared database, each case with a Team of its own.
import { randomUUID } from "node:crypto";
import { FirstDayStartBody, type Role, type Scan, type SpotRun } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, seedProduct, testApp, testKey } from "./helpers.ts";

const PATH = "/api/me/first-day/start";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let findings: Findings;
let app: Hono<AppEnv>;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  findings = createFindings({ withTeam, moveRules: {} });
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

const spotRun = (team: string): SpotRun => ({
  id: `spot-${randomUUID()}`,
  team,
  module: "guard",
  started_at: "2026-12-01T09:00:00Z",
  observations: [],
});

const startOf = async (team: string) => {
  const res = await call(app, key, "GET", PATH, { as: ADMIN, teamId: team });
  expect(res.status).toBe(200);
  return FirstDayStartBody.parse(res.body);
};

describe("GET /api/me/first-day/start: what the header needs on an Admin's first day", () => {
  it("answers nothing started for a new Team", async () => {
    const team = await newTeam(withTeam);

    expect(await startOf(team)).toEqual({ productAdded: false, scanRun: false });
  });

  it("answers a Product added once the Team has one, and only its own", async () => {
    const team = await newTeam(withTeam);
    const other = await newTeam(withTeam);
    await seedProduct(withTeam, other, { name: "Another Team's" });
    expect((await startOf(team)).productAdded).toBe(false);

    await seedProduct(withTeam, team, { name: "Search" });

    expect(await startOf(team)).toEqual({ productAdded: true, scanRun: false });
  });

  it("answers a Scan run once any module's Scan has run, never for a Spot run alone", async () => {
    const team = await newTeam(withTeam);
    await findings.report(spotRun(team));
    expect((await startOf(team)).scanRun).toBe(false);

    await findings.reconcile(patchScan(team));

    expect(await startOf(team)).toEqual({ productAdded: false, scanRun: true });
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
    "answers a %s 403: only an Admin's first day reads it",
    async (role) => {
      const team = await newTeam(withTeam, [
        [ADMIN, "admin"],
        ["user_person", role],
      ]);

      const res = await call(app, key, "GET", PATH, { as: "user_person", teamId: team });

      expect(res.status).toBe(403);
    },
  );
});
