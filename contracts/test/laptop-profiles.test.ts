// Standing acceptances' contracts (Guard Local spec #562, story 3; #837): the body an Admin sets one with, what an
// answer carries, and the Laptop profiles list's field for them.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  LaptopProfilesBody,
  StandingAcceptance,
  StandingAcceptanceRule,
  StandingAcceptanceSetBody,
} from "../src/index.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";

const tomorrow = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();

const setBody = (fields: Record<string, unknown> = {}) => ({
  ruleId: "guard/device-login-outside-org",
  deviceKind: "personal",
  reason: "Contractors sign in to their own org on their own laptops",
  reviewAt: tomorrow(),
  ...fields,
});

describe("StandingAcceptanceRule", () => {
  it("is the two Device Rules, and only them", () => {
    expect(StandingAcceptanceRule.options).toEqual([
      "guard/device-login-outside-org",
      "guard/device-hash-mismatch",
    ]);
  });
});

describe("StandingAcceptanceSetBody", () => {
  it.each([
    ["the outside-org Rule on Personal devices", {}],
    [
      "the hash-mismatch Rule on Company devices",
      { ruleId: "guard/device-hash-mismatch", deviceKind: "company" },
    ],
    ["a 2,000-character reason", { reason: "x".repeat(2000) }],
  ])("takes %s", (_name, fields) => {
    const body = setBody(fields);
    expect(StandingAcceptanceSetBody.parse(body)).toEqual(body);
  });

  it.each([
    ["a Judge Rule", { ruleId: "guard/agent-sends-secrets" }, "ruleId"],
    ["a Repo Rule", { ruleId: "guard/agent-can-read-env" }, "ruleId"],
    ["a kind of server", { deviceKind: "server" }, "deviceKind"],
    ["a blank reason", { reason: " \n\t" }, "reason"],
    ["an empty reason", { reason: "" }, "reason"],
    ["a reason over 2,000 characters", { reason: "x".repeat(2001) }, "reason"],
    ["a review date of now", { reviewAt: new Date().toISOString() }, "reviewAt"],
    [
      "a review date an hour ago",
      { reviewAt: new Date(Date.now() - 3600_000).toISOString() },
      "reviewAt",
    ],
    ["a review date that isn't a date-time", { reviewAt: "next week" }, "reviewAt"],
    ["an unknown field", { team: "org_other" }, "team"],
    ["a setBy, which is the session's", { setBy: "user_other" }, "setBy"],
  ])("refuses %s", (_name, fields, field) => {
    expectRefused(StandingAcceptanceSetBody, setBody(fields), field);
  });

  it("words a past review date as the review date's", () => {
    expectIssueAt(
      StandingAcceptanceSetBody,
      setBody({ reviewAt: new Date(Date.now() - 3600_000).toISOString() }),
      ["reviewAt"],
      /^reviewAt must be later than now$/,
    );
  });

  it.each([
    ["a body that isn't JSON (parsed as undefined)", undefined],
    ["an array", []],
  ])("refuses %s", (_name, body) => {
    expect(StandingAcceptanceSetBody.safeParse(body).success).toBe(false);
  });
});

describe("StandingAcceptance and LaptopProfilesBody", () => {
  const acceptance = {
    id: randomUUID(),
    laptopProfileId: randomUUID(),
    ruleId: "guard/device-hash-mismatch",
    deviceKind: "company",
    reason: "Our own build of the plugin",
    reviewAt: "2026-12-01T09:00:00Z",
    setBy: "user_admin",
    setAt: "2026-11-01T09:00:00.123Z",
  };

  it("carries a Standing acceptance with a review date already passed: the list shows those too", () => {
    expect(StandingAcceptance.parse(acceptance)).toEqual(acceptance);
  });

  it("lists the Standing acceptances beside the profiles and the assignments", () => {
    const body = { profiles: [], assignments: [], standingAcceptances: [acceptance] };
    expect(LaptopProfilesBody.parse(body)).toEqual(body);
    expectRefused(LaptopProfilesBody, { profiles: [], assignments: [] }, "standingAcceptances");
  });
});
