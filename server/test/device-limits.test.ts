// Device-code login's limits (Guard Local spec #562, slice 4, #790), on a test clock: each counts in this instance's
// memory, holds the next attempt back with the whole seconds to wait, and lets it through once its window is over.
import { describe, expect, it } from "vitest";
import {
  APPROVAL_REFUSALS_PER_10_MINUTES,
  createDeviceLimits,
  POLLS_PER_MINUTE,
  STARTS_PER_HOUR_PER_TEAM,
  STARTS_PER_MINUTE,
} from "../src/modules/guard/device-limits.ts";

const MINUTE = 60_000;

function onTestClock() {
  const clock = { at: 1_000_000 };
  return { clock, limits: createDeviceLimits({ now: () => clock.at }) };
}

/** Runs `attempt` `times` times, expecting each let through. */
function allow(times: number, attempt: () => number | undefined) {
  for (let i = 0; i < times; i++) expect(attempt()).toBeUndefined();
}

describe("the start limit per address", () => {
  it("lets 10 through in a minute, holds the 11th for the rest of it, then lets it through", () => {
    const { clock, limits } = onTestClock();
    expect(STARTS_PER_MINUTE).toBe(10);
    allow(10, () => limits.startFrom("203.0.113.7"));
    clock.at += 20_000;
    expect(limits.startFrom("203.0.113.7")).toBe(40);
    expect(limits.startFrom("203.0.113.8")).toBeUndefined();
    clock.at += 40_000;
    expect(limits.startFrom("203.0.113.7")).toBeUndefined();
  });

  it("counts two addresses in one IPv6 /64 as one", () => {
    const { limits } = onTestClock();
    for (let i = 0; i < 10; i++) {
      expect(limits.startFrom(i % 2 === 0 ? "2001:db8:1:2::1" : "2001:db8:1:2:ffff::9")).toBe(
        undefined,
      );
    }
    expect(limits.startFrom("2001:db8:1:2::abcd")).toBe(60);
    expect(limits.startFrom("2001:db8:1:3::1")).toBeUndefined();
  });
});

describe("the start limit per Team", () => {
  it("lets 30 through in an hour, holds the 31st, and takes back a start that wrote nothing", () => {
    const { clock, limits } = onTestClock();
    expect(STARTS_PER_HOUR_PER_TEAM).toBe(30);
    allow(30, () => limits.startFor("org_a"));
    expect(limits.startFor("org_a")).toBe(3600);
    expect(limits.startFor("org_b")).toBeUndefined();
    limits.takeBackStart("org_b");
    allow(30, () => limits.startFor("org_b"));
    expect(limits.startFor("org_b")).toBe(3600);
    clock.at += 60 * MINUTE;
    expect(limits.startFor("org_a")).toBeUndefined();
  });
});

describe("the poll limit per address", () => {
  it("lets 120 through in a minute and holds the 121st", () => {
    const { clock, limits } = onTestClock();
    expect(POLLS_PER_MINUTE).toBe(120);
    allow(120, () => limits.pollFrom("203.0.113.7"));
    expect(limits.pollFrom("203.0.113.7")).toBe(60);
    clock.at += MINUTE;
    expect(limits.pollFrom("203.0.113.7")).toBeUndefined();
  });
});

describe("the refused-approval limit per person", () => {
  it("holds the 11th approval after 10 refused in 10 minutes, counting only refusals", () => {
    const { clock, limits } = onTestClock();
    expect(APPROVAL_REFUSALS_PER_10_MINUTES).toBe(10);
    // An approval that wasn't refused is taken back, so it doesn't count.
    expect(limits.countRefusal("user_a")).toBeUndefined();
    limits.uncountRefusal("user_a");
    allow(10, () => limits.countRefusal("user_a"));
    expect(limits.countRefusal("user_a")).toBe(600);
    expect(limits.countRefusal("user_b")).toBeUndefined();
    clock.at += 10 * MINUTE;
    expect(limits.countRefusal("user_a")).toBeUndefined();
  });
});
