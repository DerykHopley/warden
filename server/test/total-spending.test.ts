// A person's Total spending limit (#1710): every paid call reserved for a person is charged to them on the spending
// ledger (its `person_id`), and their total across every Team they're in stops their calls at the limit, never reset.
// The per-Team daily limits stay as they were (spending.test.ts). On the suite's shared database, each case with Teams
// and a person of its own.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createSpending,
  TEAM_DAILY_SPENDING_LIMIT_USD,
  TOTAL_SPENDING_LIMIT_USD,
  UNBILLED,
  UNPRICED_CALL_USD,
  type Spending,
} from "../src/spending.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { newTeam, spentInTotal } from "./helpers.ts";

let pool: pg.Pool;
let withTeam: WithTeam;
let spending: Spending;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  spending = createSpending({ withTeam, totalLimitUsd: TOTAL_SPENDING_LIMIT_USD });
});

afterAll(() => pool.end());

/** A person no other case charges. */
const newPerson = () => `user_total_${randomUUID().replaceAll("-", "")}`;

const judgeCall = (person: string | null) =>
  ({ path: "judge", model: "test/judge-model", person }) as const;

/** The Team's ledger rows' people, oldest first, read as that Team. */
const people = (team: string) =>
  withTeam(team, async (tx) =>
    (await tx.selectFrom("spending_ledger").select("person_id").orderBy("id").execute()).map(
      (row) => row.person_id,
    ),
  );

/** Reserves `count` calls for `person` in `team`, each expected to go through. */
async function reserveMany(team: string, person: string, count: number) {
  for (let i = 0; i < count; i++) {
    expect(await spending.reserve(team, judgeCall(person))).toEqual({ id: expect.any(String) });
  }
}

/** The person's Total spending, read as `team`. */
const totalOf = (team: string, person: string) => spentInTotal(withTeam, team, person);

describe("a person's Total spending limit", () => {
  it("stops one person in two Teams once their spend across both reaches it: the next reservation in either is refused", async () => {
    const person = newPerson();
    const first = await newTeam(withTeam, [[person, "admin"]]);
    const second = await newTeam(withTeam, [[person, "member"]]);
    // Ten calls at the assumed $0.05 are $0.50: five in each Team, each Team far below its own daily limit.
    await reserveMany(first, person, 5);
    await reserveMany(second, person, 5);

    expect(await totalOf(second, person)).toBeCloseTo(TOTAL_SPENDING_LIMIT_USD, 9);
    expect(await spending.reserve(first, judgeCall(person))).toEqual({
      limited: TOTAL_SPENDING_LIMIT_USD,
      total: true,
    });
    expect(await spending.reserve(second, { ...judgeCall(person), path: "chat" })).toEqual({
      limited: TOTAL_SPENDING_LIMIT_USD,
      total: true,
    });
    expect(await spending.spentToday(first)).toBeLessThan(TEAM_DAILY_SPENDING_LIMIT_USD);
    expect(await people(first)).toEqual(Array(5).fill(person));
    expect(await people(second)).toEqual(Array(5).fill(person));
  });

  it("counts what a call cost once it's settled, the correction charged to the same person", async () => {
    const person = newPerson();
    const team = await newTeam(withTeam, [[person, "admin"]]);
    const reserved = await spending.reserve(team, judgeCall(person));
    if ("limited" in reserved) throw new Error("expected a reservation");
    expect(await totalOf(team, person)).toBe(UNPRICED_CALL_USD);

    await spending.settle(team, reserved, {
      inputTokens: 10,
      outputTokens: 2,
      costUsd: 0.00321,
      costBasis: "stated",
    });

    expect(await totalOf(team, person)).toBeCloseTo(0.00321, 9);
    expect(await people(team)).toEqual([person, person]);
  });

  it("takes back a call that wasn't billed", async () => {
    const person = newPerson();
    const team = await newTeam(withTeam, [[person, "admin"]]);
    const reserved = await spending.reserve(team, judgeCall(person));
    if ("limited" in reserved) throw new Error("expected a reservation");

    await spending.settle(team, reserved, UNBILLED);

    expect(await totalOf(team, person)).toBe(0);
  });

  it("takes turns per person across Teams: of ten reservations at once at $0.45, one goes through", async () => {
    const person = newPerson();
    const teams = [
      await newTeam(withTeam, [[person, "admin"]]),
      await newTeam(withTeam, [[person, "admin"]]),
    ];
    await reserveMany(teams[0]!, person, 9);

    const reserved = await Promise.all(
      Array.from({ length: 10 }, (_, i) => spending.reserve(teams[i % 2]!, judgeCall(person))),
    );

    expect(reserved.filter((one) => !("limited" in one))).toHaveLength(1);
    expect(await totalOf(teams[0]!, person)).toBeCloseTo(TOTAL_SPENDING_LIMIT_USD, 9);
  });

  it("lets a call charged to nobody through, in a Team whose person is at the limit, and adds it to nobody's total", async () => {
    const person = newPerson();
    const team = await newTeam(withTeam, [[person, "admin"]]);
    await reserveMany(team, person, 10);

    expect(await spending.reserve(team, judgeCall(null))).toEqual({ id: expect.any(String) });
    expect(await totalOf(team, person)).toBeCloseTo(TOTAL_SPENDING_LIMIT_USD, 9);
    expect((await people(team)).at(-1)).toBeNull();
  });

  it("follows the deploy setting: a limit of $0 stops a person's first call", async () => {
    const person = newPerson();
    const team = await newTeam(withTeam, [[person, "admin"]]);
    const none = createSpending({ withTeam, totalLimitUsd: 0 });

    expect(await none.reserve(team, judgeCall(person))).toEqual({ limited: 0, total: true });
    expect(await people(team)).toEqual([]);
  });
});
