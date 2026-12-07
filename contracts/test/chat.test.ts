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
    [
      "a Finding's text: the server reads the record itself",
      "finding",
      { ...asked, finding: { title: "x" } },
    ],
    ["no finding_id", "finding_id", { question: asked.question }],
    ["no question", "question", { finding_id: asked.finding_id }],
    ["an empty finding_id", "finding_id", { ...asked, finding_id: "" }],
    ["a question that isn't text", "question", { ...asked, question: 42 }],
  ])("refuses %s", (_case, field, body) => {
    expectRefused(ChatQuestion, body, field);
  });
});

describe("ChatEvent", () => {
  it.each([
    { type: "text", text: "Upgrade " },
    { type: "done" },
    { type: "done", truncated: true },
    { type: "refused" },
    { type: "failed", error: "Warden's model didn't finish this answer. Try again." },
  ])("takes %j", (event) => {
    expect(ChatEvent.parse(event)).toEqual(event);
  });

  it.each([
    ["an unknown type", "type", { type: "other" }],
    ["a text event with no text", "text", { type: "text" }],
    ["a done event with more", "text", { type: "done", text: "x" }],
    ["a done event marked not truncated", "truncated", { type: "done", truncated: false }],
  ])("refuses %s", (_case, field, event) => {
    expectRefused(ChatEvent, event, field);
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

  it.each([
    ["the person's turns, oldest first", conversation],
    ["no turns", { team: "org_acme", turns: [] }],
  ])("takes %s", (_case, body) => {
    expect(ChatConversation.parse(body)).toEqual(body);
  });

  it.each([
    [
      "a turn's Finding id: the panel doesn't show it",
      "finding",
      { ...conversation, turns: [{ ...conversation.turns[0], finding: "f-1" }] },
    ],
    ["a conversation id: no route takes one", "id", { ...conversation, id: "c-1" }],
    ["a person: it's always the asking person's", "user_id", { ...conversation, user_id: "u" }],
    ["no team", "team", { turns: [] }],
    ["no turns", "turns", { team: "org_acme" }],
    ["a turn with no answer", "answer", { team: "org_acme", turns: [{ question: "q" }] }],
  ])("refuses %s", (_case, field, body) => {
    expectRefused(ChatConversation, body, field);
  });
});

describe("ChatLimitedBody", () => {
  it.each(["person_hourly", "team_daily"])("takes the %s limit", (limit) => {
    const body = { error: "Try again later", limit };

    expect(ChatLimitedBody.parse(body)).toEqual(body);
  });

  it("refuses another limit", () => {
    expectRefused(ChatLimitedBody, { error: "x", limit: "monthly" }, "limit");
  });
});
