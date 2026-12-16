import { describe, expect, it } from "vitest";
import { AgentSessionBody, MeSession, MeSessionsBody } from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const session = {
  session_id: "sess-1",
  started_at: "2026-11-30T09:00:00.000Z",
  ended_at: "2026-11-30T09:20:00.000Z",
  judged_at: "2026-11-30T09:21:00.000Z",
  outcome: "flagged",
};

const body = { linked: true, sessions: [session], more: false, findings: [], hasDevice: true };

describe("MeSessionsBody", () => {
  it("refuses an unknown field, on the body and on a session", () => {
    expectRefused(MeSessionsBody, { ...body, developer: "abc" }, "developer");
    expectRefused(MeSession, { ...session, developer: "abc" }, "developer");
  });
});

// #1710: a session left unjudged at its person's Total spending limit says so; the flag is there only then.
describe.each([
  ["MeSession", MeSession, session],
  [
    "AgentSessionBody",
    AgentSessionBody,
    {
      developer: null,
      started_at: session.started_at,
      ended_at: session.ended_at,
      judged_at: null,
    },
  ],
] as const)("%s's total_limit_reached", (_name, schema, value) => {
  it("is read as true, or left out", () => {
    expect(schema.parse({ ...value, total_limit_reached: true })).toMatchObject({
      total_limit_reached: true,
    });
    expect(schema.parse(value)).not.toHaveProperty("total_limit_reached");
  });

  it("refuses false, which is said by leaving it out", () => {
    expectRefused(schema, { ...value, total_limit_reached: false }, "total_limit_reached");
  });
});
