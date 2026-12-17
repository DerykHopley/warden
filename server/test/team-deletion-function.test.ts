// Deleting a Team (#1725, the owner's decision on #6, Q10): one database function, `delete_team`, deletes one Team's
// rows in every table, its append-only records included, children first and the Team row last, in one transaction.
// It's the one path the append-only triggers let through, for the Team withTeam set and in that call only; the
// foreign keys to the Team row stay, without cascade, so a Team table it doesn't cover makes its last delete fail and
// everything it did roll back. It runs on a database of its own: the throwaway table and the deletes would get in the
// way of every other file on the suite's shared database.
import { createHash, randomUUID } from "node:crypto";
import { sql, type Transaction } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/schema.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, newTeam } from "./helpers.ts";

let withTeamAs: Record<"warden_app" | "warden_migrate", WithTeam>;
let pools: Record<"warden_app" | "warden_migrate", pg.Pool>;
let end: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ withTeamAs, pools, end } = await ownDatabase(["warden_app", "warden_migrate"]));
}, 30_000);

afterAll(() => end?.(), 30_000);

/** The tables whose rows the append-only triggers keep. */
const APPEND_ONLY = [
  "control_reviews",
  "finding_history",
  "fix_prs",
  "github_write_grants",
  "hook_tokens",
  "proposals",
  "pseudonym_link_clears",
  "pseudonym_link_log",
  "role_history",
  "spending_ledger",
  "standing_acceptances",
] as const;

/** How many Teams `fillTeam` has filled: it keeps the ids that are unique across Teams apart. */
let filled = 0;

/** One row in every Team table for `team` (its Admin's `team_members` row comes from `newTeam`), written as the
 * tables' owner under the Team's withTeam. */
async function fillTeam(team: string) {
  const n = ++filled;
  const hex = (label: string) =>
    createHash("sha256").update(`${team} ${label}`).digest("hex");
  const profile = randomUUID();
  const statements = [
    sql`insert into agent_sessions (team_id, session_id, developer, agent)
        values (${team}, 'session1', ${hex("developer")}, 'claude-code')`,
    sql`insert into agent_events (team_id, session_id, name, fields)
        values (${team}, 'session1', 'tool_use', '{}')`,
    sql`insert into chat_conversations (team_id, id, user_id) values (${team}, 'chat1', ${ADMIN})`,
    sql`insert into chat_checkpoints (team_id, conversation_id, checkpoint_id, type, checkpoint, metadata)
        values (${team}, 'chat1', 'checkpoint1', 'json', '\\x00', '\\x00')`,
    sql`insert into chat_checkpoint_writes
          (team_id, conversation_id, checkpoint_id, task_id, idx, channel, type, value)
        values (${team}, 'chat1', 'checkpoint1', 'task1', 0, 'messages', 'json', '\\x00')`,
    sql`insert into control_reviews
          (team_id, catalogue, control_ref, worked_out_verdict, outcome, verdict, reviewed_by)
        values (${team}, 'vda-isa-2027.1', '1.3.3', 'evidenced', 'confirmed', 'evidenced', ${ADMIN})`,
    sql`insert into scans (team_id, id, kind, module, started_at)
        values (${team}, 'scan1', 'scan', 'patch', now())`,
    sql`insert into scan_coverage (team_id, scan_id, asset_kind, asset_ref, rule_id)
        values (${team}, 'scan1', 'repo', 'https://github.com/x/y', 'patch/cve')`,
    sql`insert into findings
          (team_id, id, asset_kind, asset_ref, module, rule_id, fingerprint, location, severity, title, evidence,
           status, first_seen_scan, last_seen_scan)
        values (${team}, 'finding1', 'repo', 'https://github.com/x/y', 'patch', 'patch/cve', 'fp', '{}', 'low',
                'A Finding', '{}', 'open', 'scan1', 'scan1')`,
    sql`insert into proposals (team_id, id, finding_id, decision, reason, requested_by_kind, requested_by_id)
        values (${team}, 'proposal1', 'finding1', 'mark_false_positive', 'Not ours', 'person', ${ADMIN})`,
    sql`insert into finding_history
          (team_id, finding_id, status_after, severity_after, actor_kind, actor_id, reason)
        values (${team}, 'finding1', 'open', 'low', 'scan', 'scan1', 'First seen')`,
    sql`insert into fix_prs (team_id, finding_id, url, number, branch, opened_by)
        values (${team}, 'finding1', 'https://github.com/x/y/pull/1', 1, 'warden/fix', ${ADMIN})`,
    sql`insert into scan_requests (team_id, id, module, assets, rules, requested_by)
        values (${team}, 'request1', 'patch', '["https://github.com/x/y"]', '{patch/cve}', ${ADMIN})`,
    sql`insert into github_installations (team_id, installation_id, linked_by)
        values (${team}, ${1000 + n}, ${ADMIN})`,
    sql`insert into repo_assets (team_id, ref, github_id, installation_id)
        values (${team}, 'https://github.com/x/y', ${n}, ${1000 + n})`,
    sql`insert into github_write_installations (team_id, installation_id) values (${team}, ${2000 + n})`,
    sql`insert into github_write_grants (team_id, installation_id, event, caused_by)
        values (${team}, ${2000 + n}, 'granted', ${ADMIN})`,
    sql`insert into laptop_profiles
          (team_id, id, name, agents, mode, allowed_orgs, created_by, updated_by)
        values (${team}, ${profile}, 'Laptops', '{claude-code}', 'flag', array[gen_random_uuid()], ${ADMIN},
                ${ADMIN})`,
    sql`insert into laptop_profile_assignments (team_id, user_id, laptop_profile_id, given_by)
        values (${team}, ${ADMIN}, ${profile}, ${ADMIN})`,
    sql`insert into standing_acceptances
          (team_id, laptop_profile_id, rule_id, device_kind, reason, review_at, set_by)
        values (${team}, ${profile}, 'guard/device-hash-mismatch', 'company', 'Our image', now() + interval '1 day',
                ${ADMIN})`,
    sql`insert into devices (team_id, user_id, kind, token_hash)
        values (${team}, ${ADMIN}, 'company', ${hex("device")})`,
    sql`insert into device_code_requests (team_id, device_code_hash, user_code_hash, kind, expires_at, approved_by)
        values (${team}, ${hex("device code")}, ${hex("user code")}, 'company', now() + interval '10 minutes',
                ${ADMIN})`,
    sql`insert into pseudonym_links (team_id, user_id, pseudonym, linked_by)
        values (${team}, ${ADMIN}, ${hex("pseudonym")}, ${ADMIN})`,
    sql`insert into pseudonym_link_claims (team_id, user_id, pseudonym)
        values (${team}, ${ADMIN}, ${hex("claim")})`,
    sql`insert into pseudonym_link_clears (team_id, user_id, cleared_by) values (${team}, ${ADMIN}, ${ADMIN})`,
    sql`insert into pseudonym_link_log (team_id, user_id, kind, actor_id)
        values (${team}, ${ADMIN}, 'confirmed', ${ADMIN})`,
    sql`insert into first_days (team_id, user_id, lands_on_me) values (${team}, ${ADMIN}, true)`,
    sql`insert into guard_settings (team_id, privacy_tier, set_by) values (${team}, 'metadata', ${ADMIN})`,
    sql`insert into hook_tokens (team_id, token_hash, issued_by) values (${team}, ${hex("hook")}, ${ADMIN})`,
    sql`insert into judge_models (team_id, url, model, set_by)
        values (${team}, 'https://models.example', 'a-model', ${ADMIN})`,
    sql`insert into products (team_id, id, name) values (${team}, 'product1', 'Shop')`,
    sql`insert into product_dependencies (team_id, product_id, framework, version, usage, internet_facing)
        values (${team}, 'product1', 'react', '19.0.0', 'library', false)`,
    sql`insert into role_history (team_id, user_id, role_after, change, actor_id)
        values (${team}, ${ADMIN}, 'admin', 'created_team', ${ADMIN})`,
    sql`insert into spending_ledger (team_id, path, model, cost_usd, cost_basis, person_id)
        values (${team}, 'judge', 'a-model', 0.01, 'stated', ${ADMIN})`,
    sql`insert into team_catalogues (team_id, catalogue, turned_on, set_by)
        values (${team}, 'vda-isa-2027.1', true, ${ADMIN})`,
  ];
  await withTeamAs.warden_migrate(team, async (tx) => {
    for (const statement of statements) await statement.execute(tx);
  });
}

/** Every table with a `team_id` column, and `teams`: the tables a Team's rows sit in. */
async function teamTables(): Promise<string[]> {
  const { rows } = await withTeamAs.warden_migrate("none", (tx) =>
    sql<{ table_name: string }>`
      select table_name::text from information_schema.columns
      where table_schema = 'public' and column_name = 'team_id'
      order by table_name`.execute(tx),
  );
  return [...rows.map((row) => row.table_name), "teams"];
}

/** How many of `team`'s rows each Team table holds, read by the tables' owner under the Team's withTeam. */
async function counts(team: string): Promise<Record<string, number>> {
  const tables = await teamTables();
  return withTeamAs.warden_migrate(team, async (tx) => {
    const found: Record<string, number> = {};
    for (const table of tables) {
      const { rows } = await sql<{ count: number }>`
        select count(*)::int as count from ${sql.table(table)}`.execute(tx);
      found[table] = rows[0].count;
    }
    return found;
  });
}

const deleteTeam = (tx: Transaction<Database>, team: string) =>
  sql`select delete_team(${team})`.execute(tx);

describe("delete_team (Done when 1)", () => {
  it(
    "removes every row of the Team in every Team table, and leaves another Team's rows untouched",
    async () => {
      const gone = await newTeam(withTeamAs.warden_app);
      const kept = await newTeam(withTeamAs.warden_app);
      await fillTeam(gone);
      await fillTeam(kept);
      const before = await counts(gone);
      const keptBefore = await counts(kept);
      // Every Team table holds a row of each Team, so a table the function skipped would show.
      expect(Object.entries(before).filter(([, count]) => count === 0)).toEqual([]);
      expect(Object.entries(keptBefore).filter(([, count]) => count === 0)).toEqual([]);

      await withTeamAs.warden_app(gone, (tx) => deleteTeam(tx, gone));

      const after = await counts(gone);
      expect(Object.entries(after).filter(([, count]) => count !== 0)).toEqual([]);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      expect(await counts(kept)).toEqual(keptBefore);
    },
    30_000,
  );
});

describe("the append-only tables stay append-only outside it (Done when 2)", () => {
  it.each(APPEND_ONLY)(
    "refuses the owner's delete from %s, with the Team being deleted named as delete_team names it, and keeps the row",
    async (table) => {
      const team = await newTeam(withTeamAs.warden_app);
      await fillTeam(team);
      const before = await counts(team);

      await expect(
        withTeamAs.warden_migrate(team, async (tx) => {
          await sql`select set_config('warden.deleting_team', ${team}, true)`.execute(tx);
          await sql`delete from ${sql.table(table)}`.execute(tx);
        }),
      ).rejects.toThrow(
        table === "proposals" ? /proposals keeps every Proposal/ : new RegExp(`${table} is append-only`),
      );

      expect(await counts(team)).toEqual(before);
    },
    30_000,
  );

  it("refuses warden_app's own delete from an append-only table, which it has no grant for", async () => {
    const team = await newTeam(withTeamAs.warden_app);

    await expect(
      withTeamAs.warden_app(team, (tx) => sql`delete from role_history`.execute(tx)),
    ).rejects.toThrow(/permission denied for table role_history/);
  });
});

describe("it deletes only the Team withTeam set (Done when 2)", () => {
  it(
    "refuses another Team's id, and that Team's rows and the caller's stay",
    async () => {
      const caller = await newTeam(withTeamAs.warden_app);
      const other = await newTeam(withTeamAs.warden_app);
      await fillTeam(caller);
      await fillTeam(other);
      const callerBefore = await counts(caller);
      const otherBefore = await counts(other);

      await expect(
        withTeamAs.warden_app(caller, (tx) => deleteTeam(tx, other)),
      ).rejects.toThrow(/delete_team deletes only the Team withTeam set/);

      expect(await counts(other)).toEqual(otherBefore);
      expect(await counts(caller)).toEqual(callerBefore);
    },
    30_000,
  );

  it("refuses a call outside withTeam, with no Team set", async () => {
    const team = await newTeam(withTeamAs.warden_app);

    await expect(pools.warden_app.query("select delete_team($1)", [team])).rejects.toThrow(
      /delete_team deletes only the Team withTeam set/,
    );
    expect((await counts(team)).teams).toBe(1);
  });
});

describe("a Team table it doesn't cover (Done when 3)", () => {
  it(
    "makes the delete fail on the Team row's foreign key, and rolls everything it did back",
    async () => {
      const team = await newTeam(withTeamAs.warden_app);
      await fillTeam(team);
      await withTeamAs.warden_migrate(team, async (tx) => {
        await sql`
          create table test_uncovered (
            team_id text not null references teams (id),
            note text not null
          )`.execute(tx);
        await sql`alter table test_uncovered enable row level security`.execute(tx);
        await sql`alter table test_uncovered force row level security`.execute(tx);
        await sql`
          create policy test_uncovered_team on test_uncovered for all
            using (team_id = current_setting('warden.team_id', true))
            with check (team_id = current_setting('warden.team_id', true))`.execute(tx);
        await sql`insert into test_uncovered (team_id, note) values (${team}, 'kept')`.execute(tx);
      });
      try {
        const before = await counts(team);

        await expect(
          withTeamAs.warden_app(team, (tx) => deleteTeam(tx, team)),
        ).rejects.toThrow(/test_uncovered/);

        expect(await counts(team)).toEqual(before);
      } finally {
        await withTeamAs.warden_migrate(team, (tx) =>
          sql`drop table test_uncovered`.execute(tx),
        );
      }
    },
    30_000,
  );
});
