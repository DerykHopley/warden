import { describe, it } from "vitest";
import { MeSession, MeSessionsBody } from "../src/index.ts";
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
