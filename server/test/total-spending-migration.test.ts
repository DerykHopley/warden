// 0043_total_spending_limit on data the last release (0042) stored (#1710): the spending ledger gains the person each
// row is charged to, and Agent sessions the person a Device's events name and when a run stopped at that person's Total
// spending limit. Every row the last release wrote keeps what it held, with no person, so it counts for nobody: everyone
// starts at zero. A database of its own, migrated to 0042, written as the app wrote it then, then migrated to the shipped
// migrations.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentSessionTables } from "../src/modules/guard/agent-sessions.ts";
import { createSpending, TOTAL_SPENDING_LIMIT_USD } from "../src/spending.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, seedTeam, spentInTotal } from "./helpers.ts";

const team = `org_upgrade_${randomUUID()}`;
const SESSION = `sess-${randomUUID()}`;

let withTeam: WithTeam;
let end: (() => Promise<void>) | undefined;
let before: Record<string, unknown>[] = [];

const ledgerRows = (run: WithTeam) =>
  run(team, (tx) => tx.selectFrom("spending_ledger").selectAll().orderBy("id").execute());

beforeAll(async () => {
  const made = await ownDatabase(["warden_app"], {
    upTo: "0042_feedback",
    before: async ({ warden_app: app }) => {
      await seedTeam(app, team, [[ADMIN, "admin"]]);
      // As 0042's spending store wrote a call: a reservation at the assumed cost, then its correction.
      await app(team, async (tx) => {
        const { id } = await sql<{ id: string }>`insert into spending_ledger
            (team_id, path, model, input_tokens, output_tokens, cost_usd, cost_basis)
          values (${team}, 'judge', 'test/model', null, null, 0.05, 'assumed') returning id`
          .execute(tx)
          .then((result) => result.rows[0]!);
        await sql`insert into spending_ledger
            (team_id, at, path, model, input_tokens, output_tokens, cost_usd, cost_basis, corrects)
          select team_id, at, path, model, 10, 2, 0.001 - cost_usd, 'stated', id
            from spending_ledger where id = ${id}`.execute(tx);
        await sql`insert into agent_sessions (team_id, session_id, developer, agent)
          values (${team}, ${SESSION}, null, 'claude-code')`.execute(tx);
      });
      before = await ledgerRows(app);
    },
  });
  end = made.end;
  withTeam = made.withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0043_total_spending_limit on a database 0042 wrote", () => {
  it("keeps the ledger's rows as they were, each charged to nobody", async () => {
    expect(before).toHaveLength(2);
    expect(await ledgerRows(withTeam)).toEqual(before.map((row) => ({ ...row, person_id: null })));
  });

  it("counts nothing for anyone: the Team's Admin starts at zero and may reserve", async () => {
    const spending = createSpending({ withTeam, totalLimitUsd: TOTAL_SPENDING_LIMIT_USD });

    expect(await spentInTotal(withTeam, team, ADMIN)).toBe(0);
    await expect(
      spending.reserve(team, { path: "judge", model: "test/model", person: ADMIN }),
    ).resolves.toEqual({ id: expect.any(String) });
  });

  it("keeps the session with no person and no Total spending limit stop", async () => {
    const session = await withTeam(team, (tx) =>
      tx
        .$extendTables<AgentSessionTables>()
        .selectFrom("agent_sessions")
        .select(["person", "total_limit_at"])
        .where("session_id", "=", SESSION)
        .executeTakeFirstOrThrow(),
    );

    expect(session).toEqual({ person: null, total_limit_at: null });
  });
});
