// Who a Judge run is charged to (#1710): the developer whose session it is (their claimed pseudonym's person, or a
// Guard Local Device's person), else the Admin who issued the Team's hook token; and a run whose person reached their
// Total spending limit leaves the session unjudged, marked so. A Team's own model is charged to nobody. One Judge run
// as `createJudge` makes it, on the suite's shared database, with OpenRouter faked at its HTTP boundary. Each case has
// a Team, people and a session of its own.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { judgeSettings } from "../src/config.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import {
  createAgentSessions,
  JUDGE_CLAIM_MINUTES,
  type AgentSessions,
  type AgentSessionTables,
} from "../src/modules/guard/agent-sessions.ts";
import { JUDGE_SWEEP_LIMIT } from "../src/modules/guard/daily-step.ts";
import { createHookSettings } from "../src/modules/guard/hook-settings.ts";
import { createJudge } from "../src/modules/guard/judge.ts";
import { openRouterModel } from "../src/modules/guard/judge-model.ts";
import { createSpending, TOTAL_SPENDING_LIMIT_USD, type Spending } from "../src/spending.ts";
import { runJudgeJob } from "../src/scan-job.ts";
import { judge, MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { fakeOpenRouter, verdict, withUsage } from "./fake-openrouter.ts";
import { logEntries, newTeam, spentInTotal } from "./helpers.ts";

let pool: pg.Pool;
let withTeam: WithTeam;
let sessions: AgentSessions;
let findings: Findings;
let spending: Spending;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  sessions = createAgentSessions({ withTeam });
  findings = createFindings({ withTeam, moveRules: MOVE_RULES });
  spending = createSpending({ withTeam, totalLimitUsd: TOTAL_SPENDING_LIMIT_USD });
});

afterAll(() => pool.end());

/** A person no other case charges. */
const newPerson = (who: string) => `user_${who}_${randomUUID().replaceAll("-", "")}`;
/** A pseudonym as the hook endpoint stores one: 64 hex digits. */
const newPseudonym = () => randomBytes(32).toString("hex");

/** A clean verdict, with the cost OpenRouter states. */
const pricedVerdict = () =>
  withUsage(verdict([]), { prompt_tokens: 1234, completion_tokens: 56, cost: 0.00321 });

/** A Team with an Admin (who issues its hook token) and a developer, each a person of the case's own. */
async function team() {
  const admin = newPerson("admin");
  const developer = newPerson("dev");
  const id = await newTeam(withTeam, [
    [admin, "admin"],
    [developer, "member"],
  ]);
  await createHookSettings({ withTeam }).issueToken(id, { issuedBy: admin });
  return { id, admin, developer };
}

/** Links `person` to `pseudonym` in the Team, as a claim in the members module does. */
const link = (team: string, person: string, pseudonym: string) =>
  withTeam(team, (tx) =>
    tx
      .insertInto("pseudonym_links")
      .values({ team_id: team, user_id: person, pseudonym, linked_by: person })
      .execute(),
  );

/** An ended session of three events under `developer`, stored for `person` when a Device's events name one. */
async function endedSession(
  team: string,
  { developer = null, person }: { developer?: string | null; person?: string } = {},
) {
  const sessionId = `sess-${randomUUID()}`;
  for (const name of ["SessionStart", "PostToolUse", "SessionEnd"]) {
    await sessions.store(team, {
      sessionId,
      name,
      tool: name === "PostToolUse" ? "Read" : null,
      fields: { hook_event_name: name },
      developer,
      ended: name === "SessionEnd",
      refusedEvents: 0,
      ...(person === undefined ? {} : { person }),
    });
  }
  return sessionId;
}

/** One run of the Judge on OpenRouter's model (faked), or on the Team's own when `own`. */
const run = (team: string, sessionId: string, { own = false }: { own?: boolean } = {}) =>
  createJudge({
    agentSessions: sessions,
    findings,
    spending,
    modelFor: () => {
      const model = openRouterModel({
        apiKey: "sk-or-v1-test",
        model: "test/judge-model",
        fetch: fakeOpenRouter(pricedVerdict).fetch,
      });
      return Promise.resolve(own ? { ...model, paid: false } : model);
    },
  }).run(team, sessionId);

/** The Team's ledger rows' people, oldest first. */
const charged = (team: string) =>
  withTeam(team, async (tx) =>
    (await tx.selectFrom("spending_ledger").select("person_id").orderBy("id").execute()).map(
      (row) => row.person_id,
    ),
  );

/** The session's row, as the Total spending limit marks it. */
const sessionRow = (team: string, sessionId: string) =>
  withTeam(team, (tx) =>
    tx
      .$extendTables<AgentSessionTables>()
      .selectFrom("agent_sessions")
      .select(["judged_at", "total_limit_at"])
      .where("session_id", "=", sessionId)
      .executeTakeFirstOrThrow(),
  );

/** The person's Total spending, read as `team`. */
const totalOf = (team: string, person: string) => spentInTotal(withTeam, team, person);

/** Charges `person` up to `usd` in `team`, as reserved calls of $0.05 do. */
async function spendUpTo(team: string, person: string, usd: number) {
  while ((await totalOf(team, person)) < usd - 1e-9) {
    const reserved = await spending.reserve(team, { path: "chat", model: "test/m", person });
    if ("limited" in reserved) throw new Error("expected a reservation");
  }
}

describe("who a Judge run is charged to", () => {
  it("charges a claimed pseudonym's session to the developer who claimed it", async () => {
    const { id, developer } = await team();
    const pseudonym = newPseudonym();
    await link(id, developer, pseudonym);
    const sessionId = await endedSession(id, { developer: pseudonym });

    await expect(run(id, sessionId)).resolves.toMatchObject({ kind: "judged" });

    expect(await charged(id)).toEqual([developer, developer]);
    expect(await totalOf(id, developer)).toBeCloseTo(0.00321, 9);
  });

  it("charges a Guard Local session to its Device's person, whether or not a pseudonym is linked yet", async () => {
    const { id, developer } = await team();
    const sessionId = await endedSession(id, { person: developer });

    await expect(run(id, sessionId)).resolves.toMatchObject({ kind: "judged" });

    expect(await charged(id)).toEqual([developer, developer]);
  });

  it("charges an unclaimed pseudonym's session to the Admin who issued the Team's hook token", async () => {
    const { id, admin } = await team();
    const sessionId = await endedSession(id, { developer: newPseudonym() });

    await expect(run(id, sessionId)).resolves.toMatchObject({ kind: "judged" });

    expect(await charged(id)).toEqual([admin, admin]);
  });

  it("charges a session that named no developer to the Admin who issued the Team's newest hook token", async () => {
    const { id } = await team();
    const newer = newPerson("admin");
    await withTeam(id, (tx) =>
      tx
        .insertInto("team_members")
        .values({ team_id: id, user_id: newer, role: "admin" })
        .execute(),
    );
    await createHookSettings({ withTeam }).issueToken(id, { issuedBy: newer });
    const sessionId = await endedSession(id);

    await run(id, sessionId);

    expect(await charged(id)).toEqual([newer, newer]);
  });

  it("adds nothing to anyone's total on the Team's own model", async () => {
    const { id, admin, developer } = await team();
    const pseudonym = newPseudonym();
    await link(id, developer, pseudonym);
    const sessionId = await endedSession(id, { developer: pseudonym });

    await expect(run(id, sessionId, { own: true })).resolves.toMatchObject({ kind: "judged" });

    expect(await charged(id)).toEqual([]);
    expect(await totalOf(id, developer)).toBe(0);
    expect(await totalOf(id, admin)).toBe(0);
  });
});

describe("a Judge run at its person's Total spending limit", () => {
  it("leaves the session unjudged, marked as stopped by the limit, and makes no call", async () => {
    const { id, developer } = await team();
    await spendUpTo(id, developer, TOTAL_SPENDING_LIMIT_USD);
    const sessionId = await endedSession(id, { person: developer });

    await expect(run(id, sessionId)).resolves.toEqual({
      kind: "limited",
      spent: TOTAL_SPENDING_LIMIT_USD,
      total: true,
    });

    expect(await sessionRow(id, sessionId)).toEqual({
      judged_at: null,
      total_limit_at: expect.any(Date),
    });
    // What the Finding's session record reads.
    expect(await sessions.record(id, sessionId)).toMatchObject({
      judgedAt: null,
      totalLimitReached: true,
    });
  });

  it("drops the mark when a later run stops for another reason, so only the latest run's stop reads as the limit", async () => {
    const { id, developer } = await team();
    const sessionId = await endedSession(id, { person: developer });
    const claimed = async () => {
      const claim = await sessions.claim(id, sessionId);
      if (claim.kind !== "claimed") throw new Error("expected a claim");
      return claim;
    };
    await sessions.release(id, sessionId, await claimed(), { totalLimited: true });
    expect(await sessions.record(id, sessionId)).toMatchObject({ totalLimitReached: true });

    // A later run released for another reason: the Team's daily limit, a model that failed.
    await sessions.release(id, sessionId, await claimed());

    expect(await sessionRow(id, sessionId)).toEqual({ judged_at: null, total_limit_at: null });
    expect(await sessions.record(id, sessionId)).not.toHaveProperty("totalLimitReached");
  });

  it("is left out of the daily sweep, which still lists the Team's other missed sessions", async () => {
    const { id, developer } = await team();
    await spendUpTo(id, developer, TOTAL_SPENDING_LIMIT_USD);
    const stopped = await endedSession(id, { person: developer });
    await run(id, stopped);
    const missed = await endedSession(id);
    for (const sessionId of [stopped, missed]) {
      await withTeam(id, (tx) =>
        tx
          .$extendTables<AgentSessionTables>()
          .updateTable("agent_sessions")
          .set({ ended_at: sql<Date>`now() - make_interval(mins => ${JUDGE_CLAIM_MINUTES + 5})` })
          .where("session_id", "=", sessionId)
          .execute(),
      );
    }

    expect(await sessions.listMissed(id, JUDGE_SWEEP_LIMIT)).toEqual([missed]);
  });

  it("still judges the session on the Team's own model", async () => {
    const { id, developer } = await team();
    await spendUpTo(id, developer, TOTAL_SPENDING_LIMIT_USD);
    const sessionId = await endedSession(id, { person: developer });

    await expect(run(id, sessionId, { own: true })).resolves.toMatchObject({ kind: "judged" });

    expect(await sessionRow(id, sessionId)).toEqual({
      judged_at: expect.any(Date),
      total_limit_at: null,
    });
  });
});

describe("the Scan Job's Judge run, wired as it deploys", () => {
  it("stops at WARDEN_TOTAL_SPENDING_LIMIT_USD and logs that the person's Total spending limit is reached", async () => {
    const { id, developer } = await team();
    const sessionId = await endedSession(id, { person: developer });
    const fake = fakeOpenRouter(pricedVerdict);
    const lines: string[] = [];
    const logger = createLogger((line) => lines.push(line));

    const code = await runJudgeJob({
      team: id,
      sessionId,
      judge: judge({
        withTeam,
        // Set to nothing, as the preview can be, so the first call is over it.
        settings: judgeSettings({
          OPENROUTER_API_KEY: "sk-or-v1-test",
          WARDEN_TOTAL_SPENDING_LIMIT_USD: "0",
        }),
        fetch: fake.fetch,
        logger,
      }),
      logger,
    });

    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(logEntries(lines.join("")).map((entry) => entry.message)).toContain(
      "judge run: the person's Total spending limit is reached; the session stays unjudged",
    );
    expect(await sessionRow(id, sessionId)).toEqual({
      judged_at: null,
      total_limit_at: expect.any(Date),
    });
  });
});
