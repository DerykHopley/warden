// Standing acceptances (Guard Local spec #562, story 3; #837): one row each time an Admin sets one, the record of who
// accepted which Device Rule on which kind of Device. It can't be edited, by the app or by the table's owner, as
// `pseudonym_link_clears` can't (threat D6): warden_app has no update, delete or truncate grant on it, and the
// append-only trigger refuses the owner, warden_migrate. Each Team reads only its own rows. A history row names a
// Standing acceptance only as a person's change. It runs on a database of its own: the owner's truncate locks the
// table against every other file setting Standing acceptances on the shared one.
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import type { StandingAcceptanceTables } from "../src/modules/guard/standing-acceptances.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ownDatabase } from "./databases.ts";
import { ADMIN, seedFinding } from "./helpers.ts";
import { laptopProfileInput } from "./laptop-profile-fixtures.ts";

const team = `org_standing_${randomUUID()}`;
const teamB = `org_standing_b_${randomUUID()}`;
const RULE = "guard/device-login-outside-org";
let pools: Record<"warden_app" | "warden_migrate", pg.Pool>;
let withTeamAs: Record<"warden_app" | "warden_migrate", WithTeam>;
let end: (() => Promise<void>) | undefined;
let profile: string;
let acceptance: string;

const row = (fields: Record<string, unknown> = {}) => ({
  team_id: team,
  laptop_profile_id: profile,
  rule_id: RULE,
  device_kind: "company" as const,
  reason: "Contractors sign in to their own org",
  review_at: new Date("2027-03-01T09:00:00Z"),
  set_by: ADMIN,
  ...fields,
});

const insert = (as: string, values: ReturnType<typeof row>) =>
  withTeamAs.warden_app(as, (tx) =>
    tx
      .$extendTables<StandingAcceptanceTables>()
      .insertInto("standing_acceptances")
      // Cast: the refusal cases write values the table's type rules out, to see the database refuse them too.
      .values(values as never)
      .returning("id")
      .executeTakeFirstOrThrow(),
  );

beforeAll(async () => {
  ({ pools, withTeamAs, end } = await ownDatabase(["warden_app", "warden_migrate"]));
  for (const id of [team, teamB]) {
    await withTeamAs.warden_app(id, (tx) => tx.insertInto("teams").values({ id }).execute());
  }
  const created = await createLaptopProfiles({
    withTeam: withTeamAs.warden_app,
    profileSecretsKey: randomBytes(32),
  }).create(team, laptopProfileInput(), ADMIN);
  if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
  profile = created.profile.id;
  ({ id: acceptance } = await insert(team, row()));
}, 30_000);

afterAll(() => end?.(), 30_000);

const rows = (as: string = team) =>
  withTeamAs.warden_app(as, (tx) =>
    tx
      .$extendTables<StandingAcceptanceTables>()
      .selectFrom("standing_acceptances")
      .selectAll()
      .orderBy("set_at")
      .execute(),
  );

const attempts = {
  update: sql`update standing_acceptances set review_at = '2099-01-01T00:00:00Z'`,
  delete: sql`delete from standing_acceptances`,
  // With cascade, as finding_history's foreign key would refuse a plain truncate before any trigger fires.
  truncate: sql`truncate standing_acceptances cascade`,
};

describe("standing_acceptances", () => {
  it("holds the profile, the Rule, the kind, the reason, the review date, the Admin and when", async () => {
    const { rows: columns } = await pools.warden_app.query<{ column_name: string }>(`
      select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'standing_acceptances'
       order by ordinal_position
    `);
    expect(columns.map((c) => c.column_name)).toEqual([
      "team_id",
      "id",
      "laptop_profile_id",
      "rule_id",
      "device_kind",
      "reason",
      "review_at",
      "set_by",
      "set_at",
    ]);
    expect(await rows()).toMatchObject([
      { id: acceptance, laptop_profile_id: profile, rule_id: RULE, set_by: ADMIN },
    ]);
  });

  it.each([
    ["a Judge Rule", { rule_id: "guard/agent-sends-secrets" }],
    ["a kind of server", { device_kind: "server" }],
    ["a blank reason", { reason: " \n" }],
    ["a reason over 2,000 characters", { reason: "x".repeat(2001) }],
    ["a blank set_by", { set_by: " " }],
  ])("refuses a row with %s", async (_name, values) => {
    await expect(insert(team, row(values))).rejects.toThrow(/check constraint/);
  });

  it("refuses a row for a profile the Team doesn't have", async () => {
    await expect(insert(team, row({ laptop_profile_id: randomUUID() }))).rejects.toThrow(
      /foreign key/,
    );
  });
});

describe("standing_acceptances is append-only", () => {
  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses warden_app's %s, which has no grant for it, and the row is unchanged",
    async (command) => {
      const before = await rows();
      expect(before).toHaveLength(1);

      await expect(
        withTeamAs.warden_app(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/permission denied for table standing_acceptances/);

      expect(await rows()).toEqual(before);
    },
  );

  it.each(Object.keys(attempts) as (keyof typeof attempts)[])(
    "refuses the owner's (warden_migrate's) %s with an error naming it append-only, and the row is unchanged",
    async (command) => {
      const before = await rows();

      await expect(
        withTeamAs.warden_migrate(team, (tx) => attempts[command].execute(tx)),
      ).rejects.toThrow(/standing_acceptances is append-only/);

      expect(await rows()).toEqual(before);
    },
  );
});

describe("standing_acceptances is Team-owned", () => {
  it("shows Team B none of Team A's rows, and refuses a row Team B writes for Team A", async () => {
    expect(await rows(teamB)).toEqual([]);

    await expect(insert(teamB, row())).rejects.toThrow(/row-level security/);
    expect(await rows()).toHaveLength(1);
  });
});

describe("finding_history.standing_acceptance_id", () => {
  const history = async (actorKind: "person" | "scan") => {
    const finding = await seedFinding(withTeamAs.warden_app, team, {
      asset: { kind: "device", ref: randomUUID() },
      rule_id: RULE,
      location: { kind: "setting", name: "claude-code.login-org" },
      severity: "high",
      title: "An agent is signed in to an org outside the allowed orgs",
      evidence: { summary: "Signed in to another org" },
    });
    await withTeamAs.warden_app(team, (tx) =>
      tx
        .insertInto("finding_history")
        .values({
          team_id: team,
          finding_id: finding.id,
          status_before: "open",
          status_after: "accepted",
          severity_before: "high",
          severity_after: "high",
          actor_kind: actorKind,
          actor_id: actorKind === "person" ? ADMIN : "scan-1",
          reason: `Standing acceptance ${acceptance}`,
          standing_acceptance_id: acceptance,
        })
        .execute(),
    );
  };

  it("names a Standing acceptance on a person's row", async () => {
    await expect(history("person")).resolves.toBeUndefined();
  });

  it("refuses a Standing acceptance on a row whose cause isn't a person", async () => {
    await expect(history("scan")).rejects.toThrow(/finding_history_standing_acceptance_check/);
  });
});
