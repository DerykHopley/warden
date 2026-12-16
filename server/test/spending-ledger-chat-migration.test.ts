// 0028_spending_ledger_chat on data the last release (0027) stored (spec #1072, slice 2a): the ledger's path check takes
// Ask Warden's `chat` path beside the Judge's, still refuses a path it doesn't name, and keeps every row the last release
// wrote. A database of its own, migrated to 0027, written as the app wrote it then, then migrated to the shipped
// migrations. That the ledger stays append-only is spending-ledger-append-only.test.ts's, on the shipped migrations.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, seedTeam } from "./helpers.ts";

const team = `org_upgrade_${randomUUID()}`;

let withTeam: WithTeam;
let end: (() => Promise<void>) | undefined;
let before: Record<string, unknown>[] = [];

const ledgerRows = (run: WithTeam) =>
  run(team, (tx) => tx.selectFrom("spending_ledger").selectAll().orderBy("id").execute());

/** A row on `path`, as the spending store writes a known cost. */
const row = (path: string) => ({
  team_id: team,
  // The column's type names only the shipped paths; the check is what's under test.
  path: path as "judge",
  model: "test/model",
  input_tokens: 10,
  output_tokens: 2,
  cost_usd: 0.001,
  cost_basis: "stated" as const,
});

beforeAll(async () => {
  const made = await ownDatabase(["warden_app"], {
    upTo: "0027_first_day_place",
    before: async ({ warden_app: app }) => {
      await seedTeam(app, team, [[ADMIN, "admin"]]);
      await app(team, (tx) => tx.insertInto("spending_ledger").values(row("judge")).execute());
      before = await ledgerRows(app);
    },
  });
  end = made.end;
  withTeam = made.withTeamAs.warden_app;
}, 30_000);

afterAll(() => end?.(), 30_000);

describe("0028_spending_ledger_chat on a database 0027 wrote", () => {
  it("keeps the Judge's rows as they were", async () => {
    expect(before).toHaveLength(1);
    // As they were, plus the person a later migration adds to each row (0043, #1710): none for a row before it.
    expect(await ledgerRows(withTeam)).toEqual(before.map((row) => ({ ...row, person_id: null })));
  });

  it("takes a row on the chat path", async () => {
    await withTeam(team, (tx) => tx.insertInto("spending_ledger").values(row("chat")).execute());

    expect((await ledgerRows(withTeam)).map((stored) => stored.path)).toEqual(["judge", "chat"]);
  });

  it("still refuses a path it doesn't name", async () => {
    await expect(
      withTeam(team, (tx) => tx.insertInto("spending_ledger").values(row("other")).execute()),
    ).rejects.toThrow(/spending_ledger_path_check/);
  });
});
