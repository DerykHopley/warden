import { describe, expect, it } from "vitest";
import { ChatConversation, ChatEvent, ChatLimitedBody, ChatQuestion } from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const asked = { finding_id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e", question: "How do I fix it?" };

describe("ChatQuestion", () => {
  it("takes a Finding's id and a question, and nothing else", () => {
    expect(ChatQuestion.parse(asked)).toEqual(asked);
  });

  it.each([
    ["a team field: the Team comes from the session", "team", { ...asked, team: "org_other" }],
  ])("refuses %s", (_case, field, body) => {
    expectRefused(ChatQuestion, body, field);
  });
});

describe("ChatEvent", () => {
  it("takes a done event marked truncated, and refuses one marked not truncated", () => {
    expect(ChatEvent.parse({ type: "done", truncated: true })).toEqual({
      type: "done",
      truncated: true,
    });
    expectRefused(ChatEvent, { type: "done", truncated: false }, "truncated");
  });

  // #1710: an answer ended at the asker's Total spending limit says so, so the panel offers the Feedback form.
  it("takes a failed event marked person_total, and refuses one marked with another limit", () => {
    const ended = { type: "failed", error: "Thank you for trying Warden.", limit: "person_total" };
    expect(ChatEvent.parse(ended)).toEqual(ended);
    expectRefused(ChatEvent, { ...ended, limit: "team_daily" }, "limit");
  });
});

describe("ChatLimitedBody", () => {
  it("takes the person_total limit (#1710)", () => {
    const body = { error: "Thank you for trying Warden.", limit: "person_total" };
    expect(ChatLimitedBody.parse(body)).toEqual(body);
  });
});

describe("ChatConversation", () => {
  const conversation = {
    team: "org_acme",
    turns: [
      { question: "Is this key live?", answer: "Yes. Revoke it." },
      { question: "And then?", answer: "Remove it from the file." },
    ],
  };

  it("takes the person's turns, oldest first", () => {
    expect(ChatConversation.parse(conversation)).toEqual(conversation);
  });

  it.each([
    [
      "a turn's Finding id: the panel doesn't show it",
      "finding",
      { ...conversation, turns: [{ ...conversation.turns[0], finding: "f-1" }] },
    ],
    ["a person: it's always the asking person's", "user_id", { ...conversation, user_id: "u" }],
  ])("refuses %s", (_case, field, body) => {
    expectRefused(ChatConversation, body, field);
  });
});
