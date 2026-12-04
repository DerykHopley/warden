// A Device's report as one Guard Scan (Guard Local spec #562, story 9 and 10; #823, #824): what it covers, and the
// Observations a login outside the Laptop profile's allowed orgs, or a hash outside the accepted releases, makes. No
// database: the route test reconciles them.
import { Observation, type DeviceReportBody } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { deviceReportCoverage, deviceReportObservations } from "./device-report.ts";
import {
  DEVICE_HASH_MISMATCH_RULE as HASH_RULE,
  DEVICE_LOGIN_OUTSIDE_ORG_RULE as RULE,
  DEVICE_UNROUTED_CLAUDE_FOLDER_RULE as FOLDER_RULE,
} from "./device-rules.ts";
import type { AcceptedReleaseHashes } from "./release-hashes.ts";

const ORG_A = "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a";
const ORG_B = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const SHA = "a".repeat(64);
/** A hash no list accepts, its digits all different near the front, so a 12-digit cut is told from a 13-digit one. */
const OTHER = "0123456789abcdef".repeat(4);
const DEVICE = { team: "org_a", id: "3f2a1b0c-0000-4000-8000-000000000001" };
const AT = "2026-12-01T09:00:00.000Z";

/** A list accepting the fixture hash for every component. */
const ACCEPTING: AcceptedReleaseHashes = {
  "guard-local": [SHA],
  safeagents: [SHA],
  plugin: [SHA],
};

const report = (loginOrg: string | null): DeviceReportBody => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.1.1", sha256: SHA },
  safeagents: null,
  plugin: null,
});

const observed = (body: DeviceReportBody, allowed: string[], accepted = ACCEPTING) =>
  deviceReportObservations(DEVICE, body, allowed, accepted);

describe("a report's Scan", () => {
  it("covers exactly the Device's Asset and every Device Rule, as Guard, started when received", () => {
    expect(deviceReportCoverage(DEVICE, AT)).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      started_at: AT,
      team: "org_a",
      module: "guard",
      assets: [{ kind: "device", ref: DEVICE.id }],
      rules: [RULE.ruleId, HASH_RULE.ruleId, FOLDER_RULE.ruleId],
    });
  });

  it("has a fresh id each time", () => {
    const first = deviceReportCoverage(DEVICE, AT).id;
    expect(deviceReportCoverage(DEVICE, AT).id).not.toBe(first);
  });
});

describe("the outside-org Observation", () => {
  it("is one High Observation at the agent's login-org setting, naming the org it saw", () => {
    const observations = observed(report(ORG_B), [ORG_A]);
    expect(observations).toHaveLength(1);
    const [seen] = observations;
    expect(Observation.parse(seen)).toEqual(seen);
    expect(seen).toMatchObject({
      asset: { kind: "device", ref: DEVICE.id },
      rule_id: RULE.ruleId,
      location: { kind: "setting", name: "claude-code.login-org" },
      severity: "high",
    });
    expect(seen?.evidence.summary).toContain(ORG_B);
  });

  it("ends its evidence summary with the Rule's fix, and holds nothing else from the report", () => {
    const [seen] = observed(report(ORG_B), [ORG_A]);
    expect(seen?.title).toBe(RULE.title);
    expect(seen?.evidence.summary.endsWith(RULE.fix)).toBe(true);
    expect(seen?.evidence.summary).not.toContain(SHA);
    expect(seen?.evidence.summary).not.toContain("0.1.1");
    // The Location already names the agent; the summary holds only the org UUID from the body.
    expect(seen?.evidence.summary).not.toContain("claude-code");
  });

  it("names an org sent in upper case in lower case, as a profile stores it", () => {
    const [seen] = observed(report(ORG_B.toUpperCase()), [ORG_A]);
    expect(seen?.evidence.summary).toContain(ORG_B);
  });

  it.each([
    ["an allowed org", ORG_A, [ORG_A]],
    ["an allowed org sent in upper case", ORG_A.toUpperCase(), [ORG_A]],
    ["the second of two allowed orgs", ORG_B, [ORG_A, ORG_B]],
    ["a signed-out agent", null, [ORG_A]],
  ])("isn't made for %s", (_name, loginOrg, allowed) => {
    expect(observed(report(loginOrg), allowed)).toEqual([]);
  });

  it("isn't made for a report listing no agents", () => {
    const empty: DeviceReportBody = { ...report(null), agents: [] };
    expect(observed(empty, [ORG_A])).toEqual([]);
  });
});

describe("the hash-mismatch Observation", () => {
  it("is one High Observation at guard-local.sha256 for a Guard Local hash outside its list", () => {
    const body: DeviceReportBody = {
      ...report(ORG_A),
      guard_local: { version: "0.1.1", sha256: OTHER },
    };
    const observations = observed(body, [ORG_A]);
    expect(observations).toHaveLength(1);
    const [seen] = observations;
    expect(Observation.parse(seen)).toEqual(seen);
    expect(seen).toMatchObject({
      asset: { kind: "device", ref: DEVICE.id },
      rule_id: HASH_RULE.ruleId,
      location: { kind: "setting", name: "guard-local.sha256" },
      severity: "high",
      title: HASH_RULE.title,
    });
  });

  it("names the component, Guard Local's version and the hash's first 12 hex digits, then the fix, and no more", () => {
    const body: DeviceReportBody = {
      ...report(ORG_A),
      guard_local: { version: "0.1.1", sha256: OTHER },
    };
    const summary = observed(body, [ORG_A])[0]?.evidence.summary ?? "";
    expect(summary).toContain("Guard Local");
    expect(summary).toContain("0.1.1");
    expect(summary).toContain(OTHER.slice(0, 12));
    expect(summary).not.toContain(OTHER.slice(0, 13));
    expect(summary.endsWith(HASH_RULE.fix)).toBe(true);
  });

  it.each([
    ["safeagents", "SafeAgents"],
    ["plugin", "plugin"],
  ] as const)(
    "is one at %s.sha256 for that hash outside its list, naming it",
    (component, named) => {
      const body: DeviceReportBody = { ...report(ORG_A), [component]: { sha256: OTHER } };
      const observations = observed(body, [ORG_A]);
      expect(observations).toHaveLength(1);
      const [seen] = observations;
      expect(seen?.location).toEqual({ kind: "setting", name: `${component}.sha256` });
      expect(seen?.evidence.summary).toContain(named);
      expect(seen?.evidence.summary).toContain(OTHER.slice(0, 12));
      expect(seen?.evidence.summary).not.toContain(OTHER.slice(0, 13));
      // Only Guard Local's version is in a report.
      expect(seen?.evidence.summary).not.toContain("0.1.1");
    },
  );

  it("is one per component, each checked against its own list", () => {
    // SHA is accepted for Guard Local only, so SafeAgents and the plugin reporting it are each a mismatch.
    const body: DeviceReportBody = {
      ...report(ORG_A),
      safeagents: { sha256: SHA },
      plugin: { sha256: SHA },
    };
    const accepted = { "guard-local": [SHA], safeagents: [], plugin: [] };
    expect(observed(body, [ORG_A], accepted).map((seen) => seen.location)).toEqual([
      { kind: "setting", name: "safeagents.sha256" },
      { kind: "setting", name: "plugin.sha256" },
    ]);
  });

  it("isn't made for a hash in its list, or a component reported as null", () => {
    const body: DeviceReportBody = { ...report(ORG_A), safeagents: { sha256: SHA }, plugin: null };
    expect(observed(body, [ORG_A])).toEqual([]);
  });

  it("is made for every reported component when every list is empty", () => {
    const body: DeviceReportBody = {
      ...report(ORG_A),
      safeagents: { sha256: SHA },
      plugin: { sha256: SHA },
    };
    const empty = { "guard-local": [], safeagents: [], plugin: [] };
    expect(observed(body, [ORG_A], empty)).toHaveLength(3);
  });
});

describe("the unrouted-folder Observation", () => {
  it("is one Medium Observation at claude-code.settings-folders for a count of 2, saying 2, then the fix", () => {
    const observations = observed({ ...report(ORG_A), other_claude_folders: 2 }, [ORG_A]);
    expect(observations).toHaveLength(1);
    const [seen] = observations;
    expect(Observation.parse(seen)).toEqual(seen);
    expect(seen).toMatchObject({
      asset: { kind: "device", ref: DEVICE.id },
      rule_id: "guard/device-unrouted-claude-folder",
      location: { kind: "setting", name: "claude-code.settings-folders" },
      severity: "medium",
      title: FOLDER_RULE.title,
    });
    expect(seen?.evidence.summary).toMatch(/\b2\b/);
    expect(seen?.evidence.summary.endsWith(FOLDER_RULE.fix)).toBe(true);
  });

  it("says one folder, not one folders, for a count of 1", () => {
    const [seen] = observed({ ...report(ORG_A), other_claude_folders: 1 }, [ORG_A]);
    expect(seen?.evidence.summary).toMatch(/\b1 other Claude settings folder\b(?!s)/);
  });

  it.each([
    ["a count of 0", { other_claude_folders: 0 }],
    ["no field", {}],
  ])("isn't made for %s", (_name, fields) => {
    expect(observed({ ...report(ORG_A), ...fields }, [ORG_A])).toEqual([]);
  });
});

describe("a report breaking both Rules", () => {
  it("makes both Rules' Observations", () => {
    const body: DeviceReportBody = {
      ...report(ORG_B),
      guard_local: { version: "0.1.1", sha256: OTHER },
    };
    expect(observed(body, [ORG_A]).map((seen) => [seen.rule_id, seen.location])).toEqual([
      [RULE.ruleId, { kind: "setting", name: "claude-code.login-org" }],
      [HASH_RULE.ruleId, { kind: "setting", name: "guard-local.sha256" }],
    ]);
  });
});
