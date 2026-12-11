// The Device API's limits (Guard Local spec #562, slice 4, #790; reports, #823; heartbeats, #824), on a test clock:
// each counts in this instance's memory, holds the next attempt back with the whole seconds to wait, and lets it
// through once its window is over.
import { describe, expect, it } from "vitest";
import {
  APPROVAL_REFUSALS_PER_10_MINUTES,
  createDeviceLimits,
  HEARTBEATS_PER_HOUR_PER_DEVICE,
  HEARTBEATS_PER_HOUR_PER_TEAM,
  POLLS_PER_MINUTE,
  REPORTS_PER_HOUR_PER_DEVICE,
  REPORTS_PER_HOUR_PER_TEAM,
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

describe("the start limit per Team and address", () => {
  it("lets 30 through in an hour, holds the 31st, and takes back a start that wrote nothing", () => {
    const { clock, limits } = onTestClock();
    expect(STARTS_PER_HOUR_PER_TEAM).toBe(30);
    allow(30, () => limits.startFor("org_a", "203.0.113.7"));
    expect(limits.startFor("org_a", "203.0.113.7")).toBe(3600);
    expect(limits.startFor("org_b", "203.0.113.7")).toBeUndefined();
    limits.takeBackStart("org_b", "203.0.113.7");
    allow(30, () => limits.startFor("org_b", "203.0.113.7"));
    expect(limits.startFor("org_b", "203.0.113.7")).toBe(3600);
    clock.at += 60 * MINUTE;
    expect(limits.startFor("org_a", "203.0.113.7")).toBeUndefined();
  });

  it("counts each address on its own, two addresses in one IPv6 /64 as one (#1669)", () => {
    const { limits } = onTestClock();
    allow(30, () => limits.startFor("org_a", "203.0.113.7"));
    expect(limits.startFor("org_a", "203.0.113.7")).toBe(3600);
    expect(limits.startFor("org_a", "203.0.113.8")).toBeUndefined();
    allow(30, () => limits.startFor("org_a", "2001:db8:1:2::1"));
    expect(limits.startFor("org_a", "2001:db8:1:2:ffff::9")).toBe(3600);
    limits.takeBackStart("org_a", "2001:db8:1:2::abcd");
    expect(limits.startFor("org_a", "2001:db8:1:2::1")).toBeUndefined();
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

const device = (id: string, team = "org_a") => ({ id, team });

describe("the report limit per Device", () => {
  it("lets 12 through in an hour, holds the 13th, while a second Device in the Team gets through", () => {
    const { clock, limits } = onTestClock();
    expect(REPORTS_PER_HOUR_PER_DEVICE).toBe(12);
    allow(12, () => limits.report(device("d1")));
    clock.at += 15 * MINUTE;
    expect(limits.report(device("d1"))).toBe(45 * 60);
    expect(limits.report(device("d2"))).toBeUndefined();
    clock.at += 45 * MINUTE;
    expect(limits.report(device("d1"))).toBeUndefined();
  });

  it("takes back a report whose store call threw", () => {
    const { limits } = onTestClock();
    allow(12, () => limits.report(device("d1")));
    limits.takeBackReport(device("d1"));
    expect(limits.report(device("d1"))).toBeUndefined();
    expect(limits.report(device("d1"))).toBe(3600);
  });
});

describe("the report limit per Team", () => {
  it("lets 600 through in an hour across Devices, holds the 601st, and counts each Team apart", () => {
    const { clock, limits } = onTestClock();
    expect(REPORTS_PER_HOUR_PER_TEAM).toBe(600);
    // 60 Devices, 10 reports each: none reaches its own limit.
    for (let i = 0; i < 600; i++) {
      expect(limits.report(device(`d${i % 60}`))).toBeUndefined();
    }
    expect(limits.report(device("d60"))).toBe(3600);
    expect(limits.report(device("e1", "org_b"))).toBeUndefined();
    clock.at += 60 * MINUTE;
    expect(limits.report(device("d60"))).toBeUndefined();
  });

  it("doesn't count a report the Team's limit held against its Device", () => {
    const { clock, limits } = onTestClock();
    for (let i = 0; i < 600; i++) limits.report(device(`d${(i % 60) + 1}`));
    clock.at += MINUTE;
    // d0's first 12 are all held by the Team.
    for (let i = 0; i < 12; i++) expect(limits.report(device("d0"))).toBe(59 * 60);
    // Once the Team's hour is over, d0 still has its whole 12, in its own window begun a minute later.
    clock.at += 59 * MINUTE;
    allow(12, () => limits.report(device("d0")));
    expect(limits.report(device("d0"))).toBe(60);
  });

  it("takes back the Team's count too when a store call threw", () => {
    const { limits } = onTestClock();
    for (let i = 0; i < 600; i++) limits.report(device(`d${i % 60}`));
    limits.takeBackReport(device("d0"));
    expect(limits.report(device("d61"))).toBeUndefined();
    expect(limits.report(device("d62"))).toBe(3600);
  });
});

describe("the heartbeat limit per Device (#824)", () => {
  it("lets 60 through in an hour, holds the 61st, while a second Device in the Team gets through", () => {
    const { clock, limits } = onTestClock();
    expect(HEARTBEATS_PER_HOUR_PER_DEVICE).toBe(60);
    allow(60, () => limits.heartbeat(device("d1")));
    clock.at += 15 * MINUTE;
    expect(limits.heartbeat(device("d1"))).toBe(45 * 60);
    expect(limits.heartbeat(device("d2"))).toBeUndefined();
    clock.at += 45 * MINUTE;
    expect(limits.heartbeat(device("d1"))).toBeUndefined();
  });

  it("counts apart from reports", () => {
    const { limits } = onTestClock();
    allow(12, () => limits.report(device("d1")));
    allow(60, () => limits.heartbeat(device("d1")));
    expect(limits.report(device("d1"))).toBe(3600);
    expect(limits.heartbeat(device("d1"))).toBe(3600);
  });

  it("takes back a heartbeat whose store call threw", () => {
    const { limits } = onTestClock();
    allow(60, () => limits.heartbeat(device("d1")));
    limits.takeBackHeartbeat(device("d1"));
    expect(limits.heartbeat(device("d1"))).toBeUndefined();
    expect(limits.heartbeat(device("d1"))).toBe(3600);
  });
});

describe("the heartbeat limit per Team (#824)", () => {
  it("lets 3000 through in an hour across Devices, holds the 3001st, and counts each Team apart", () => {
    const { clock, limits } = onTestClock();
    expect(HEARTBEATS_PER_HOUR_PER_TEAM).toBe(3000);
    // 60 Devices, 50 heartbeats each: none reaches its own limit.
    for (let i = 0; i < 3000; i++) {
      expect(limits.heartbeat(device(`d${i % 60}`))).toBeUndefined();
    }
    expect(limits.heartbeat(device("d60"))).toBe(3600);
    expect(limits.heartbeat(device("e1", "org_b"))).toBeUndefined();
    clock.at += 60 * MINUTE;
    expect(limits.heartbeat(device("d60"))).toBeUndefined();
  });

  it("doesn't count a heartbeat the Team's limit held against its Device", () => {
    const { clock, limits } = onTestClock();
    for (let i = 0; i < 3000; i++) limits.heartbeat(device(`d${(i % 60) + 1}`));
    clock.at += MINUTE;
    // d0's first 60 are all held by the Team.
    for (let i = 0; i < 60; i++) expect(limits.heartbeat(device("d0"))).toBe(59 * 60);
    // Once the Team's hour is over, d0 still has its whole 60, in its own window begun a minute later.
    clock.at += 59 * MINUTE;
    allow(60, () => limits.heartbeat(device("d0")));
    expect(limits.heartbeat(device("d0"))).toBe(60);
  });

  it("takes back the Team's count too when a store call threw", () => {
    const { limits } = onTestClock();
    for (let i = 0; i < 3000; i++) limits.heartbeat(device(`d${i % 60}`));
    limits.takeBackHeartbeat(device("d0"));
    expect(limits.heartbeat(device("d61"))).toBeUndefined();
    expect(limits.heartbeat(device("d62"))).toBe(3600);
  });
});
