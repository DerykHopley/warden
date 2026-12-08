import { describe, expect, it } from "vitest";
import { NUL_MESSAGE, ScanBody, StartScanBody } from "../src/index.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";

const repo = (n: number) => ({ kind: "repo", ref: `https://github.com/example/app-${n}` }) as const;

describe("StartScanBody", () => {
  it("takes a module and 1 to 100 Assets", () => {
    const one = { module: "guard", assets: [repo(1)] };
    const hundred = { module: "guard", assets: Array.from({ length: 100 }, (_, i) => repo(i)) };

    expect(StartScanBody.parse(one)).toEqual(one);
    expect(StartScanBody.parse(hundred)).toEqual(hundred);
  });

  it.each([
    ["an unknown module", { module: "audit", assets: [repo(1)] }, "module"],
    ["no Assets", { module: "guard", assets: [] }, "assets"],
    [
      "101 Assets",
      { module: "guard", assets: Array.from({ length: 101 }, (_, i) => repo(i)) },
      "assets",
    ],
    [
      "Rules, which come from the scanner",
      { module: "guard", assets: [repo(1)], rules: [] },
      "rules",
    ],
    [
      "a Team, which comes from the session",
      { module: "guard", assets: [repo(1)], team: "t" },
      "team",
    ],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(StartScanBody, body, field);
  });

  it("refuses an Asset listed twice, on the later one", () => {
    expectIssueAt(
      StartScanBody,
      { module: "guard", assets: [repo(1), repo(2), repo(1)] },
      ["assets", 2],
      /assets\[0\]/,
    );
  });

  it("refuses an Agent session, as a Scan does", () => {
    expectIssueAt(
      StartScanBody,
      { module: "guard", assets: [repo(1), { kind: "agent_session", ref: "s-1" }] },
      ["assets", 1],
      /never rescanned/,
    );
  });

  // Postgres can't store a NUL in text, so an Asset's ref refuses one, naming it (#304, as #248's decision bodies).
  it("refuses an Asset's ref holding a NUL, naming it", () => {
    expectIssueAt(
      StartScanBody,
      { module: "guard", assets: [repo(1), { kind: "repo", ref: "https://github.com/a\0b" }] },
      ["assets", 1, "ref"],
      new RegExp(`^${NUL_MESSAGE}$`),
    );
  });
});

describe("ScanBody", () => {
  const queued = {
    id: "scan-1",
    module: "guard",
    state: "queued",
    assets: [repo(1)],
    rules: ["guard/agent-can-read-env"],
    queued_at: "2026-11-25T09:00:00.000Z",
    started_at: null,
    ended_at: null,
    progress: { current: null, done: [] },
  };

  /** A running Scan of two Repos: one read with 3 problems found, the second being read now. */
  const running = {
    ...queued,
    state: "running",
    assets: [repo(1), repo(2)],
    started_at: "2026-11-25T09:00:20.000Z",
    progress: { current: repo(2), done: [{ asset: repo(1), outcome: "read", found: 3 }] },
  };

  it("reads a queued Scan, its later times null and no progress yet", () => {
    expect(ScanBody.parse(queued)).toEqual(queued);
  });

  it("reads a running Scan's progress: the Repo being read and each Repo done", () => {
    expect(ScanBody.parse(running)).toEqual(running);
  });

  it.each(["read", "partial", "skipped", "dropped"])(
    "reads a Repo done with the outcome %s, and 0 found",
    (outcome) => {
      const scan = {
        ...running,
        progress: { current: null, done: [{ asset: repo(1), outcome, found: 0 }] },
      };

      expect(ScanBody.parse(scan)).toEqual(scan);
    },
  );

  it.each([
    ["a negative found", { asset: repo(1), outcome: "read", found: -1 }, "found"],
    ["a fractional found", { asset: repo(1), outcome: "read", found: 1.5 }, "found"],
    ["an outcome outside the four", { asset: repo(1), outcome: "clean", found: 0 }, "outcome"],
    ["no found", { asset: repo(1), outcome: "read" }, "found"],
  ])("refuses a Repo done with %s", (_name, done, field) => {
    expectIssueAt(ScanBody, { ...running, progress: { current: null, done: [done] } }, [
      "progress",
      "done",
      0,
      field,
    ]);
  });

  // Progress names Repos only: the Scan Job reads Repos, so another kind of Asset is a mistake.
  it.each(["product", "device", "agent_session"])(
    "refuses a current Asset or an Asset done of kind %s",
    (kind) => {
      const other = { kind, ref: "x-1" };

      expectIssueAt(ScanBody, { ...running, progress: { current: other, done: [] } }, [
        "progress",
        "current",
        "kind",
      ]);
      expectIssueAt(
        ScanBody,
        {
          ...running,
          progress: { current: null, done: [{ asset: other, outcome: "read", found: 0 }] },
        },
        ["progress", "done", 0, "asset", "kind"],
      );
    },
  );

  it("refuses a Scan with no progress", () => {
    expectRefused(ScanBody, { ...queued, progress: undefined }, "progress");
  });

  it("refuses a state outside the four", () => {
    expectRefused(ScanBody, { ...queued, state: "cancelled" }, "state");
  });

  it("names no Team and no person: they stay on the server", () => {
    expectRefused(ScanBody, { ...queued, team: "org_a" }, "team");
    expectRefused(ScanBody, { ...queued, requested_by: "user_a" }, "requested_by");
  });
});
