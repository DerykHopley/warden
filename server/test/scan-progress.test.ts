// A Scan's progress in the Scans store (#1275 stories 8 and 9, slice 1a, #1302): `recordProgress` writes how far a
// running Scan's Job has got, Repo by Repo, and `move` resets it on a start and clears the current Repo on an end. On
// the suite's shared database, each case with Teams of its own.
import { ScanBody, type DoneAsset, type ProgressRepo, type ScanState } from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createScans, RUNNING_SCAN_LIMIT_MINUTES, type Scans } from "../src/scans.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { newTeam, queueScan, repoRef, setRunningSince } from "./helpers.ts";

let pool: pg.Pool;
let withTeam: WithTeam;
let scans: Scans;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  scans = createScans({ withTeam });
});

afterAll(async () => {
  await pool.end();
});

const repo = (name: string): ProgressRepo => ({ kind: "repo", ref: repoRef(name) });
const web = repo("web");
const api = repo("api");
/** A Repo outside the Scan's Assets. */
const docs = repo("docs");
const NONE = { current: null, done: [] };

/** A Team with a Guard Scan of web and api, moved to running as its Job would. */
async function runningScan() {
  const team = await newTeam(withTeam);
  const { id } = await queueScan(scans, team, "guard", [web, api]);
  await scans.move(team, id, "running");
  return { team, id };
}

/** The Scan's stored progress, read straight from the table as its Team, not through `Scans`. */
const storedProgress = (team: string, id: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("scan_requests")
      .select(["progress_current", "progress_done"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow(),
  );

const readWeb: DoneAsset = { asset: web, outcome: "read", found: 2 };
const skippedApi: DoneAsset = { asset: api, outcome: "skipped", found: 0 };

describe("Scans.recordProgress on a running Scan", () => {
  it("sets the current Repo, then adds it done and clears the current Repo; Scans.get answers each", async () => {
    const { team, id } = await runningScan();

    const reading = await scans.recordProgress(team, id, { current: web });

    expect(reading?.progress).toEqual({ current: web, done: [] });
    expect(ScanBody.parse(await scans.get(team, id)).progress).toEqual({
      current: web,
      done: [],
    });

    const read = await scans.recordProgress(team, id, { done: readWeb });

    expect(read?.progress).toEqual({ current: null, done: [readWeb] });
    expect(ScanBody.parse(await scans.get(team, id)).progress).toEqual({
      current: null,
      done: [readWeb],
    });
  });

  it("keeps the Repos done in the order they were done", async () => {
    const { team, id } = await runningScan();

    await scans.recordProgress(team, id, { current: web });
    await scans.recordProgress(team, id, { done: readWeb });
    await scans.recordProgress(team, id, { current: api });
    await scans.recordProgress(team, id, { done: skippedApi });

    expect((await scans.get(team, id))?.progress).toEqual({
      current: null,
      done: [readWeb, skippedApi],
    });
  });

  it("refuses a negative found, writing nothing", async () => {
    const { team, id } = await runningScan();

    await expect(
      scans.recordProgress(team, id, { done: { ...readWeb, found: -1 } }),
    ).rejects.toThrow();

    expect(await storedProgress(team, id)).toEqual({ progress_current: null, progress_done: [] });
  });

  it("refuses a current Repo and a Repo done at once, writing nothing", async () => {
    const { team, id } = await runningScan();

    await expect(
      // @ts-expect-error: a change is one step, the current Repo or a Repo done, never both.
      scans.recordProgress(team, id, { current: web, done: readWeb }),
    ).rejects.toThrow();

    expect(await storedProgress(team, id)).toEqual({ progress_current: null, progress_done: [] });
  });
});

describe("Scans.recordProgress keeps the progress to the Scan's own Repos, each done once", () => {
  it("changes nothing and answers undefined for a current Repo outside the Scan's Assets", async () => {
    const { team, id } = await runningScan();
    await scans.recordProgress(team, id, { current: web });

    expect(await scans.recordProgress(team, id, { current: docs })).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({ progress_current: web, progress_done: [] });
  });

  it("changes nothing and answers undefined for a Repo done outside the Scan's Assets", async () => {
    const { team, id } = await runningScan();
    await scans.recordProgress(team, id, { current: web });

    expect(
      await scans.recordProgress(team, id, { done: { asset: docs, outcome: "read", found: 1 } }),
    ).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({ progress_current: web, progress_done: [] });
  });

  it("changes nothing and answers undefined for a Repo already done, whatever its outcome", async () => {
    const { team, id } = await runningScan();
    await scans.recordProgress(team, id, { done: readWeb });
    await scans.recordProgress(team, id, { current: api });

    expect(
      await scans.recordProgress(team, id, { done: { ...readWeb, outcome: "partial", found: 5 } }),
    ).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({
      progress_current: api,
      progress_done: [readWeb],
    });
  });

  it("changes nothing and answers undefined for a current Repo already done, so it's never current and done at once", async () => {
    const { team, id } = await runningScan();
    await scans.recordProgress(team, id, { current: web });
    await scans.recordProgress(team, id, { done: readWeb });
    await scans.recordProgress(team, id, { current: api });

    expect(await scans.recordProgress(team, id, { current: web })).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({
      progress_current: api,
      progress_done: [readWeb],
    });
  });
});

describe("Scans.recordProgress on a Scan that isn't running changes nothing and answers undefined", () => {
  /** A Team's Guard Scan of web and api, moved through `moves` as its Job would. */
  async function scanMoved(moves: Exclude<ScanState, "queued">[]) {
    const team = await newTeam(withTeam);
    const { id } = await queueScan(scans, team, "guard", [web, api]);
    for (const state of moves) await scans.move(team, id, state);
    return { team, id };
  }

  it.each<[string, Exclude<ScanState, "queued">[]]>([
    ["queued", []],
    ["done", ["running", "done"]],
    ["failed", ["running", "failed"]],
  ])("a %s Scan", async (_state, moves) => {
    const { team, id } = await scanMoved(moves);
    const before = await storedProgress(team, id);

    expect(await scans.recordProgress(team, id, { current: web })).toBeUndefined();
    expect(await scans.recordProgress(team, id, { done: readWeb })).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual(before);
  });

  it("a Scan the running limit ended", async () => {
    const { team, id } = await runningScan();
    await setRunningSince(withTeam, team, id, RUNNING_SCAN_LIMIT_MINUTES + 1);
    expect(await scans.get(team, id)).toMatchObject({ state: "failed" });

    expect(await scans.recordProgress(team, id, { current: web })).toBeUndefined();
    expect(await scans.recordProgress(team, id, { done: readWeb })).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({ progress_current: null, progress_done: [] });
  });

  it("a Scan still stored running past the running limit, which no read has ended yet", async () => {
    const { team, id } = await runningScan();
    await setRunningSince(withTeam, team, id, RUNNING_SCAN_LIMIT_MINUTES + 1);

    expect(await scans.recordProgress(team, id, { current: web })).toBeUndefined();
    expect(await scans.recordProgress(team, id, { done: readWeb })).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({ progress_current: null, progress_done: [] });
  });

  it("an id the Team doesn't have", async () => {
    const team = await newTeam(withTeam);

    expect(await scans.recordProgress(team, "no-such-scan", { current: web })).toBeUndefined();
  });
});

describe("Scans.recordProgress runs under the Team's row-level security (story 15)", () => {
  it("called as Team B with Team A's running Scan id, it changes nothing in Team A's row", async () => {
    const { team: teamA, id } = await runningScan();
    await scans.recordProgress(teamA, id, { current: web });
    const teamB = await newTeam(withTeam);

    expect(await scans.recordProgress(teamB, id, { done: readWeb })).toBeUndefined();
    expect(await scans.recordProgress(teamB, id, { current: api })).toBeUndefined();

    expect(await storedProgress(teamA, id)).toEqual({
      progress_current: web,
      progress_done: [],
    });
  });
});

describe("Scans.move and the progress", () => {
  /** A running Scan with web done and api being read. */
  async function halfway() {
    const scan = await runningScan();
    await scans.recordProgress(scan.team, scan.id, { current: web });
    await scans.recordProgress(scan.team, scan.id, { done: readWeb });
    await scans.recordProgress(scan.team, scan.id, { current: api });
    return scan;
  }

  it.each(["done", "failed"] as const)(
    "to %s clears the current Repo and keeps the Repos done",
    async (state) => {
      const { team, id } = await halfway();

      const moved = await scans.move(team, id, state);

      expect(moved?.progress).toEqual({ current: null, done: [readWeb] });
      expect((await scans.get(team, id))?.progress).toEqual({ current: null, done: [readWeb] });
    },
  );

  it("to running again, a retried Job, resets the progress", async () => {
    const { team, id } = await halfway();

    const moved = await scans.move(team, id, "running");

    expect(moved?.progress).toEqual(NONE);
    expect((await scans.get(team, id))?.progress).toEqual(NONE);
  });

  it("to running from failed, a rerun, resets the progress", async () => {
    const { team, id } = await halfway();
    await scans.move(team, id, "failed");

    const moved = await scans.move(team, id, "running");

    expect(moved?.progress).toEqual(NONE);
  });

  it("leaves the progress of a move that moved nothing as it was", async () => {
    const { team, id } = await halfway();
    await scans.move(team, id, "done");

    expect(await scans.move(team, id, "running")).toBeUndefined();

    expect(await storedProgress(team, id)).toEqual({
      progress_current: null,
      progress_done: [readWeb],
    });
  });
});

describe("The running limit and the progress", () => {
  it("ending a Scan with a current Repo clears it and keeps the Repos done", async () => {
    const { team, id } = await runningScan();
    await scans.recordProgress(team, id, { done: readWeb });
    await scans.recordProgress(team, id, { current: api });
    await setRunningSince(withTeam, team, id, RUNNING_SCAN_LIMIT_MINUTES + 1);

    expect(await scans.get(team, id)).toMatchObject({
      state: "failed",
      progress: { current: null, done: [readWeb] },
    });
    expect(await storedProgress(team, id)).toEqual({
      progress_current: null,
      progress_done: [readWeb],
    });
  });
});
