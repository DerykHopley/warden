// The Standing acceptance form's review-day bound (#842 review): a year from today, in the person's own day.
import { describe, expect, it } from "vitest";
import { latestReviewDay } from "../src/StandingAcceptances.tsx";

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
