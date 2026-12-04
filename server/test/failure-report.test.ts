import { describe, expect, it } from "vitest";
import { failureText } from "./failure-report.ts";

describe("failureText", () => {
  it("gives each step's start and time, from the test's start", () => {
    const text = failureText({
      began: 1000,
      now: 1900,
      steps: [
        { name: "seed", start: 1000, end: 1120 },
        { name: "server start", start: 1120, end: 1800 },
      ],
      attached: [],
    });

    expect(text).toBe(
      [
        "Steps, at ms from the test's start:",
        "  seed: at 0, took 120 ms",
        "  server start: at 120, took 680 ms",
      ].join("\n"),
    );
  });

  it("names a step still running when the test failed, with how long it had run", () => {
    const text = failureText({
      began: 0,
      now: 5006,
      steps: [
        { name: "seed", start: 0, end: 90 },
        { name: "Overview request", start: 900 },
      ],
      attached: [],
    });

    expect(text).toContain("  Overview request: at 900, still running after 4106 ms");
  });

  it("adds each attached text under its label, and says when one is empty", () => {
    const text = failureText({
      began: 0,
      now: 10,
      steps: [],
      attached: [
        { label: "the server's output", text: '{"message":"listening"}\n' },
        { label: "the second server's output", text: "" },
      ],
    });

    expect(text).toBe(
      [
        "Steps, at ms from the test's start:",
        "  (none started)",
        "",
        "the server's output:",
        '{"message":"listening"}',
        "",
        "the second server's output:",
        "(empty)",
      ].join("\n"),
    );
  });
});
