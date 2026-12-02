// A Device's report as one Guard Scan (Guard Local spec #562, story 9; #823): what it covers, and the Observations a
// login outside the Laptop profile's allowed orgs makes. No database: the route test reconciles them.
import { Observation, type DeviceReportBody } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { deviceReportScan } from "./device-report.ts";
import { DEVICE_LOGIN_OUTSIDE_ORG, DEVICE_RULES } from "./device-rules.ts";

const ORG_A = "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a";
const ORG_B = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const SHA = "a".repeat(64);
const DEVICE = { team: "org_a", id: "3f2a1b0c-0000-4000-8000-000000000001" };
const AT = "2026-12-01T09:00:00.000Z";

const report = (loginOrg: string | null): DeviceReportBody => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.1.1", sha256: SHA },
  safeagents: null,
  plugin: null,
});

describe("a report's Scan", () => {
  it("covers exactly the Device's Asset and the Device Rule, as Guard, started when received", () => {
    const { coverage } = deviceReportScan(DEVICE, report(ORG_A), [ORG_A], AT);
    expect(coverage).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      started_at: AT,
      team: "org_a",
      module: "guard",
      assets: [{ kind: "device", ref: DEVICE.id }],
      rules: [DEVICE_LOGIN_OUTSIDE_ORG],
    });
  });

  it("has a fresh id each time", () => {
    const first = deviceReportScan(DEVICE, report(ORG_A), [ORG_A], AT).coverage.id;
    expect(deviceReportScan(DEVICE, report(ORG_A), [ORG_A], AT).coverage.id).not.toBe(first);
  });
});

describe("the outside-org Observation", () => {
  it("is one High Observation at the agent's login-org setting, naming the org it saw", () => {
    const { observations } = deviceReportScan(DEVICE, report(ORG_B), [ORG_A], AT);
    expect(observations).toHaveLength(1);
    const [seen] = observations;
    expect(Observation.parse(seen)).toEqual(seen);
    expect(seen).toMatchObject({
      asset: { kind: "device", ref: DEVICE.id },
      rule_id: DEVICE_LOGIN_OUTSIDE_ORG,
      location: { kind: "setting", name: "claude-code.login-org" },
      severity: "high",
    });
    expect(seen?.evidence.summary).toContain(ORG_B);
  });

  it("ends its evidence summary with the Rule's fix, and holds nothing else from the report", () => {
    const [seen] = deviceReportScan(DEVICE, report(ORG_B), [ORG_A], AT).observations;
    const rule = DEVICE_RULES.find((r) => r.ruleId === DEVICE_LOGIN_OUTSIDE_ORG);
    expect(seen?.title).toBe(rule?.title);
    expect(seen?.evidence.summary.endsWith(rule?.fix ?? "?")).toBe(true);
    expect(seen?.evidence.summary).not.toContain(SHA);
    expect(seen?.evidence.summary).not.toContain("0.1.1");
    // The Location already names the agent; the summary holds only the org UUID from the body.
    expect(seen?.evidence.summary).not.toContain("claude-code");
  });

  it("names an org sent in upper case in lower case, as a profile stores it", () => {
    const [seen] = deviceReportScan(DEVICE, report(ORG_B.toUpperCase()), [ORG_A], AT).observations;
    expect(seen?.evidence.summary).toContain(ORG_B);
  });

  it.each([
    ["an allowed org", ORG_A, [ORG_A]],
    ["an allowed org sent in upper case", ORG_A.toUpperCase(), [ORG_A]],
    ["the second of two allowed orgs", ORG_B, [ORG_A, ORG_B]],
    ["a signed-out agent", null, [ORG_A]],
  ])("isn't made for %s", (_name, loginOrg, allowed) => {
    expect(deviceReportScan(DEVICE, report(loginOrg), allowed, AT).observations).toEqual([]);
  });

  it("isn't made for a report listing no agents", () => {
    const empty: DeviceReportBody = { ...report(null), agents: [] };
    expect(deviceReportScan(DEVICE, empty, [ORG_A], AT).observations).toEqual([]);
  });

  it("isn't made for hashes no list knows: they raise nothing yet", () => {
    const hashed: DeviceReportBody = {
      ...report(ORG_A),
      safeagents: { sha256: "b".repeat(64) },
      plugin: { sha256: "c".repeat(64) },
    };
    expect(deviceReportScan(DEVICE, hashed, [ORG_A], AT).observations).toEqual([]);
  });
});
