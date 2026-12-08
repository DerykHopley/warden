// Spec #1275 story 10 at the API (#1281): any person in a Team reads what its last Guard Scan checked
// (`GET /api/guard/coverage`), its Repos and each Default Pack Rule by topic, found, passed or not checked; another Team
// never sees it. Through the real app with Guard's routes, on the suite's shared database, each case with Teams of its
// own. Scans are applied through the Findings module, as the Scan Job applies them.
import { randomUUID } from "node:crypto";
import {
  CoverageSummaryBody,
  type Actor,
  type Asset,
  type Observation,
  type RuleId,
  type Scan,
} from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { DEFAULT_PACK_RULE_IDS } from "../src/modules/guard/default-pack.ts";
import { guardMoveRule } from "../src/modules/guard/move-rule.ts";
import { createRepoAssets, type RepoAssets } from "../src/modules/guard/repo-assets.ts";
import { guardRoutes } from "../src/modules/guard/routes.ts";
import { createScans, type Scans } from "../src/scans.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  activeOrganization,
  ADMIN,
  newTeam,
  queueScan,
  repoRef,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let repoAssets: RepoAssets;
let findings: Findings;
let scans: Scans;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  repoAssets = createRepoAssets({ withTeam });
  findings = createFindings({ withTeam, moveRules: { guard: guardMoveRule } });
  scans = createScans({ withTeam });
});

afterAll(async () => {
  await pool.end();
});

const MEMBER = "user_member";
const admin: Actor = { kind: "person", id: ADMIN };

const SECRET = "guard/secret-in-repo";
const ENV = "guard/agent-can-read-env";
const MCP = "guard/mcp-server-unpinned";
const DISK = DEMO_OBSERVATIONS.disk.rule_id;

const teamWithMember = () =>
  newTeam(withTeam, [
    [ADMIN, "admin"],
    [MEMBER, "member"],
  ]);

const repo = (name: string): Asset => ({ kind: "repo", ref: repoRef(name) });

let paths = 0;

/** An Observation of `rule_id` on `asset`, each at a path of its own so none share a problem. */
function observation(asset: Asset, rule_id: RuleId): Observation {
  return {
    asset,
    rule_id,
    location: { kind: "file", path: `config/${++paths}.json`, line: 1 },
    severity: "high",
    title: "A test Finding",
    evidence: { summary: "Seen by the test's Scan." },
  };
}

let minutes = 0;

/** A Guard Scan of the Team, a minute later than the one before, covering `assets` for `rules`. */
function guardScan(
  team: string,
  assets: Asset[],
  rules: RuleId[],
  observations: Observation[] = [],
): Scan {
  return {
    id: `scan-${randomUUID()}`,
    team,
    module: "guard",
    // Whole seconds, written as the database reads them back.
    started_at: new Date(Date.UTC(2026, 11, 1, 9, ++minutes)).toISOString().replace(".000Z", "Z"),
    assets,
    rules,
    observations,
  };
}

/** A queued Guard Scan of the Team (its `scan_requests` row) naming `assets` and `rules`. */
async function queueGuardScan(team: string, assets: Asset[], rules: RuleId[]) {
  const outcome = await scans.queue(team, { module: "guard", assets, rules, requestedBy: ADMIN });
  if (outcome.kind !== "queued") throw new Error("the test's Scan was rate limited");
  return outcome.scan;
}

/** `GET /api/guard/coverage` as `as`, through Guard's routes with the Findings module (none with `withFindings` off). */
async function readCoverage(team: string, { as = MEMBER, withFindings = true } = {}) {
  const routes = guardRoutes(withFindings ? { repoAssets, findings } : { repoAssets });
  const { app } = testApp({ publicPem, withTeam, moduleRoutes: [routes] });
  const token = await sessionToken(key, as, 60, activeOrganization(team));
  const res = await app.request("/api/guard/coverage", {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** The answer, parsed with the contract, with a 200 checked first. */
async function coverage(team: string) {
  const res = await readCoverage(team);
  expect(res.status).toBe(200);
  return CoverageSummaryBody.parse(res.body);
}

/** Each Rule's states as Repo names, keyed by Rule id. */
function states(body: CoverageSummaryBody) {
  const name = (asset: Asset) => asset.ref.slice(repoRef("").length);
  return Object.fromEntries(
    (body.last_scan?.rules ?? []).map((rule) => [
      rule.rule_id,
      {
        found: rule.found.map(name),
        passed: rule.passed.map(name),
        not_checked: rule.not_checked.map(name),
      },
    ]),
  );
}

describe("GET /api/guard/coverage: before the Team's first Guard Scan", () => {
  it("answers 200 with last_scan: null for a Team with no Scan", async () => {
    const team = await teamWithMember();

    expect(await coverage(team)).toEqual({ team, last_scan: null });
  });

  it("answers last_scan: null for a Team with only a Patch Scan and a Guard Spot run", async () => {
    const team = await teamWithMember();
    await findings.reconcile({
      id: `scan-${randomUUID()}`,
      team,
      module: "patch",
      started_at: "2026-12-01T09:00:00Z",
      assets: [{ kind: "product", ref: randomUUID() }],
      rules: ["patch/known-vulnerability"],
      observations: [],
    });
    await findings.report({
      id: `spot-${randomUUID()}`,
      team,
      module: "guard",
      started_at: "2026-12-01T10:00:00Z",
      observations: [observation(repo("web"), ENV)],
    });

    expect(await coverage(team)).toEqual({ team, last_scan: null });
  });

  it("answers 503, not last_scan: null, where Guard's routes have no Findings module", async () => {
    const team = await teamWithMember();
    await findings.reconcile(guardScan(team, [repo("web")], [SECRET]));

    expect(await readCoverage(team, { withFindings: false })).toEqual({
      status: 503,
      body: { error: "Findings aren't set up here" },
    });
  });

  it("answers a Guard Scan that is only queued as last_scan: null: it has reconciled nothing", async () => {
    const team = await teamWithMember();
    await queueScan(scans, team, "guard", [repo("web")]);

    expect(await coverage(team)).toEqual({ team, last_scan: null });
  });
});

describe("GET /api/guard/coverage: what the last Guard Scan checked", () => {
  it("names both Repos of a Guard Scan, and each Rule's found and passed from what it saw and covered, by topic, in Default Pack order", async () => {
    const team = await teamWithMember();
    const scan = guardScan(
      team,
      [repo("web"), repo("api")],
      [...DEFAULT_PACK_RULE_IDS],
      [observation(repo("web"), SECRET), observation(repo("api"), MCP)],
    );
    await findings.reconcile(scan);

    const body = await coverage(team);

    expect(body.team).toBe(team);
    expect(body.last_scan).toMatchObject({
      id: scan.id,
      started_at: scan.started_at,
      repos: [repo("api"), repo("web")],
    });
    expect(body.last_scan!.rules.map((rule) => rule.rule_id)).toEqual(DEFAULT_PACK_RULE_IDS);
    expect(body.last_scan!.rules[0]).toEqual({
      rule_id: SECRET,
      topic: "secrets",
      title: "A secret is committed to the repo",
      found: [repo("web")],
      passed: [repo("api")],
      not_checked: [],
    });
    expect(states(body)).toMatchObject({
      [SECRET]: { found: ["web"], passed: ["api"], not_checked: [] },
      [ENV]: { found: [], passed: ["api", "web"], not_checked: [] },
      [MCP]: { found: ["api"], passed: ["web"], not_checked: [] },
    });
    expect(body.last_scan!.rules.find((rule) => rule.rule_id === MCP)!.topic).toBe("agent_tools");
  });

  it("still counts a Finding the Scan saw, now Accepted, as found", async () => {
    const team = await teamWithMember();
    await findings.reconcile(
      guardScan(team, [repo("web")], [SECRET], [observation(repo("web"), SECRET)]),
    );
    const [seen] = await findings.list(team);
    await findings.accept(team, seen!.id, {
      actor: admin,
      reason: "A test key, revoked already",
      until: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    });

    expect(states(await coverage(team))).toEqual({
      [SECRET]: { found: ["web"], passed: [], not_checked: [] },
    });
  });

  it("counts only the newest Guard Scan: after a second one no longer sees a Finding, its Rule is passed on that Repo", async () => {
    const team = await teamWithMember();
    const rules = [SECRET, ENV];
    await findings.reconcile(
      guardScan(team, [repo("web"), repo("api")], rules, [
        observation(repo("web"), SECRET),
        observation(repo("api"), ENV),
      ]),
    );
    const later = guardScan(team, [repo("web"), repo("api")], rules, []);
    await findings.reconcile(later);

    const body = await coverage(team);

    expect(body.last_scan!.id).toBe(later.id);
    expect(states(body)).toEqual({
      [SECRET]: { found: [], passed: ["api", "web"], not_checked: [] },
      [ENV]: { found: [], passed: ["api", "web"], not_checked: [] },
    });
  });

  it("answers a Repo read in part, or skipped, as not_checked for each Rule it didn't cover, and lists the skipped Repo the queued Scan named", async () => {
    const team = await teamWithMember();
    const assets = [repo("web"), repo("big"), repo("huge")];
    const queued = await queueScan(scans, team, "guard", assets);
    const started_at = new Date().toISOString();

    await findings.scan(
      { id: queued.id, started_at, team, module: "guard", assets, rules: [SECRET, ENV, MCP] },
      async (recorder) => {
        recorder.saw(observation(repo("web"), ENV));
        recorder.partial(repo("big"), [MCP]);
        recorder.skip(repo("huge"));
      },
    );

    const body = await coverage(team);

    expect(body.last_scan).toMatchObject({
      id: queued.id,
      repos: [repo("big"), repo("huge"), repo("web")],
    });
    expect(states(body)).toEqual({
      [SECRET]: { found: [], passed: ["web"], not_checked: ["big", "huge"] },
      [ENV]: { found: ["web"], passed: [], not_checked: ["big", "huge"] },
      [MCP]: { found: [], passed: ["big", "web"], not_checked: ["huge"] },
    });
  });

  it("never answers passed for a Rule whose Open or Accepted Finding sits in a file the Scan couldn't read: it is not_checked there", async () => {
    const team = await teamWithMember();
    const unreadFile = {
      kind: "file" as const,
      path: `config/unread-${randomUUID()}.json`,
      line: 1,
    };
    const rules = [SECRET, ENV];
    await findings.reconcile(
      guardScan(team, [repo("web"), repo("api")], rules, [
        { ...observation(repo("web"), SECRET), location: unreadFile },
        { ...observation(repo("web"), ENV), location: unreadFile },
        observation(repo("api"), SECRET),
      ]),
    );
    const accepted = (await findings.list(team)).find((f) => f.rule_id === ENV)!;
    await findings.accept(team, accepted.id, {
      actor: admin,
      reason: "Only test values in it",
      until: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    });
    const later = guardScan(team, [repo("web"), repo("api")], rules);

    await findings.scan(
      {
        id: later.id,
        started_at: later.started_at,
        team,
        module: "guard",
        assets: later.assets,
        rules,
      },
      async (recorder) => {
        recorder.unread(repo("web"), unreadFile.path);
      },
    );

    const body = await coverage(team);
    expect(body.last_scan!.id).toBe(later.id);
    expect(states(body)).toEqual({
      [SECRET]: { found: [], passed: ["api"], not_checked: ["web"] },
      [ENV]: { found: [], passed: ["api"], not_checked: ["web"] },
    });
    // The Scan left both Findings in the unread file as they were, and marked the one it could read Fixed.
    const statuses = (await findings.list(team)).map((f) => [f.asset.ref, f.rule_id, f.status]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [repo("web").ref, SECRET, "open"],
        [repo("web").ref, ENV, "accepted"],
        [repo("api").ref, SECRET, "fixed"],
      ]),
    );
  });

  it("lists each Default Pack Rule the queued Scan named on a Repo it skipped, though it covered no Repo at all", async () => {
    const team = await teamWithMember();
    const device: Asset = { kind: "device", ref: `device-${randomUUID()}` };
    const assets = [device, repo("huge")];
    const rules = [SECRET, MCP, DISK];
    const queued = await queueGuardScan(team, assets, rules);

    await findings.scan(
      { id: queued.id, started_at: new Date().toISOString(), team, module: "guard", assets, rules },
      async (recorder) => {
        recorder.skip(repo("huge"));
      },
    );

    const body = await coverage(team);
    expect(body.last_scan).toMatchObject({ id: queued.id, repos: [repo("huge")] });
    expect(states(body)).toEqual({
      [SECRET]: { found: [], passed: [], not_checked: ["huge"] },
      [MCP]: { found: [], passed: [], not_checked: ["huge"] },
    });
  });

  it("lists a Rule the queued Scan named that a read in part left out on every Repo, as not_checked on each", async () => {
    const team = await teamWithMember();
    const assets = [repo("web"), repo("big")];
    const rules = [SECRET, MCP];
    const queued = await queueGuardScan(team, assets, rules);

    await findings.scan(
      { id: queued.id, started_at: new Date().toISOString(), team, module: "guard", assets, rules },
      async (recorder) => {
        recorder.partial(repo("web"), [SECRET]);
        recorder.partial(repo("big"), [SECRET]);
      },
    );

    expect(states(await coverage(team))).toEqual({
      [SECRET]: { found: [], passed: ["big", "web"], not_checked: [] },
      [MCP]: { found: [], passed: [], not_checked: ["big", "web"] },
    });
  });

  it("returns no Rule outside the Default Pack and no Asset that isn't a Repo, as for the demo seed's Device", async () => {
    const team = await teamWithMember();
    const device: Asset = { kind: "device", ref: `device-${randomUUID()}` };
    await findings.reconcile(
      guardScan(
        team,
        [repo("web"), device],
        [SECRET, DISK],
        [
          { ...DEMO_OBSERVATIONS.disk, asset: device },
          observation(device, SECRET),
          observation(repo("web"), SECRET),
        ],
      ),
    );

    const body = await coverage(team);

    expect(body.last_scan!.repos).toEqual([repo("web")]);
    expect(states(body)).toEqual({
      [SECRET]: { found: ["web"], passed: [], not_checked: [] },
    });
  });
});

describe("GET /api/guard/coverage: another Team never sees it", () => {
  it("answers Team B last_scan: null while Team A has a Guard Scan", async () => {
    const teamA = await teamWithMember();
    const teamB = await teamWithMember();
    await findings.reconcile(
      guardScan(teamA, [repo("a-only")], [SECRET], [observation(repo("a-only"), SECRET)]),
    );

    expect(await coverage(teamB)).toEqual({ team: teamB, last_scan: null });
  });

  it("never shows Team A's Repos, Rules or Findings to Team B, even under the same Scan id", async () => {
    const teamA = await teamWithMember();
    const teamB = await teamWithMember();
    const scanA = guardScan(
      teamA,
      [repo("shared"), repo("a-only")],
      [SECRET, MCP],
      [observation(repo("shared"), SECRET), observation(repo("a-only"), MCP)],
    );
    await findings.reconcile(scanA);
    await findings.reconcile({
      ...guardScan(teamB, [repo("shared")], [ENV]),
      id: scanA.id,
      started_at: scanA.started_at,
    });

    const body = await coverage(teamB);

    expect(body.team).toBe(teamB);
    expect(body.last_scan!.repos).toEqual([repo("shared")]);
    expect(states(body)).toEqual({
      [ENV]: { found: [], passed: ["shared"], not_checked: [] },
    });
  });
});

describe("findings.lastScanCoverage: read under withTeam", () => {
  it("returns none of Team A's rows for Team B, under the same Scan id, and null for a Team with none", async () => {
    const teamA = await teamWithMember();
    const teamB = await teamWithMember();
    const teamC = await teamWithMember();
    const queued = await queueScan(scans, teamA, "guard", [repo("a-only"), repo("shared")]);
    const scanA = {
      ...guardScan(
        teamA,
        [repo("a-only"), repo("shared")],
        [SECRET, MCP],
        [observation(repo("a-only"), SECRET), observation(repo("shared"), MCP)],
      ),
      id: queued.id,
    };
    await findings.reconcile(scanA);
    const scanB = { ...guardScan(teamB, [repo("shared")], [ENV]), id: queued.id };
    await findings.reconcile(scanB);

    const read = await findings.lastScanCoverage(teamB, "guard");

    expect(read).toEqual({
      id: queued.id,
      started_at: scanB.started_at,
      queued: null,
      covered: [{ rule_id: ENV, asset: repo("shared") }],
      found: [],
      kept: [],
    });
    expect(await findings.lastScanCoverage(teamC, "guard")).toBeNull();
  });

  it("returns the queued Scan's Assets when its scan_requests row exists, and the pairs it covered and saw a Finding on", async () => {
    const team = await teamWithMember();
    const queued = await queueScan(scans, team, "guard", [repo("web"), repo("huge")]);
    await findings.scan(
      {
        id: queued.id,
        started_at: "2026-12-02T09:00:00Z",
        team,
        module: "guard",
        assets: [repo("web"), repo("huge")],
        rules: [SECRET, ENV],
      },
      async (recorder) => {
        recorder.saw(observation(repo("web"), SECRET));
        recorder.skip(repo("huge"));
      },
    );

    expect(await findings.lastScanCoverage(team, "guard")).toEqual({
      id: queued.id,
      started_at: "2026-12-02T09:00:00Z",
      queued: { assets: [repo("web"), repo("huge")], rules: [SECRET] },
      covered: [
        { rule_id: ENV, asset: repo("web") },
        { rule_id: SECRET, asset: repo("web") },
      ],
      found: [{ rule_id: SECRET, asset: repo("web") }],
      kept: [],
    });
  });
});
