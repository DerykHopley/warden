// Feedback (#1712): what a signed-in person sends from the Feedback button, and what an Operator's Feedback page reads.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FEEDBACK_TEXT_MAX,
  FeedbackItem,
  FeedbackListBody,
  SendFeedbackBody,
} from "../src/index.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";

const send = (fields: Record<string, unknown> = {}) => ({
  text: "The Findings table is hard to read on my phone.",
  page: "/findings",
  contactOk: true,
  ...fields,
});

describe("SendFeedbackBody", () => {
  it("takes the text, the page and the tick box, with the text trimmed", () => {
    expect(SendFeedbackBody.parse(send({ text: "  Too slow.  " }))).toEqual({
      text: "Too slow.",
      page: "/findings",
      contactOk: true,
    });
  });

  it(`takes text of exactly ${FEEDBACK_TEXT_MAX} characters, and the tick box unticked`, () => {
    const text = "a".repeat(FEEDBACK_TEXT_MAX);
    expect(SendFeedbackBody.parse(send({ text, contactOk: false }))).toMatchObject({
      text,
      contactOk: false,
    });
  });

  it.each([
    ["empty", ""],
    ["spaces only", "   \n "],
  ])("refuses text that is %s, in a plain sentence", (_name, text) => {
    expectIssueAt(SendFeedbackBody, send({ text }), ["text"], /^Write your Feedback/);
  });

  it(`refuses text over ${FEEDBACK_TEXT_MAX} characters, in a plain sentence`, () => {
    expectIssueAt(
      SendFeedbackBody,
      send({ text: "a".repeat(FEEDBACK_TEXT_MAX + 1) }),
      ["text"],
      /at most 2,000 characters/,
    );
  });

  it.each([
    ["a full address", "https://warden.example/findings"],
    ["a query", "/findings?finding=F-1"],
    ["a fragment", "/findings#F-1"],
    ["no leading slash", "findings"],
    ["a space", "/find ings"],
    ["a path over 200 characters", `/${"a".repeat(200)}`],
  ])("refuses a page with %s: only a path is kept", (_name, page) => {
    expectRefused(SendFeedbackBody, send({ page }), "page");
  });

  it("refuses a tick box that isn't true or false", () => {
    expectRefused(SendFeedbackBody, send({ contactOk: "yes" }), "contactOk");
  });

  it("refuses any field beyond the three", () => {
    expectRefused(SendFeedbackBody, send({ findings: ["F-1"] }), "findings");
  });
});

const item = (fields: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  text: "Too slow.",
  page: "/findings",
  sentAt: "2026-12-16T09:00:00.123Z",
  contactOk: true,
  email: "ada@example.com",
  deletedAccount: false,
  ...fields,
});

describe("FeedbackItem", () => {
  it.each([
    ["one whose sender ticked the box, with their email", {}],
    ["one whose sender didn't, with no email", { contactOk: false, email: null }],
    ["one whose sender ticked, whose email couldn't be read", { email: null }],
    [
      "one whose sender deleted their account, unticked with no email (#1725)",
      { contactOk: false, email: null, deletedAccount: true },
    ],
  ])("takes %s", (_name, fields) => {
    const body = item(fields);
    expect(FeedbackItem.parse(body)).toEqual(body);
  });

  it("refuses an email beside an unticked box: it's never shown then", () => {
    expectRefused(FeedbackItem, item({ contactOk: false }), "email");
  });

  it("refuses a ticked box on a deleted account's piece: no one is left to contact (#1725)", () => {
    expectRefused(FeedbackItem, item({ email: null, deletedAccount: true }), "contactOk");
  });

  it("refuses a piece that doesn't say whether its sender's account was deleted", () => {
    expectRefused(FeedbackItem, item({ deletedAccount: undefined }), "deletedAccount");
  });

  it("refuses a sender's user id: the page never shows it", () => {
    expectRefused(FeedbackItem, item({ userId: "user_ada" }), "userId");
  });
});

describe("FeedbackListBody", () => {
  it("takes a list of Feedback", () => {
    const body = { feedback: [item(), item({ contactOk: false, email: null })] };
    expect(FeedbackListBody.parse(body)).toEqual(body);
  });
});
