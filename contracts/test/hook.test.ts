import { describe, expect, it } from "vitest";
import { MeSession, MeSessionsBody, MY_SESSIONS_LIMIT, SessionOutcome } from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const session = {
  session_id: "sess-1",
  started_at: "2026-11-30T09:00:00.000Z",
  ended_at: "2026-11-30T09:20:00.000Z",
  judged_at: "2026-11-30T09:21:00.000Z",
  outcome: "flagged",
};

const body = { linked: true, sessions: [session], more: false, findings: [] };

describe("MeSessionsBody", () => {
  it("accepts a person's sessions, and a session not ended or judged yet", () => {
    const open = { ...session, ended_at: null, judged_at: null, outcome: null };
    const both = { ...body, sessions: [session, open] };
    expect(MeSessionsBody.parse(both)).toEqual(both);
  });

  it("accepts no link: not linked, with empty lists", () => {
    const none = { linked: false, sessions: [], findings: [], more: false };
    expect(MeSessionsBody.parse(none)).toEqual(none);
  });

  it.each(SessionOutcome.options)("accepts the outcome %s", (outcome) => {
    expect(MeSession.parse({ ...session, outcome }).outcome).toBe(outcome);
  });

  it("refuses an outcome outside SessionOutcome and null", () => {
    expectRefused(MeSession, { ...session, outcome: "passed" }, "outcome");
    expectRefused(MeSessionsBody, { ...body, sessions: [{ ...session, outcome: "" }] }, "outcome");
  });

  it("refuses an unknown field, on the body and on a session", () => {
    expectRefused(MeSessionsBody, { ...body, developer: "abc" }, "developer");
    expectRefused(MeSession, { ...session, developer: "abc" }, "developer");
  });

  it("refuses a time that isn't a timestamp", () => {
    expectRefused(MeSession, { ...session, started_at: "this morning" }, "started_at");
  });

  it("caps a person's list at 50 sessions", () => {
    expect(MY_SESSIONS_LIMIT).toBe(50);
  });
});
