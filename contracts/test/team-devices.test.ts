// The Team's Devices on the dashboard API (Guard Local spec #562, story 8; #870): what `GET /api/team/devices` answers,
// a Device with its person, kind, last seen and latest report, and the body an Admin changes a Device's kind with.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DeviceKindChangeBody, TeamDevice, TeamDevicesBody } from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const report = {
  agents: [{ agent: "claude-code", login_org: "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a" }],
  guard_local: { version: "0.1.1", sha256: "a".repeat(64) },
  safeagents: null,
  plugin: { sha256: "b".repeat(64) },
};

const teamDevice = (fields: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  userId: "user_alice",
  kind: "company",
  createdAt: "2026-12-01T09:00:00Z",
  lastSeenAt: "2026-12-01T09:05:00.123Z",
  latestReport: { receivedAt: "2026-12-01T09:05:00.123Z", report },
  ...fields,
});

describe("TeamDevice", () => {
  it.each([
    ["a Device with its latest report", {}],
    ["a Device never seen, with no report", { lastSeenAt: null, latestReport: null }],
    ["a Personal device", { kind: "personal" }],
  ])("takes %s", (_name, fields) => {
    const body = teamDevice(fields);
    expect(TeamDevice.parse(body)).toEqual(body);
  });

  it.each([
    ["a kind outside DeviceKind", { kind: "laptop" }, "kind"],
    ["an id that isn't a UUID", { id: "device-1" }, "id"],
    ["an empty userId", { userId: "" }, "userId"],
    ["a createdAt that isn't a time", { createdAt: "yesterday" }, "createdAt"],
    [
      "a report that isn't a Device report",
      { latestReport: { receivedAt: "2026-12-01T09:05:00Z", report: { agents: [] } } },
      "guard_local",
    ],
    ["a token hash beside the fields", { tokenHash: "c".repeat(64) }, "tokenHash"],
  ])("refuses %s", (_name, fields, field) => {
    expectRefused(TeamDevice, teamDevice(fields), field);
  });
});

describe("TeamDevicesBody", () => {
  it("takes the Team's Devices, and none", () => {
    const body = { devices: [teamDevice(), teamDevice({ latestReport: null })] };
    expect(TeamDevicesBody.parse(body)).toEqual(body);
    expect(TeamDevicesBody.parse({ devices: [] })).toEqual({ devices: [] });
  });
});

describe("DeviceKindChangeBody", () => {
  it.each(["company", "personal"])("takes %s", (kind) => {
    expect(DeviceKindChangeBody.parse({ kind })).toEqual({ kind });
  });

  it.each([
    ["no kind", {}, "kind"],
    ["a kind outside DeviceKind", { kind: "laptop" }, "kind"],
    ["an extra field", { kind: "personal", userId: "user_bob" }, "userId"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(DeviceKindChangeBody, body, field);
  });
});
