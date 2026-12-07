// Stories 6, 7 (the Scan half) and 8: a module reports what it saw through one call, the Findings module alone decides
// Status, and history keeps every change. Run as warden_app on the suite's shared database, each test with Teams of
// its own, since history can't be deleted between tests.
import { randomUUID } from "node:crypto";
import { fingerprint, Finding, type Observation, type Scan, type SpotRun } from "@warden/contracts";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createFindings,
  FindingNotFound,
  type Findings,
  type ScanCoverage,
  type ScanRecorder,
} from "../src/findings/index.ts";
import { guardMoveRule } from "../src/modules/guard/move-rule.ts";
import { patchMoveRule } from "../src/modules/patch/move-rule.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { queuedBehindFindingsLock, seedPatchFinding } from "./helpers.ts";

const pools: pg.Pool[] = [];
let probe: pg.Pool;
let withTeam: WithTeam;
let findings: Findings;

beforeAll(() => {
  const pool = poolAs("warden_app", inject("testDatabase"));
  // The probe holds the Team's lock and watches pg_locks on connections of its own, apart from the Findings' pool.
  probe = poolAs("warden_app", inject("testDatabase"));
  pools.push(pool, probe);
  withTeam = createWithTeam(pool);
  findings = createFindings({
    withTeam,
    moveRules: { guard: guardMoveRule, patch: patchMoveRule },
  });
});

afterAll(async () => {
  for (const pool of pools) await pool.end();
});

const app = { kind: "repo", ref: "https://github.com/example/app" } as const;
const api = { kind: "repo", ref: "https://github.com/example/api" } as const;
const ENV = "guard/agent-can-read-env";
const MCP = "guard/mcp-server-unpinned";

/** A new Team with its `teams` row. */
async function newTeam(): Promise<string> {
  const team = `org_findings_${randomUUID()}`;
  await withTeam(team, (tx) => tx.insertInto("teams").values({ id: team }).execute());
  return team;
}

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    asset: app,
    rule_id: ENV,
    location: { kind: "file", path: ".claude/settings.json", line: 3 },
    severity: "high",
    title: "The agent can read .env files",
    evidence: { summary: "permissions.allow lets the agent read .env" },
    ...overrides,
  };
}

function scanOf(team: string, overrides: Partial<Scan> = {}): Scan {
  return {
    id: `scan-${randomUUID()}`,
    team,
    module: "guard",
    started_at: "2026-11-24T09:00:00Z",
    assets: [app],
    rules: [ENV],
    observations: [observation()],
    ...overrides,
  };
}

function spotRunOf(team: string, overrides: Partial<SpotRun> = {}): SpotRun {
  return {
    id: `spot-${randomUUID()}`,
    team,
    module: "guard",
    started_at: "2026-11-24T09:00:00Z",
    observations: [observation()],
    ...overrides,
  };
}

/** Everything a Team has stored: its Findings, every history row, and the Scans it reconciled. */
function stored(team: string) {
  return withTeam(team, async (tx) => ({
    findings: await tx.selectFrom("findings").selectAll().orderBy("id").execute(),
    history: await tx.selectFrom("finding_history").selectAll().orderBy("id").execute(),
    scans: await tx.selectFrom("scans").selectAll().orderBy("id").execute(),
    coverage: await tx.selectFrom("scan_coverage").selectAll().execute(),
  }));
}

describe("findings.scan: the call a module writes", () => {
  it("opens a Finding that reads back as a Finding, with its Fingerprint and Status open", async () => {
    const team = await newTeam();

    const outcome = await findings.scan(
      { team, module: "guard", assets: [app], rules: [ENV] },
      async (scan) => {
        scan.saw(observation());
      },
    );

    const [finding, ...rest] = await findings.list(team);
    expect(rest).toEqual([]);
    expect(Finding.safeParse(finding).success).toBe(true);
    expect(Object.isFrozen(finding)).toBe(true);
    expect(finding).toMatchObject({
      team,
      asset: app,
      module: "guard",
      rule_id: ENV,
      fingerprint: fingerprint(ENV, observation().location),
      status: "open",
      first_seen_scan: finding!.last_seen_scan,
    });
    expect(outcome).toEqual({
      opened: [{ id: finding!.id, observation: 0 }],
      seen: [],
      fixed: [],
      reopened: [],
      alreadyApplied: false,
    });
  });

  // ADR 0009: a retried Scan Job execution reconciles under the queued Scan's id and first start, so it changes nothing.
  it("reconciles under the coverage's id and start when given them, and a fresh id otherwise", async () => {
    const team = await newTeam();
    const id = `scan-${randomUUID()}`;
    const started_at = "2026-11-25T09:00:00.000Z";
    const coverage: ScanCoverage = { team, module: "guard", assets: [app], rules: [ENV] };
    const saw = async (scan: ScanRecorder) => scan.saw(observation());

    const first = await findings.scan({ ...coverage, id, started_at }, saw);
    const again = await findings.scan({ ...coverage, id, started_at }, saw);
    await findings.scan(coverage, saw);

    const scans = (await stored(team)).scans;
    expect(scans).toHaveLength(2);
    expect(scans.find((scan) => scan.id === id)?.started_at).toEqual(new Date(started_at));
    expect(scans.find((scan) => scan.id !== id)?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.opened).toHaveLength(1);
    expect(again).toMatchObject({ alreadyApplied: true, opened: [] });
    expect((await findings.list(team))[0]!.first_seen_scan).toBe(id);
  });

  it("throws at once on an Asset or a Rule the Scan doesn't cover", async () => {
    const team = await newTeam();
    const thrown: unknown[] = [];

    await findings.scan({ team, module: "guard", assets: [app], rules: [ENV] }, async (scan) => {
      for (const outside of [observation({ asset: api }), observation({ rule_id: MCP })]) {
        try {
          scan.saw(outside);
        } catch (error) {
          thrown.push(error);
        }
      }
    });

    expect(thrown.map(String)).toEqual([
      expect.stringMatching(/Asset .*api.* isn't one this Scan covers/),
      expect.stringMatching(/Rule guard\/mcp-server-unpinned isn't one this Scan covers/),
    ]);
    expect(await findings.list(team)).toEqual([]);
  });

  it.each([
    ["status", { status: "open" }],
    ["fingerprint", { fingerprint: "guard/agent-can-read-env|file:.env" }],
  ])("refuses an Observation carrying a %s", async (key, extra) => {
    const team = await newTeam();

    await expect(
      findings.scan({ team, module: "guard", assets: [app], rules: [ENV] }, async (scan) => {
        scan.saw({ ...observation(), ...extra } as Observation);
      }),
    ).rejects.toThrow(new RegExp(key));
    expect(await stored(team)).toMatchObject({ findings: [], history: [], scans: [] });
  });

  it("throws on a second Observation of the same Asset and Fingerprint, and writes nothing", async () => {
    const team = await newTeam();
    let second: unknown;

    await expect(
      findings.scan({ team, module: "guard", assets: [app], rules: [ENV] }, async (scan) => {
        scan.saw(observation());
        try {
          scan.saw(
            observation({ location: { kind: "file", path: ".claude/settings.json", line: 9 } }),
          );
        } catch (error) {
          second = error;
          throw error;
        }
      }),
    ).rejects.toBe(second);
    expect(String(second)).toMatch(/same problem/);
    expect(await stored(team)).toMatchObject({ findings: [], history: [], scans: [] });
  });

  it("rejects with the callback's own error after a saw, leaving Findings, history and Scans unchanged", async () => {
    const team = await newTeam();
    await findings.reconcile(scanOf(team));
    const before = await stored(team);
    const listBefore = await findings.list(team);
    const historyBefore = await findings.history(team, listBefore[0]!.id);
    const boom = new Error("the scanner crashed");

    await expect(
      findings.scan(
        { team, module: "guard", assets: [app, api], rules: [ENV, MCP] },
        async (scan) => {
          scan.saw(observation({ asset: api }));
          throw boom;
        },
      ),
    ).rejects.toBe(boom);

    expect(await stored(team)).toEqual(before);
    expect(await findings.list(team)).toEqual(listBefore);
    expect(await findings.history(team, listBefore[0]!.id)).toEqual(historyBefore);
  });

  it("leaves the Findings in a file the module couldn't read as they are, and marks the rest it didn't see Fixed", async () => {
    const team = await newTeam();
    const elsewhere = { kind: "file", path: "src/other.json", line: 1 } as const;
    await findings.reconcile(
      scanOf(team, { observations: [observation(), observation({ location: elsewhere })] }),
    );
    const before = await findings.list(team);
    let outside: unknown;

    const outcome = await findings.scan(
      { team, module: "guard", assets: [app], rules: [ENV] },
      async (scan) => {
        scan.unread(app, ".claude/settings.json");
        try {
          scan.unread(api, "src/other.json");
        } catch (error) {
          outside = error;
        }
      },
    );

    const kept = before.find(
      (finding) =>
        finding.location.kind === "file" && finding.location.path === ".claude/settings.json",
    )!;
    const gone = before.find((finding) => finding.id !== kept.id)!;
    expect(outcome).toMatchObject({ seen: [], fixed: [gone.id] });
    expect(await findings.list(team)).toEqual(
      expect.arrayContaining([kept, expect.objectContaining({ id: gone.id, status: "fixed" })]),
    );
    expect(await findings.history(team, kept.id)).toHaveLength(1);
    expect(String(outside)).toMatch(/Asset .*api.* isn't one this Scan covers/);
  });

  it("leaves an Asset the module skipped as it is: none of its Findings Fixed, nothing opened from what it saw there, and no coverage (#1268)", async () => {
    const team = await newTeam();
    await findings.reconcile(
      scanOf(team, {
        assets: [app, api],
        observations: [observation(), observation({ asset: api })],
      }),
    );
    const before = await findings.list(team);
    const elsewhere = { kind: "file", path: "src/other.json", line: 1 } as const;
    let after: unknown;

    const outcome = await findings.scan(
      { team, module: "guard", assets: [app, api], rules: [ENV] },
      async (scan) => {
        // Seen before the module gave up on the Asset: dropped with it.
        scan.saw(observation({ location: elsewhere }));
        scan.unread(app, "src/unread.json");
        scan.skip(app);
        try {
          scan.saw(observation());
        } catch (error) {
          after = error;
        }
      },
    );

    const onApp = before.find((finding) => finding.asset.ref === app.ref)!;
    const onApi = before.find((finding) => finding.asset.ref === api.ref)!;
    expect(outcome).toMatchObject({ opened: [], seen: [], fixed: [onApi.id] });
    expect(await findings.list(team)).toEqual(
      expect.arrayContaining([onApp, expect.objectContaining({ id: onApi.id, status: "fixed" })]),
    );
    expect(await findings.list(team)).toHaveLength(2);
    expect(String(after)).toMatch(/Asset .*app.* isn't one this Scan covers/);
    const { coverage } = await stored(team);
    expect(coverage.filter((row) => row.asset_ref === app.ref)).toHaveLength(1);
  });

  it("covers an Asset the module read in part for its named Rules only: the others' Findings stay as they are, with no coverage, and what it saw before is dropped (#1273)", async () => {
    const team = await newTeam();
    const elsewhere = { kind: "file", path: "src/other.json", line: 1 } as const;
    const mcp = observation({ rule_id: MCP, location: { kind: "file", path: ".mcp.json" } });
    await findings.reconcile(
      scanOf(team, { assets: [app, api], rules: [ENV, MCP], observations: [observation(), mcp] }),
    );
    const before = await findings.list(team);
    let outsideRule: unknown;

    const outcome = await findings.scan(
      { team, module: "guard", assets: [app, api], rules: [ENV, MCP] },
      async (scan) => {
        // Seen and unread before the module fell back to reading the Asset in part: dropped, so the read starts fresh.
        scan.saw(observation({ location: elsewhere }));
        scan.saw(mcp);
        scan.unread(app, ".mcp.json");
        scan.partial(app, [MCP]);
        try {
          scan.saw(observation());
        } catch (error) {
          outsideRule = error;
        }
      },
    );

    const env = before.find((finding) => finding.rule_id === ENV)!;
    const unpinned = before.find((finding) => finding.rule_id === MCP)!;
    // ENV wasn't covered on app, so its Finding stays Open; MCP ran in full and didn't see its Finding, so it's Fixed.
    expect(outcome).toMatchObject({ opened: [], seen: [], fixed: [unpinned.id] });
    expect(await findings.list(team)).toEqual(
      expect.arrayContaining([env, expect.objectContaining({ id: unpinned.id, status: "fixed" })]),
    );
    expect(await findings.list(team)).toHaveLength(2);
    expect(String(outsideRule)).toMatch(
      /Rule guard\/agent-can-read-env isn't one this Scan covers/,
    );
    const { coverage, scans } = await stored(team);
    const latest = scans.find((scan) => scan.id !== env.first_seen_scan)!.id;
    const pairs = coverage
      .filter((row) => row.scan_id === latest)
      .map((row) => `${row.asset_ref} ${row.rule_id}`)
      .sort();
    expect(pairs).toEqual([`${api.ref} ${ENV}`, `${api.ref} ${MCP}`, `${app.ref} ${MCP}`]);
  });

  it("refuses partial for a Rule the Scan doesn't cover, or an Asset outside it", async () => {
    const team = await newTeam();
    const thrown: unknown[] = [];

    await findings.scan({ team, module: "guard", assets: [app], rules: [ENV] }, async (scan) => {
      for (const call of [() => scan.partial(app, [MCP]), () => scan.partial(api, [ENV])]) {
        try {
          call();
        } catch (error) {
          thrown.push(error);
        }
      }
    });

    expect(thrown.map(String)).toEqual([
      expect.stringMatching(/Rule guard\/mcp-server-unpinned isn't one this Scan covers/),
      expect.stringMatching(/Asset .*api.* isn't one this Scan covers/),
    ]);
  });

  it("refuses a saw after the callback rejected", async () => {
    const team = await newTeam();
    let kept: ScanRecorder | undefined;

    await expect(
      findings.scan({ team, module: "guard", assets: [app], rules: [ENV] }, async (scan) => {
        kept = scan;
        throw new Error("the scanner crashed");
      }),
    ).rejects.toThrow("the scanner crashed");

    expect(() => kept!.saw(observation())).toThrow(/ended/);
  });
});

describe("findings.scanLocked: a Scan whose reads must be current when it reconciles", () => {
  it("runs its work once it holds the Team's Findings lock, in the Team's transaction that reconciles", async () => {
    // The probe holds the Team's lock, as another Scan's reconcile would. The work must wait for it, so what it reads
    // is what that Scan left; then the work's Observations reconcile in the same transaction.
    const team = await newTeam();
    let readTeam: string | undefined;
    const holder = await probe.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [team]);

      const scanning = findings.scanLocked(
        { team, module: "guard", assets: [app], rules: [ENV] },
        async (scan, tx) => {
          const { rows } = await sql<{
            team: string;
          }>`select current_setting('warden.team_id') as team`.execute(tx);
          readTeam = rows[0]!.team;
          scan.saw(observation());
        },
      );
      await queuedBehindFindingsLock(probe, team);
      expect(readTeam).toBeUndefined();
      await holder.query("commit");

      const outcome = await scanning;
      expect(readTeam).toBe(team);
      expect(outcome.opened).toHaveLength(1);
      expect((await findings.list(team)).map((f) => f.status)).toEqual(["open"]);
    } finally {
      holder.release();
    }
  });
});

describe("what reconcile and report refuse, writing nothing", () => {
  it("refuses a Scan that covers an Agent session", async () => {
    const team = await newTeam();
    const session = { kind: "agent_session", ref: "session-7f3a" } as const;

    await expect(
      findings.reconcile(scanOf(team, { assets: [app, session], observations: [] })),
    ).rejects.toThrow(/Agent session is never rescanned/);
    expect(await stored(team)).toMatchObject({ findings: [], scans: [], coverage: [] });
  });

  it("refuses a Scan with an Observation outside what it covered", async () => {
    const team = await newTeam();

    await expect(
      findings.reconcile(scanOf(team, { observations: [observation({ asset: api })] })),
    ).rejects.toThrow(/Asset is one the Scan covered/);
    expect(await stored(team)).toMatchObject({ findings: [], scans: [], coverage: [] });
  });

  it("refuses a Scan or Spot run for a Team with no teams row, by the foreign key", async () => {
    const team = `org_nobody_${randomUUID()}`;

    await expect(findings.reconcile(scanOf(team))).rejects.toMatchObject({ code: "23503" });
    await expect(findings.report(spotRunOf(team))).rejects.toMatchObject({ code: "23503" });
    expect(await stored(team)).toMatchObject({ findings: [], history: [], scans: [] });
  });
});

describe("a run id the Team already applied", () => {
  it("changes nothing when it's the same run again", async () => {
    const team = await newTeam();
    const scan = scanOf(team);
    await findings.reconcile(scan);
    const before = await stored(team);

    expect(await findings.reconcile(scan)).toMatchObject({ alreadyApplied: true });
    expect(await stored(team)).toEqual(before);
  });

  it("is refused, naming the id, when its kind, module or start differs", async () => {
    const team = await newTeam();
    const scan = scanOf(team, { id: "scan-reused" });
    await findings.reconcile(scan);
    const before = await stored(team);

    await expect(
      findings.reconcile({ ...scan, started_at: "2026-11-24T11:00:00Z" }),
    ).rejects.toThrow(/scan-reused/);
    await expect(
      findings.reconcile({
        ...scan,
        module: "patch",
        rules: ["patch/known-vulnerability"],
        observations: [],
      }),
    ).rejects.toThrow(/scan-reused/);
    await expect(
      findings.report(spotRunOf(team, { id: "scan-reused", started_at: scan.started_at })),
    ).rejects.toThrow(/scan-reused/);
    expect(await stored(team)).toEqual(before);
  });
});

describe("a Scan that started before a later sighting", () => {
  it("doesn't mark Fixed a Finding a Spot run that started after it saw", async () => {
    const team = await newTeam();
    const scanA = scanOf(team, { started_at: "2026-11-24T09:00:00Z", observations: [] });
    await findings.report(spotRunOf(team, { started_at: "2026-11-24T10:00:00Z" }));

    const outcome = await findings.reconcile(scanA);

    expect(outcome.fixed).toEqual([]);
    expect((await findings.list(team)).map((f) => f.status)).toEqual(["open"]);
  });
});

describe("a Scan bigger than one insert", () => {
  it("stores 4,000 Findings with their history, sees them all again, and covers 15,000 pairs", async () => {
    const team = await newTeam();
    const many = Array.from({ length: 4000 }, (_, i) =>
      observation({ location: { kind: "file", path: `config/${i}/settings.json` } }),
    );

    const first = await findings.reconcile(
      scanOf(team, { started_at: "2026-11-24T09:00:00Z", observations: many }),
    );
    const again = await findings.reconcile(
      scanOf(team, { started_at: "2026-11-24T10:00:00Z", observations: many }),
    );
    const assets = Array.from({ length: 150 }, (_, i) => ({
      kind: "repo" as const,
      ref: `https://github.com/example/repo-${i}`,
    }));
    const rules = Array.from({ length: 100 }, (_, i) => `guard/rule-${i}`);
    await findings.reconcile(
      scanOf(team, { started_at: "2026-11-24T11:00:00Z", assets, rules, observations: [] }),
    );

    expect(first.opened).toHaveLength(4000);
    expect(again.seen).toHaveLength(4000);
    const { findings: rows, history, coverage } = await stored(team);
    expect(rows).toHaveLength(4000);
    expect(new Set(rows.map((row) => row.last_seen_scan)).size).toBe(1);
    expect(history).toHaveLength(4000);
    // The first two Scans covered one pair each.
    expect(coverage).toHaveLength(2 + 150 * 100);
  }, 60_000);
});

describe("report: a Spot run", () => {
  it("never marks a Finding Fixed, even an Open one on an Asset it reports on without seeing it", async () => {
    const team = await newTeam();
    await findings.reconcile(scanOf(team));
    const [open] = await findings.list(team);

    const outcome = await findings.report(
      spotRunOf(team, {
        observations: [
          observation({ rule_id: MCP, location: { kind: "file", path: ".mcp.json", line: 5 } }),
        ],
      }),
    );

    expect(outcome.fixed).toEqual([]);
    const after = await findings.list(team);
    expect(after.find((f) => f.id === open!.id)?.status).toBe("open");
    expect(after.map((f) => f.status)).toEqual(["open", "open"]);
  });

  it("changes nothing when retried", async () => {
    const team = await newTeam();
    const run = spotRunOf(team);
    await findings.report(run);
    const before = await stored(team);

    const outcome = await findings.report(run);

    expect(outcome).toEqual({
      opened: [],
      seen: [],
      fixed: [],
      reopened: [],
      alreadyApplied: true,
    });
    expect(await stored(team)).toEqual(before);
  });
});

describe("history", () => {
  it("keeps a Severity change with the Severity before and after", async () => {
    const team = await newTeam();
    await findings.reconcile(scanOf(team, { started_at: "2026-11-24T09:00:00Z" }));
    const second = scanOf(team, {
      started_at: "2026-11-24T10:00:00Z",
      observations: [observation({ severity: "critical" })],
    });

    await findings.reconcile(second);

    const [finding] = await findings.list(team);
    expect(finding!.severity).toBe("critical");
    const rows = await findings.history(team, finding!.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      status_before: "open",
      status_after: "open",
      severity_before: "high",
      severity_after: "critical",
      cause: { kind: "scan", id: second.id },
      reason: expect.stringContaining(second.id),
    });
  });

  it("keeps opened, fixed and reopened in order, each naming its Scan and a reason", async () => {
    const team = await newTeam();
    const opens = scanOf(team, { started_at: "2026-11-24T09:00:00Z" });
    const fixes = scanOf(team, { started_at: "2026-11-24T10:00:00Z", observations: [] });
    const reopens = scanOf(team, { started_at: "2026-11-24T11:00:00Z" });

    for (const scan of [opens, fixes, reopens]) await findings.reconcile(scan);

    const [finding] = await findings.list(team);
    const rows = await findings.history(team, finding!.id);
    expect(
      rows.map(({ status_before, status_after, cause }) => [status_before, status_after, cause.id]),
    ).toEqual([
      [null, "open", opens.id],
      ["open", "fixed", fixes.id],
      ["fixed", "open", reopens.id],
    ]);
    for (const [i, scan] of [opens, fixes, reopens].entries()) {
      expect(rows[i]!.reason).toContain(scan.id);
      expect(rows[i]!.cause.kind).toBe("scan");
      expect(Number.isNaN(Date.parse(rows[i]!.at))).toBe(false);
    }
    expect(rows[1]!.reason).toMatch(/not seen/);
  });

  it("writes nothing for a Finding seen again unchanged", async () => {
    const team = await newTeam();
    await findings.reconcile(scanOf(team, { started_at: "2026-11-24T09:00:00Z" }));
    await findings.reconcile(scanOf(team, { started_at: "2026-11-24T10:00:00Z" }));

    const [finding] = await findings.list(team);
    expect(await findings.history(team, finding!.id)).toHaveLength(1);
  });
});

describe("Unconfirmed fix", () => {
  it("never flags one for a Vouch Scan, which has no move rule", async () => {
    const team = await newTeam();
    const product = { kind: "product", ref: "shop" } as const;
    const rule = "vouch/control-evidence-missing";
    const vouch = (id: string, started_at: string, path: string) =>
      scanOf(team, {
        id,
        module: "vouch",
        started_at,
        assets: [product],
        rules: [rule],
        observations: [
          observation({ asset: product, rule_id: rule, location: { kind: "file", path } }),
        ],
      });

    await findings.reconcile(vouch("vouch-1", "2026-11-24T09:00:00Z", "docs/policy.md"));
    const outcome = await findings.reconcile(
      vouch("vouch-2", "2026-11-24T10:00:00Z", "docs/policy-v2.md"),
    );

    expect(outcome.fixed).toHaveLength(1);
    expect(outcome.opened).toHaveLength(1);
    const fixed = (await findings.list(team)).find((f) => f.status === "fixed");
    expect(fixed?.unconfirmed_fix).toBeNull();
  });
});

describe("two Scans for one Team at the same time", () => {
  /** Two Scans whose order matters: the earlier-started sees a problem the later one doesn't. */
  const pair = (team: string) => {
    const first = scanOf(team, {
      id: "scan-first",
      started_at: "2026-11-24T09:00:00Z",
      assets: [app, api],
      rules: [ENV, MCP],
      observations: [
        observation(),
        observation({ asset: api }),
        observation({ rule_id: MCP, location: { kind: "file", path: ".mcp.json" } }),
      ],
    });
    const second = scanOf(team, {
      id: "scan-second",
      started_at: "2026-11-24T10:00:00Z",
      assets: [app],
      rules: [ENV],
      observations: [
        observation({ location: { kind: "file", path: ".claude/settings.local.json" } }),
      ],
    });
    return [first, second] as const;
  };

  /** What should match whatever the order: each Finding's Asset, Fingerprint, Status and last Scan. */
  const shape = async (team: string) =>
    (await findings.list(team))
      .map((f) => ({
        asset: f.asset,
        fingerprint: f.fingerprint,
        status: f.status,
        last_seen_scan: f.last_seen_scan,
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  it("leave the same Findings as the same two one after the other", async () => {
    const inOrder = await newTeam();
    for (const scan of pair(inOrder)) await findings.reconcile(scan);
    const reversed = await newTeam();
    for (const scan of [...pair(reversed)].reverse()) await findings.reconcile(scan);
    const sequential = [await shape(inOrder), await shape(reversed)];

    for (let run = 0; run < 5; run++) {
      const together = await newTeam();
      await Promise.all(pair(together).map((scan) => findings.reconcile(scan)));
      expect(sequential).toContainEqual(await shape(together));
    }
  });
});

describe("two Teams", () => {
  it("B's Scan fixes only B's Finding, and B reads none of A's rows", async () => {
    const [a, b] = [await newTeam(), await newTeam()];
    await findings.reconcile(scanOf(a, { id: "scan-1", started_at: "2026-11-24T09:00:00Z" }));
    await findings.reconcile(scanOf(b, { id: "scan-1", started_at: "2026-11-24T09:00:00Z" }));
    const [aFinding] = await findings.list(a);

    const outcome = await findings.reconcile(
      scanOf(b, { id: "scan-2", started_at: "2026-11-24T10:00:00Z", observations: [] }),
    );

    const [bFinding] = await findings.list(b);
    expect(outcome.fixed).toEqual([bFinding!.id]);
    expect(bFinding!.status).toBe("fixed");
    expect((await findings.list(a)).map((f) => [f.id, f.status])).toEqual([[aFinding!.id, "open"]]);

    const seenByB = await stored(b);
    for (const rows of Object.values(seenByB)) {
      expect(rows.length).toBeGreaterThan(0);
      expect(new Set(rows.map((row) => row.team_id))).toEqual(new Set([b]));
    }
    expect((await findings.list(b)).map((f) => f.team)).toEqual([b]);
    await expect(findings.history(b, aFinding!.id)).rejects.toBeInstanceOf(FindingNotFound);
  });
});

describe("byIds: the Team's Findings with some ids", () => {
  it("answers the Team's own Findings among the ids, ordered by id, and none of another Team's or an unknown id", async () => {
    const [team, other] = [await newTeam(), await newTeam()];
    const second = observation({ location: { kind: "file", path: ".claude/settings.local.json" } });
    await findings.reconcile(scanOf(team, { observations: [observation(), second] }));
    await findings.reconcile(scanOf(other));
    const mine = await findings.list(team);
    const [theirs] = await findings.list(other);
    expect(mine).toHaveLength(2);

    const read = await findings.byIds(team, [mine[1]!.id, theirs!.id, randomUUID(), mine[0]!.id]);

    expect(read).toEqual(mine);
    expect(await findings.byIds(team, [])).toEqual([]);
  });
});

describe("assetRefs: the Assets a module's Findings in some Statuses are on", () => {
  it("lists each ref once, of the module's Findings on that kind of Asset in those Statuses, and none of another Team's", async () => {
    const [team, other] = [await newTeam(), await newTeam()];
    const accepted = {
      status: "accepted",
      accepted_reason: "Fixed next sprint",
      accepted_until: "2027-06-01T00:00:00.000Z",
    } as const;
    for (const [ref, fields] of [
      ["p-open", { cve: "CVE-2023-1" }],
      ["p-open", { cve: "CVE-2023-2" }],
      ["p-accepted", { cve: "CVE-2023-3", ...accepted }],
      ["p-fixed", { cve: "CVE-2023-4", status: "fixed" }],
      ["p-false-positive", { cve: "CVE-2023-5", status: "false_positive" }],
    ] as const)
      await seedPatchFinding(withTeam, team, ref, fields);
    // Not listed: Patch's on a Repo, another module's on a Product, and another Team's.
    await seedPatchFinding(withTeam, team, "unused", { cve: "CVE-2023-6", asset: app });
    const onGuardProduct = { kind: "product", ref: "p-guard" } as const;
    await findings.reconcile(
      scanOf(team, {
        assets: [onGuardProduct],
        observations: [observation({ asset: onGuardProduct })],
      }),
    );
    await seedPatchFinding(withTeam, other, "p-other-team", { cve: "CVE-2023-7" });

    const refs = await findings.assetRefs(team, {
      module: "patch",
      kind: "product",
      statuses: ["open", "accepted"],
    });

    expect(refs).toEqual(["p-accepted", "p-open"]);
  });
});
