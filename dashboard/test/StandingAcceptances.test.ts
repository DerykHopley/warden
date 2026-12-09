// The Standing acceptance form's review-day bound (#842 review): a year from today, in the person's own day. And its
// reading of the server's 400 (#1232): one plain sentence by each field it names, or the line under Set.
import { describe, expect, it } from "vitest";
import {
  acceptanceRefusal,
  latestReviewDay,
  REFUSED_ACCEPTANCE,
} from "../src/StandingAcceptances.tsx";

describe("latestReviewDay", () => {
  it.each([
    ["an ordinary day", new Date(2026, 11, 2, 15, 30), "2027-12-02"],
    ["the last day of a month", new Date(2026, 0, 31), "2027-01-31"],
    // Next year has no Feb 29: the bound stays in February rather than roll over to Mar 1, past a year.
    ["Feb 29", new Date(2028, 1, 29, 23, 0), "2029-02-28"],
  ])("on %s, is the same day next year, or that month's last day", (_case, now, day) => {
    expect(latestReviewDay(now)).toBe(day);
  });
});

/** Every sentence a reading shows, by field and under Set, as one text to search for code names. */
const shown = (read: ReturnType<typeof acceptanceRefusal>) =>
  [...Object.values(read.fields), read.general].join(" ");

describe("acceptanceRefusal", () => {
  it.each([
    [
      "over a year out",
      "reviewAt: is over a year from now",
      "Pick a review date at most a year from today.",
    ],
    ["not later than now", "reviewAt: isn't later than now", "Pick a review date after today."],
    ["missing", "reviewAt: is missing", "Pick a review date."],
    ["not a date", "reviewAt: isn't a date and time", "Pick a review date."],
  ])(
    "reads a review date %s as one sentence under Review date, never its code name",
    (_case, words, sentence) => {
      const read = acceptanceRefusal(words);

      expect(read).toEqual({ fields: { reviewAt: sentence }, general: null });
      expect(shown(read)).not.toMatch(/reviewAt/);
    },
  );

  it.each([
    ["empty", "reason: is empty", "Add a reason."],
    ["only whitespace", "reason: is only whitespace", "Add a reason."],
    ["too long", "reason: is over 2000 characters", "A reason can be at most 2,000 characters."],
    [
      "holding a NUL",
      "reason: holds a NUL character, which Warden can't store",
      "The reason holds a NUL character, which Warden can't store. Take it out.",
    ],
    [
      "in other words",
      "reason: isn't text",
      "Warden doesn't take this reason. Check it and try again.",
    ],
  ])("reads a reason %s as its sentence under Reason", (_case, words, sentence) => {
    expect(acceptanceRefusal(words)).toEqual({ fields: { reason: sentence }, general: null });
  });

  it("reads the Rule as its sentence under the Rule select", () => {
    const read = acceptanceRefusal(
      `ruleId: isn't "guard/device-login-outside-org" or "guard/device-hash-mismatch"`,
    );

    expect(read).toEqual({
      fields: { ruleId: "Warden doesn't take this Rule. Reload the page and pick one again." },
      general: null,
    });
    expect(shown(read)).not.toMatch(/ruleId|guard\//);
  });

  it("reads the Devices as their sentence under the Devices select", () => {
    const read = acceptanceRefusal(`deviceKind: isn't "company" or "personal"`);

    expect(read).toEqual({
      fields: { deviceKind: "Warden doesn't take these Devices. Reload the page and pick again." },
      general: null,
    });
    expect(shown(read)).not.toMatch(/deviceKind/);
  });

  it("reads each field a 400 names, keeping the first sentence for a field named twice", () => {
    expect(
      acceptanceRefusal("reason: is empty; reviewAt: is over a year from now; reason: isn't text"),
    ).toEqual({
      fields: {
        reason: "Add a reason.",
        reviewAt: "Pick a review date at most a year from today.",
      },
      general: null,
    });
  });

  it.each([
    ["the body", "body: isn't a JSON object"],
    ["a field the form doesn't show", "setBy: holds a field Warden doesn't take: setBy"],
    ["a path under a field", "reason.0: is empty"],
    ["no <path>: shape", "Something went wrong"],
    ["no words", ""],
  ])(
    "reads a 400 naming %s as only the line under Set, never the server's words",
    (_case, words) => {
      const read = acceptanceRefusal(words);

      expect(read).toEqual({ fields: {}, general: REFUSED_ACCEPTANCE });
      expect(REFUSED_ACCEPTANCE).toBe(
        "Warden refused this Standing acceptance. Check each field and try again.",
      );
    },
  );

  it("reads a field it names under that field, and a part naming none as the line under Set", () => {
    expect(
      acceptanceRefusal("reviewAt: is over a year from now; body: isn't a JSON object"),
    ).toEqual({
      fields: { reviewAt: "Pick a review date at most a year from today." },
      general: REFUSED_ACCEPTANCE,
    });
  });
});
