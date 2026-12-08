// Three reads answer whether a Repo Scan has run (#1324): What Warden checked (`Findings.lastScanCoverage`), the
// Overview's latest Scan (`Findings.overview`) and the first day's start (`GET /api/me/first-day/start`). They share
// one rule, `isRepoScan`: a Scan is a Repo Scan unless it has no `scan_requests` row and covered Device Assets only.
// Through the real app on the suite's shared database, each case with a Team of its own. Scans are applied through
// the Findings module, as the demo seed and Guard's report route apply them.
import { randomUUID } from "node:crypto";
import { FirstDayStartBody, type Scan } from "@warden/contracts";
import { demoRuns } from "@warden/contracts/demo";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, OVERVIEW_PERIOD_DAYS, type Findings } from "../src/findings/index.ts";
import { deviceReportCoverage } from "../src/modules/guard/device-report.ts";
import { guardMoveRule } from "../src/modules/guard/move-rule.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, repoRef, testApp, testKey } from "./helpers.ts";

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
  findings = createFindings({ withTeam, moveRules: { guard: guardMoveRule } });
  ({ app } = testApp({ publicPem, withTeam }));
});

afterAll(async () => {
  await pool.end();
});

/** What each of the three reads answers about the Team's Guard Scans. */
async function threeReads(team: string) {
  const coverage = await findings.lastScanCoverage(team, "guard");
  const overview = await findings.overview(team, OVERVIEW_PERIOD_DAYS);
  const res = await call(app, key, "GET", "/api/me/first-day/start", { as: ADMIN, teamId: team });
  expect(res.status).toBe(200);
  const start = FirstDayStartBody.parse(res.body);
  return {
    coverage: coverage === null ? null : { id: coverage.id, started_at: coverage.started_at },
    last_scan_at: overview.last_scan_at,
    guard_scan_at: overview.last_scan_at_by_module.guard,
    scanRun: start.scanRun,
  };
}

const at = (iso: string) => new Date(iso).toISOString().replace(/\.000Z$/, "Z");

describe("isRepoScan: What Warden checked, the Overview and the first day's start agree on a Repo Scan (#1324)", () => {
  it("all three answer the demo seed's newest Guard Scan, which covered a Repo and a Device together", async () => {
    const team = await newTeam(withTeam);
    const now = new Date("2026-12-08T12:00:00Z");
    const guardScans = demoRuns(team, now).scans.filter((scan) => scan.module === "guard");
    for (const scan of guardScans) await findings.reconcile(scan);
    const newest = guardScans.find((scan) => scan.id === "demo-guard-2")!;

    expect(await threeReads(team)).toEqual({
      coverage: { id: "demo-guard-2", started_at: at(newest.started_at) },
      last_scan_at: at(newest.started_at),
      guard_scan_at: at(newest.started_at),
      scanRun: true,
    });
  });

  it("all three answer the Repo Scan, not a later accepted Device report", async () => {
    const team = await newTeam(withTeam);
    const repoScan: Scan = {
      id: `scan-${randomUUID()}`,
      team,
      module: "guard",
      started_at: "2026-12-01T09:00:00Z",
      assets: [{ kind: "repo", ref: repoRef("web") }],
      rules: ["guard/secret-in-repo"],
      observations: [],
    };
    await findings.reconcile(repoScan);
    await findings.scanLocked(
      deviceReportCoverage({ team, id: randomUUID() }, "2026-12-02T09:00:00Z"),
      async () => {},
    );

    expect(await threeReads(team)).toEqual({
      coverage: { id: repoScan.id, started_at: repoScan.started_at },
      last_scan_at: repoScan.started_at,
      guard_scan_at: repoScan.started_at,
      scanRun: true,
    });
  });

  it("all three answer no Scan for a Team whose only Guard Scans are Device reports", async () => {
    const team = await newTeam(withTeam);
    await findings.scanLocked(
      deviceReportCoverage({ team, id: randomUUID() }, "2026-12-01T09:00:00Z"),
      async () => {},
    );
    await findings.scanLocked(
      deviceReportCoverage({ team, id: randomUUID() }, "2026-12-02T09:00:00Z"),
      async () => {},
    );

    expect(await threeReads(team)).toEqual({
      coverage: null,
      last_scan_at: null,
      guard_scan_at: null,
      scanRun: false,
    });
  });
});
