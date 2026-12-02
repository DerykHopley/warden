// Story 1 at the API: opening Warden is what creates a Team (for its Clerk org:admin) or joins it (as a Member), and
// GET /api/me answers the person's Team and Role from Warden's own table (ADR 0008). Each case uses Teams of its own
// in the suite's shared database, read back through withTeam.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import type { Hono } from "hono";
import type { Role } from "@warden/contracts";
import type { AppEnv } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import {
  createMembers,
  type ClerkAnswer,
  type ClerkOrganizations,
  linkVerified,
  type MembershipRoleChange,
} from "../src/members.ts";
import type { LaptopProfileTables } from "../src/modules/guard/laptop-profiles.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { ownDatabase, poolAs } from "./databases.ts";
import {
  activeOrganization,
  makeLaptopProfile,
  leftRow,
  logEntries,
  minimalEnv,
  noClerk,
  seedTeam,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let app: Hono<AppEnv>;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  ({ app } = testApp({ publicPem, withTeam }));
});

afterAll(async () => {
  await pool.end();
});

const newTeam = () => `org_${randomUUID()}`;

async function me(userId: string, team?: string, clerkRole: "admin" | "member" = "member") {
  const claims = team === undefined ? {} : activeOrganization(team, clerkRole);
  const token = await sessionToken(key, userId, 60, claims);
  const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

/** Everything stored for `team`, read as that Team. */
function stored(team: string) {
  return withTeam(team, async (tx) => ({
    teams: await tx.selectFrom("teams").select("id").execute(),
    members: await tx
      .selectFrom("team_members")
      .select(["user_id", "role"])
      .orderBy("user_id")
      .execute(),
    history: await tx
      .selectFrom("role_history")
      .select(["user_id", "role_before", "role_after", "change", "actor_id"])
      .orderBy("id")
      .execute(),
  }));
}

describe("a Team's first visit", () => {
  it("by its Clerk org:admin creates the Team, with them as its Admin and one created_team row", async () => {
    const team = newTeam();

    expect(await me("user_founder", team, "admin")).toEqual({
      status: 200,
      body: { userId: "user_founder", team, role: "admin", level: "quick", firstVisit: true },
    });

    expect(await stored(team)).toEqual({
      teams: [{ id: team }],
      members: [{ user_id: "user_founder", role: "admin" }],
      history: [
        {
          user_id: "user_founder",
          role_before: null,
          role_after: "admin",
          change: "created_team",
          actor_id: "user_founder",
        },
      ],
    });
  });

  it("by someone Clerk doesn't call org:admin answers 409 and writes nothing", async () => {
    const team = newTeam();

    expect(await me("user_early", team, "member")).toEqual({
      status: 409,
      body: { error: "Your Team's Admin must open Warden first", code: "team_not_opened" },
    });

    expect(await stored(team)).toEqual({ teams: [], members: [], history: [] });
  });

  it("twice at once leaves one Team and one created_team row", async () => {
    const team = newTeam();

    const answers = await Promise.all([
      me("user_founder", team, "admin"),
      me("user_founder", team, "admin"),
    ]);

    for (const answer of answers) {
      expect(answer).toEqual({
        status: 200,
        body: { userId: "user_founder", team, role: "admin", level: "quick", firstVisit: true },
      });
    }
    const { teams, members, history } = await stored(team);
    expect(teams).toHaveLength(1);
    expect(members).toEqual([{ user_id: "user_founder", role: "admin" }]);
    expect(history.map((row) => row.change)).toEqual(["created_team"]);
  });
});

describe("a Team's first visit, with the Team creators list (#723)", () => {
  /** Opening Warden on an app whose Team creators are `teamCreators`, as config reads them. */
  function withCreators(teamCreators: string[]) {
    const { app: listing, lines } = testApp({ publicPem, withTeam, teamCreators });
    const open = async (userId: string, team: string, clerkRole: "admin" | "member") => {
      const token = await sessionToken(key, userId, 60, activeOrganization(team, clerkRole));
      const res = await listing.request("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: res.status, body: await res.json() };
    };
    return { open, lines };
  }

  const refused = {
    status: 409,
    body: {
      error: "Warden is invite-only: ask your Admin for an invitation",
      code: "not_a_team_creator",
    },
  };

  it("refuses a Clerk org:admin not on the list with its own code, creates no Team, and logs who asked", async () => {
    const team = newTeam();
    const { open, lines } = withCreators(["user_listed"]);

    expect(await open("user_stranger", team, "admin")).toEqual(refused);

    expect(await stored(team)).toEqual({ teams: [], members: [], history: [] });
    expect(logEntries(lines.join("\n"))).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        message: "refused to create a Team for someone not on the Team creators list",
        team,
        userId: "user_stranger",
      }),
    );
  });

  it("creates the Team for a Clerk org:admin on the list, as before", async () => {
    const team = newTeam();
    const { open } = withCreators(["user_other", "user_listed"]);

    expect(await open("user_listed", team, "admin")).toEqual({
      status: 200,
      body: { userId: "user_listed", team, role: "admin", level: "quick", firstVisit: true },
    });
    expect(await stored(team)).toMatchObject({
      teams: [{ id: team }],
      members: [{ user_id: "user_listed", role: "admin" }],
    });
  });

  it.each([
    ["unset", minimalEnv],
    ["empty", { ...minimalEnv, WARDEN_TEAM_CREATORS: "" }],
  ])("creates no Team for anyone with WARDEN_TEAM_CREATORS %s", async (_name, env) => {
    const team = newTeam();
    const { open } = withCreators(loadConfig(env).teamCreators);

    expect(await open("user_founder", team, "admin")).toEqual(refused);
    expect(await stored(team)).toEqual({ teams: [], members: [], history: [] });
  });

  // The suite's other first visits run with anyone on the list, which hides the order of the two checks: this pins
  // that someone Clerk doesn't call org:admin is told to wait for their Admin, not that Warden is invite-only.
  it("still answers someone Clerk doesn't call org:admin that the Team's Admin must open Warden first", async () => {
    const team = newTeam();
    const { open } = withCreators([]);

    expect(await open("user_early", team, "member")).toEqual({
      status: 409,
      body: { error: "Your Team's Admin must open Warden first", code: "team_not_opened" },
    });
  });
});

describe("an invited person's first visit", () => {
  it("joins them as a Member with one joined row, even when Clerk calls them org:admin; a second adds nothing", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");

    // Still a first visit the second time: it lasts until the Me page reads the first day.
    const body = { userId: "user_invited", team, role: "member", level: "quick", firstVisit: true };
    expect(await me("user_invited", team, "admin")).toEqual({ status: 200, body });
    expect(await me("user_invited", team, "admin")).toEqual({ status: 200, body });

    const { members, history } = await stored(team);
    expect(members).toEqual([
      { user_id: "user_founder", role: "admin" },
      { user_id: "user_invited", role: "member" },
    ]);
    expect(history.filter((row) => row.user_id === "user_invited")).toEqual([
      {
        user_id: "user_invited",
        role_before: null,
        role_after: "member",
        change: "joined",
        actor_id: "user_invited",
      },
    ]);
  });

  it.each([
    ["sets their Clerk role to org:member", async (): Promise<ClerkAnswer> => "set", false],
    [
      "still lets them in when Clerk refuses, and logs it",
      async (): Promise<ClerkAnswer> => {
        throw new Error("Clerk is down");
      },
      true,
    ],
  ] as const)(
    "of someone Clerk calls org:admin %s, as a Warden Member isn't Clerk's org:admin",
    async (_name, then, logged) => {
      const team = newTeam();
      await me("user_founder", team, "admin");
      const calls: MembershipRoleChange[] = [];
      const { app: syncing, lines } = testApp({
        publicPem,
        withTeam,
        clerkOrganizations: {
          ...noClerk,
          setMembershipRole: async (change) => {
            calls.push(change);
            return then();
          },
        },
      });
      const token = await sessionToken(
        key,
        "user_clerk_admin",
        60,
        activeOrganization(team, "admin"),
      );
      const open = () =>
        syncing.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });

      const res = await open();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        userId: "user_clerk_admin",
        team,
        role: "member",
        level: "quick",
        firstVisit: true,
      });
      expect(calls).toEqual([
        { organizationId: team, userId: "user_clerk_admin", role: "org:member" },
      ]);
      expect(lines.some((line) => line.includes("Clerk is down"))).toBe(logged);
      // Only on joining: a second visit doesn't call Clerk.
      expect((await open()).status).toBe(200);
      expect(calls).toHaveLength(1);
    },
  );

  it("of someone Clerk calls org:member doesn't call Clerk", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const calls: MembershipRoleChange[] = [];
    const { app: syncing } = testApp({
      publicPem,
      withTeam,
      clerkOrganizations: {
        ...noClerk,
        setMembershipRole: async (change) => {
          calls.push(change);
          return "set";
        },
      },
    });
    const token = await sessionToken(key, "user_plain", 60, activeOrganization(team, "member"));

    expect(
      (await syncing.request("/api/me", { headers: { Authorization: `Bearer ${token}` } })).status,
    ).toBe(200);
    expect(calls).toEqual([]);
  });

  it("answers the Role Warden stored, not the token's", async () => {
    const team = newTeam();
    await seedTeam(withTeam, team, [["user_lead", "lead"]]);

    expect((await me("user_lead", team, "member")).body).toEqual({
      userId: "user_lead",
      team,
      role: "lead",
      level: "quick",
      // Seeded straight into team_members, as someone in the Team before first days were kept.
      firstVisit: false,
    });
  });
});

/**
 * A Clerk seam holding each membership's publicMetadata (`metadata`, keyed `<organization>/<user>`), as Clerk moves an
 * accepted invitation's there. It records each `invitedRole` and `setMembershipRole` call, throws on `invitedRole`
 * while `down.now` is true, and on `setMembershipRole` while `down.setRole` is. Every Organization's membership list
 * holds `inClerk`, or by default everyone `metadata` names, as a member or as an inviter.
 */
function invitingClerk(metadata: Record<string, Record<string, unknown>>, inClerk?: string[]) {
  const asked: [organizationId: string, userId: string][] = [];
  const roleChanges: MembershipRoleChange[] = [];
  const down = { now: false, setRole: false };
  const named = () =>
    Object.entries(metadata).flatMap(([key, { invitedBy }]) => [
      key.split("/")[1]!,
      ...(typeof invitedBy === "string" ? [invitedBy] : []),
    ]);
  const clerk: ClerkOrganizations = {
    ...noClerk,
    invitedRole: async (organizationId, userId) => {
      asked.push([organizationId, userId]);
      if (down.now) throw new Error("Clerk is down");
      return metadata[`${organizationId}/${userId}`] ?? null;
    },
    memberIds: async () => inClerk ?? named(),
    setMembershipRole: async (change) => {
      roleChanges.push(change);
      if (down.setRole) throw new Error("Clerk won't set the role");
      return "set";
    },
  };
  const { app: invitingApp, lines } = testApp({ publicPem, withTeam, clerkOrganizations: clerk });
  const open = async (userId: string, team: string, clerkRole: "admin" | "member" = "member") => {
    const token = await sessionToken(key, userId, 60, activeOrganization(team, clerkRole));
    const res = await invitingApp.request("/api/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: await res.json() };
  };
  return { open, asked, roleChanges, down, lines };
}

const joined = (user_id: string, role_after: string, actor_id: string) => ({
  user_id,
  role_before: null,
  role_after,
  change: "joined",
  actor_id,
});

describe("an invited person's first visit, with the Role their invitation carries (story 3)", () => {
  it("joins someone invited as a Lead as a Lead, with a joined row by the inviter", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "lead", invitedBy: "user_founder" },
    });

    expect(await open("user_new", team)).toEqual({
      status: 200,
      body: { userId: "user_new", team, role: "lead", level: "quick", firstVisit: true },
    });
    expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
      joined("user_new", "lead", "user_founder"),
    ]);
  });

  it("joins someone invited to Team A as a Lead who opens Team B as a Member, asking Clerk only about Team B", async () => {
    const a = newTeam();
    const b = newTeam();
    await seedTeam(withTeam, a, [["user_a_admin", "admin"]]);
    await seedTeam(withTeam, b, [["user_b_admin", "admin"]]);
    const { open, asked } = invitingClerk({
      [`${a}/user_new`]: { wardenRole: "lead", invitedBy: "user_a_admin" },
      [`${b}/user_new`]: {},
    });

    expect((await open("user_new", b)).body).toMatchObject({ team: b, role: "member" });
    expect(asked).toEqual([[b, "user_new"]]);
  });

  it("joins an invited Admin as an Admin, and leaves their Clerk org:admin alone", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, roleChanges } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "admin", invitedBy: "user_founder" },
    });

    expect((await open("user_new", team, "admin")).body).toMatchObject({ role: "admin" });
    expect(roleChanges).toEqual([]);
    expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
      joined("user_new", "admin", "user_founder"),
    ]);
  });

  it("joins an invited Admin whom Clerk calls org:member as an Admin, and makes them org:admin", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, roleChanges } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "admin", invitedBy: "user_founder" },
    });

    expect((await open("user_new", team, "member")).body).toMatchObject({ role: "admin" });
    expect(roleChanges).toEqual([{ organizationId: team, userId: "user_new", role: "org:admin" }]);
  });

  it("answers 503 and writes nothing when Clerk won't make an invited Admin org:admin", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, down } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "admin", invitedBy: "user_founder" },
    });
    down.setRole = true;

    expect(await open("user_new", team, "member")).toEqual({
      status: 503,
      body: { error: "Clerk couldn't be reached; try again" },
    });
    const { members, history } = await stored(team);
    expect(members.map((row) => row.user_id)).toEqual(["user_founder"]);
    expect(history.map((row) => row.user_id)).toEqual(["user_founder"]);
  });

  it.each([
    ["admin", "an inviter since made a Lead", { invitedBy: "user_inviter" }],
    ["lead", "an inviter no longer in the Team", { invitedBy: "user_gone" }],
    ["lead", "no inviter", {}],
  ])(
    "joins someone invited as a %s by %s as a Member by their own hand, and logs a warning",
    async (wardenRole, _inviter, by) => {
      const team = newTeam();
      await me("user_founder", team, "admin");
      // The inviter was an Admin when they invited, and was demoted before the invitation was accepted.
      await withTeam(team, (tx) =>
        tx
          .insertInto("team_members")
          .values({ team_id: team, user_id: "user_inviter", role: "lead" })
          .execute(),
      );
      const { open, lines } = invitingClerk({ [`${team}/user_new`]: { wardenRole, ...by } });

      expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
      expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
        joined("user_new", "member", "user_new"),
      ]);
      const warnings = logEntries(lines.join("\n")).filter((entry) => entry.severity === "WARNING");
      expect(warnings).toMatchObject([{ wardenRole, userId: "user_new", team }]);
    },
  );

  it("joins someone invited as a Lead by an Admin who has since left the Clerk Organization as a Member by their own hand, and logs a warning (A10)", async () => {
    // The kept last Admin (threat A8) is still an Admin in Warden, but not in the Organization.
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, lines } = invitingClerk(
      { [`${team}/user_new`]: { wardenRole: "lead", invitedBy: "user_founder" } },
      ["user_new"],
    );

    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
      joined("user_new", "member", "user_new"),
    ]);
    const warnings = logEntries(lines.join("\n")).filter((entry) => entry.severity === "WARNING");
    expect(warnings).toMatchObject([{ wardenRole: "lead", invitedBy: "user_founder", team }]);
  });

  it("answers someone whose latest row is left, and whom Clerk has no membership for, as someone with no Team, writing nothing; once Clerk has them again, they join as a Member", async () => {
    // Dropped from People, with a sign-in token for the Organization that's still good.
    const team = newTeam();
    await me("user_founder", team, "admin");
    await withTeam(team, (tx) =>
      tx
        .insertInto("role_history")
        .values({ team_id: team, ...leftRow("user_gone", "lead") })
        .execute(),
    );
    const metadata: Record<string, Record<string, unknown>> = {};
    const { open } = invitingClerk(metadata);
    const before = await stored(team);

    expect(await open("user_gone", team)).toEqual({
      status: 200,
      body: { userId: "user_gone", team: null, role: null, level: null, firstVisit: false },
    });
    expect(await stored(team)).toEqual(before);

    // The Organization's admin adds them back, with no invitation.
    metadata[`${team}/user_gone`] = {};
    expect((await open("user_gone", team)).body).toMatchObject({ team, role: "member" });
  });

  it("answers someone with no Role history, whom Clerk has no membership for, as someone with no Team, writing nothing (#612)", async () => {
    // Removed from the Organization in Clerk before their first visit, with a sign-in token that's still good.
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open } = invitingClerk({});
    const before = await stored(team);

    expect(await open("user_removed", team)).toEqual({
      status: 200,
      body: { userId: "user_removed", team: null, role: null, level: null, firstVisit: false },
    });
    expect(await stored(team)).toEqual(before);
  });

  it("joins someone whose row was removed some other way (history, but no left row) as a Member, though their invitation's Role is still on the membership (A10)", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, asked } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "admin", invitedBy: "user_founder" },
    });
    expect((await open("user_new", team, "admin")).body).toMatchObject({ role: "admin" });
    await withTeam(team, (tx) =>
      tx.deleteFrom("team_members").where("user_id", "=", "user_new").execute(),
    );

    expect((await open("user_new", team, "admin")).body).toMatchObject({ role: "member" });
    // Clerk is asked again only whether they're still in the Organization (#612); their old invitation gives nothing.
    expect(asked).toEqual([
      [team, "user_new"],
      [team, "user_new"],
    ]);
    expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
      joined("user_new", "admin", "user_founder"),
      joined("user_new", "member", "user_new"),
    ]);
  });

  it("answers someone whose row was removed some other way, whom Clerk has no membership for, as someone with no Team, writing nothing (#612)", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const metadata: Record<string, Record<string, unknown>> = { [`${team}/user_new`]: {} };
    const { open } = invitingClerk(metadata);
    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    await withTeam(team, (tx) =>
      tx.deleteFrom("team_members").where("user_id", "=", "user_new").execute(),
    );
    delete metadata[`${team}/user_new`];
    const before = await stored(team);

    expect(await open("user_new", team)).toEqual({
      status: 200,
      body: { userId: "user_new", team: null, role: null, level: null, firstVisit: false },
    });
    expect(await stored(team)).toEqual(before);
  });

  it("joins someone Clerk calls org:admin, invited as a Lead, as a Lead, and sets them to org:member", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, roleChanges } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "lead", invitedBy: "user_founder" },
    });

    expect((await open("user_new", team, "admin")).body).toMatchObject({ role: "lead" });
    expect(roleChanges).toEqual([{ organizationId: team, userId: "user_new", role: "org:member" }]);
  });

  it("joins someone with no invitation metadata as a Member, as today", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, lines } = invitingClerk({ [`${team}/user_new`]: { department: "sales" } });

    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    expect((await stored(team)).history.filter((row) => row.user_id === "user_new")).toEqual([
      joined("user_new", "member", "user_new"),
    ]);
    expect(logEntries(lines.join("\n")).filter((entry) => entry.severity === "WARNING")).toEqual(
      [],
    );
  });

  it("joins someone whose wardenRole isn't a Role as a Member, and logs a warning", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, lines } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "owner", invitedBy: "user_founder" },
    });

    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    const warnings = logEntries(lines.join("\n")).filter((entry) => entry.severity === "WARNING");
    expect(warnings).toMatchObject([{ wardenRole: "owner", userId: "user_new", team }]);
  });

  it("answers 503 and writes nothing while Clerk can't be read, and joins with the invited Role once it can", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, down } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "lead", invitedBy: "user_founder" },
    });
    down.now = true;

    expect(await open("user_new", team)).toEqual({
      status: 503,
      body: { error: "Clerk couldn't be reached; try again" },
    });
    const { members, history } = await stored(team);
    expect(members.map((row) => row.user_id)).toEqual(["user_founder"]);
    expect(history.map((row) => row.user_id)).toEqual(["user_founder"]);

    down.now = false;
    expect((await open("user_new", team)).body).toMatchObject({ role: "lead" });
  });

  it("never asks Clerk about a returning person", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const { open, asked } = invitingClerk({ [`${team}/user_new`]: {} });

    await open("user_new", team);
    await open("user_new", team);
    await open("user_founder", team, "admin");

    expect(asked).toEqual([[team, "user_new"]]);
  });
});

/** The Team's Laptop profile assignments, read as that Team, by person. */
const assignments = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .$extendTables<LaptopProfileTables>()
      .selectFrom("laptop_profile_assignments")
      .select(["user_id", "laptop_profile_id", "given_by"])
      .orderBy("user_id")
      .execute(),
  );

const warnings = (lines: string[]) =>
  logEntries(lines.join("\n")).filter((entry) => entry.severity === "WARNING");

describe("an invited person's first visit, with the Laptop profile their invitation carries (#809, story 2)", () => {
  it("gives them the profile by the inviter's hand, with the invited Role, and nothing more at a second visit", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const profile = await makeLaptopProfile(withTeam, team);
    const { open, lines } = invitingClerk({
      [`${team}/user_new`]: {
        wardenRole: "lead",
        invitedBy: "user_founder",
        laptopProfileId: profile,
      },
    });

    expect((await open("user_new", team)).body).toMatchObject({ role: "lead" });
    expect(await assignments(team)).toEqual([
      { user_id: "user_new", laptop_profile_id: profile, given_by: "user_founder" },
    ]);
    expect((await open("user_new", team)).status).toBe(200);
    expect(await assignments(team)).toHaveLength(1);
    expect(warnings(lines)).toEqual([]);
  });

  it("gives it in the join's transaction: when the join is rolled back, so is the profile", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const profile = await makeLaptopProfile(withTeam, team);
    const { open, down } = invitingClerk({
      [`${team}/user_new`]: {
        wardenRole: "admin",
        invitedBy: "user_founder",
        laptopProfileId: profile,
      },
    });
    down.setRole = true;

    expect((await open("user_new", team)).status).toBe(503);
    expect(await assignments(team)).toEqual([]);

    down.setRole = false;
    expect((await open("user_new", team)).body).toMatchObject({ role: "admin" });
    expect(await assignments(team)).toMatchObject([
      { user_id: "user_new", laptop_profile_id: profile },
    ]);
  });

  it("gives it whatever has become of the inviter: one no longer an Admin still gives it, joining them as a Member", async () => {
    const team = newTeam();
    await seedTeam(withTeam, team, [
      ["user_founder", "admin"],
      ["user_once_admin", "member"],
    ]);
    const profile = await makeLaptopProfile(withTeam, team);
    const { open } = invitingClerk({
      [`${team}/user_new`]: {
        wardenRole: "lead",
        invitedBy: "user_once_admin",
        laptopProfileId: profile,
      },
    });

    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    expect(await assignments(team)).toEqual([
      { user_id: "user_new", laptop_profile_id: profile, given_by: "user_once_admin" },
    ]);
  });

  it("joins them with no profile, and logs a warning, when the invited profile has been deleted since", async () => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const profile = await makeLaptopProfile(withTeam, team);
    await withTeam(team, (tx) =>
      tx
        .$extendTables<LaptopProfileTables>()
        .deleteFrom("laptop_profiles")
        .where("id", "=", profile)
        .execute(),
    );
    const { open, lines } = invitingClerk({
      [`${team}/user_new`]: {
        wardenRole: "lead",
        invitedBy: "user_founder",
        laptopProfileId: profile,
      },
    });

    expect((await open("user_new", team)).body).toMatchObject({ role: "lead" });
    expect((await stored(team)).members.map((row) => row.user_id)).toContain("user_new");
    expect(await assignments(team)).toEqual([]);
    expect(warnings(lines)).toMatchObject([{ team, userId: "user_new", laptopProfileId: profile }]);
  });

  it.each([
    ["another Team's profile", "other"],
    ["a value that isn't a profile id", "not-a-uuid"],
    ["a number", 7],
  ])("joins them with no profile, and logs a warning, for %s", async (_name, named) => {
    const team = newTeam();
    await me("user_founder", team, "admin");
    const other = newTeam();
    await seedTeam(withTeam, other, [["user_other_admin", "admin"]]);
    const laptopProfileId = named === "other" ? await makeLaptopProfile(withTeam, other) : named;
    const { open, lines } = invitingClerk({
      [`${team}/user_new`]: { wardenRole: "member", invitedBy: "user_founder", laptopProfileId },
    });

    expect((await open("user_new", team)).body).toMatchObject({ role: "member" });
    expect(await assignments(team)).toEqual([]);
    expect(warnings(lines)).toHaveLength(1);
  });
});

/**
 * The members module itself on the suite's database, with a Clerk seam whose membership list holds `inClerk` (edited
 * as a case goes), or answers what `memberIds` answers in its place. The log's entries are kept.
 */
function leaveCheck(
  inClerk: Set<string>,
  memberIds?: ClerkOrganizations["memberIds"],
  clerkTimeoutMs?: number,
) {
  const lines: string[] = [];
  const members = createMembers({
    withTeam,
    clerkOrganizations: { ...noClerk, memberIds: memberIds ?? (async () => [...inClerk]) },
    logger: createLogger((line) => lines.push(line)),
    clerkTimeoutMs,
  });
  const errors = () => logEntries(lines.join("\n")).filter((entry) => entry.severity === "ERROR");
  /** `askedBy`'s read of the Team's people; a read that doesn't list them fails the test. */
  const list = async (team: string, askedBy: string) => {
    const listed = await members.list(team, askedBy);
    if (listed.kind !== "listed") throw new Error(`${askedBy}'s read answered ${listed.kind}`);
    return listed.members;
  };
  return { members, list, errors };
}

/** A new Team with these people, each joined at the minute given, so who joined first is plain. */
async function teamJoinedAt(people: [userId: string, role: Role, minute: number][]) {
  const team = newTeam();
  await withTeam(team, async (tx) => {
    await tx.insertInto("teams").values({ id: team }).execute();
    for (const [user_id, role, minute] of people) {
      await tx
        .insertInto("team_members")
        .values({
          team_id: team,
          user_id,
          role,
          joined_at: new Date(Date.UTC(2026, 10, 1, 9, minute)),
        })
        .execute();
    }
  });
  return team;
}

const ids = (rows: { userId: string }[]) => rows.map((row) => row.userId);

/** The Team's pseudonym links, read as that Team, by person. */
const links = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("pseudonym_links")
      .select(["user_id", "pseudonym", "linked_by"])
      .orderBy("user_id")
      .execute(),
  );

/** The Team's pending claims, read as that Team, by person. */
const claims = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("pseudonym_link_claims")
      .select(["user_id", "pseudonym"])
      .orderBy("user_id")
      .execute(),
  );

/** The Team's link log, read as that Team, in the order written. */
const linkLog = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("pseudonym_link_log")
      .select(["user_id", "kind", "held_by"])
      .orderBy("id")
      .execute(),
  );

describe("pseudonym links stored before 0032_verified_links (#804)", () => {
  const upgraded = `org_upgrade_${randomUUID()}`;
  let made: Awaited<ReturnType<typeof ownDatabase<"warden_app">>> | undefined;

  beforeAll(async () => {
    made = await ownDatabase(["warden_app"], {
      upTo: "0031_standing_acceptances",
      before: async ({ warden_app }) => {
        await seedTeam(warden_app, upgraded, [
          ["user_a", "admin"],
          ["user_b", "member"],
        ]);
        await warden_app(upgraded, (tx) =>
          tx
            .insertInto("pseudonym_links")
            .values([
              {
                team_id: upgraded,
                user_id: "user_a",
                pseudonym: "a".repeat(64),
                linked_by: "user_a",
              },
              {
                team_id: upgraded,
                user_id: "user_b",
                pseudonym: "b".repeat(64),
                linked_by: "user_b",
              },
            ])
            .execute(),
        );
      },
    });
  });

  afterAll(async () => {
    await made?.end();
  });

  it("read as typed links: verified is false", async () => {
    const rows = await made!.withTeamAs.warden_app(upgraded, (tx) =>
      tx.selectFrom("pseudonym_links").select(["user_id", "verified"]).orderBy("user_id").execute(),
    );
    expect(rows).toEqual([
      { user_id: "user_a", verified: false },
      { user_id: "user_b", verified: false },
    ]);
  });
});

describe("Members.claimPseudonym for someone with no team_members row (#610)", () => {
  it("answers not_in_team and stores nothing: the leave step dropped them before the insert", async () => {
    const team = await teamJoinedAt([["user_admin", "admin", 0]]);
    const { members } = leaveCheck(new Set(["user_admin"]));

    expect(
      await members.claimPseudonym({ team, userId: "user_dropped", pseudonym: "c".repeat(64) }),
    ).toEqual({ kind: "not_in_team" });
    expect(await links(team)).toEqual([]);
  });
});

/** The Team's first-day rows, read as that Team, by person. */
const firstDays = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("first_days")
      .select(["user_id", "lands_on_me", "dismissed_at"])
      .orderBy("user_id")
      .execute(),
  );

describe("Members.setFirstDayDismissed for someone with no team_members row (#615)", () => {
  it("answers not_in_team and stores nothing: the leave step dropped them before the write", async () => {
    const team = await teamJoinedAt([["user_admin", "admin", 0]]);
    const { members } = leaveCheck(new Set(["user_admin"]));

    expect(
      await members.setFirstDayDismissed({ team, userId: "user_dropped", dismissed: true }),
    ).toEqual({ kind: "not_in_team" });
    expect(await firstDays(team)).toEqual([]);
  });
});

describe("Members.firstDay for someone with no team_members row (#615)", () => {
  it("answers not_in_team and stores nothing: the leave step dropped them before the read", async () => {
    const team = await teamJoinedAt([["user_admin", "admin", 0]]);
    const { members } = leaveCheck(new Set(["user_admin"]));

    expect(await members.firstDay(team, "user_dropped")).toEqual({ kind: "not_in_team" });
    expect(await firstDays(team)).toEqual([]);
  });
});

describe("Members.setFirstDayDismissed: when the section was hidden (#615)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the first hiding's time when it's hidden again, and clears it when it's brought back", async () => {
    const team = await teamJoinedAt([["user_admin", "admin", 0]]);
    const { members } = leaveCheck(new Set(["user_admin"]));
    await members.setFirstDayDismissed({ team, userId: "user_admin", dismissed: true });
    const firstHidden = new Date(Date.UTC(2026, 10, 2, 9, 0));
    await withTeam(team, (tx) =>
      tx.updateTable("first_days").set({ dismissed_at: firstHidden }).execute(),
    );

    await members.setFirstDayDismissed({ team, userId: "user_admin", dismissed: true });
    expect((await firstDays(team))[0]!.dismissed_at).toEqual(firstHidden);

    await members.setFirstDayDismissed({ team, userId: "user_admin", dismissed: false });
    expect((await firstDays(team))[0]!.dismissed_at).toBeNull();
  });

  it("takes the time from the database's clock, not the app's", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_ada", "member", 1],
    ]);
    const { members } = leaveCheck(new Set(["user_admin", "user_ada"]));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(2001, 0, 1)));

    // One with a first-day row already (the update), one without (the insert).
    await members.setFirstDayDismissed({ team, userId: "user_admin", dismissed: false });
    await members.setFirstDayDismissed({ team, userId: "user_admin", dismissed: true });
    await members.setFirstDayDismissed({ team, userId: "user_ada", dismissed: true });

    vi.useRealTimers();
    for (const row of await firstDays(team)) {
      expect(row.dismissed_at!.getTime()).toBeGreaterThan(Date.UTC(2026, 0, 1));
    }
  });
});

describe("Members.list checks the Team's people against Clerk (story 4)", () => {
  it("deletes a dropped person's first day in the same step, so opening the Team again starts a new one (#615)", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_gone", "member", 1],
    ]);
    const inClerk = new Set(["user_admin", "user_gone"]);
    const { members, list } = leaveCheck(inClerk);
    expect(
      await members.setFirstDayDismissed({ team, userId: "user_gone", dismissed: true }),
    ).toEqual({ kind: "set", dismissed: true });

    inClerk.delete("user_gone");
    expect(ids(await list(team, "user_admin"))).toEqual(["user_admin"]);
    expect(await firstDays(team)).toEqual([]);

    // Back in the Organization, with no invitation: they join as a Member, on a first visit again.
    inClerk.add("user_gone");
    const visitor = { team, userId: "user_gone", clerkRole: "org:member", teamCreator: false };
    expect(await members.open(visitor)).toEqual({
      kind: "in_team",
      role: "member",
      firstVisit: true,
    });
    expect(await members.firstDay(team, "user_gone")).toEqual({
      kind: "in_team",
      dismissed: false,
    });
    expect(await firstDays(team)).toEqual([
      { user_id: "user_gone", lands_on_me: false, dismissed_at: null },
    ]);
  });

  it("drops a person who left the Clerk Organization, with one left row by their own hand; a second read adds nothing", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_gone", "lead", 1],
      ["user_stays", "member", 2],
    ]);
    const { list } = leaveCheck(new Set(["user_admin", "user_stays"]));

    const listed = await list(team, "user_stays");

    expect(ids(listed)).toEqual(["user_admin", "user_stays"]);
    expect(listed.every((row) => row.left === undefined)).toBe(true);
    expect(await stored(team)).toMatchObject({
      members: [
        { user_id: "user_admin", role: "admin" },
        { user_id: "user_stays", role: "member" },
      ],
      history: [leftRow("user_gone", "lead")],
    });

    expect(ids(await list(team, "user_stays"))).toEqual(["user_admin", "user_stays"]);
    expect((await stored(team)).history).toEqual([leftRow("user_gone", "lead")]);
  });

  it("keeps the departed Admin who joined first when every Admin has left, marked left, with no left row", async () => {
    // user_z joined first, though user_a sorts first by id.
    const team = await teamJoinedAt([
      ["user_z", "admin", 0],
      ["user_a", "admin", 1],
      ["user_lead", "lead", 2],
      ["user_member", "member", 3],
    ]);
    const { list } = leaveCheck(new Set(["user_member"]));

    const listed = await list(team, "user_member");

    expect(listed.map(({ userId, role, left }) => ({ userId, role, left }))).toEqual([
      { userId: "user_z", role: "admin", left: true },
      { userId: "user_member", role: "member", left: undefined },
    ]);
    expect(await stored(team)).toMatchObject({
      members: [
        { user_id: "user_member", role: "member" },
        { user_id: "user_z", role: "admin" },
      ],
      history: [leftRow("user_a", "admin"), leftRow("user_lead", "lead")],
    });

    // Read again: still kept, still nothing written for them.
    expect((await list(team, "user_member"))[0]).toMatchObject({ left: true });
    expect((await stored(team)).history).toHaveLength(2);
  });

  it("deletes a dropped person's pseudonym link in the same step, so it can be claimed again; the kept Admin keeps theirs (#610)", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_gone", "lead", 1],
      ["user_stays", "member", 2],
    ]);
    const inClerk = new Set(["user_gone", "user_stays"]);
    const { members, list } = leaveCheck(inClerk);
    const [adminLink, goneLink] = ["a".repeat(64), "b".repeat(64)];
    expect(
      await members.claimPseudonym({ team, userId: "user_admin", pseudonym: adminLink }),
    ).toMatchObject({ kind: "linked" });
    expect(
      await members.claimPseudonym({ team, userId: "user_gone", pseudonym: goneLink }),
    ).toMatchObject({ kind: "linked" });

    // user_admin, the only Admin, left too: kept marked left, and keeps the link.
    inClerk.delete("user_gone");
    expect(ids(await list(team, "user_stays"))).toEqual(["user_admin", "user_stays"]);

    expect(await links(team)).toEqual([
      { user_id: "user_admin", pseudonym: adminLink, linked_by: "user_admin" },
    ]);
    expect(await members.pseudonymLink(team, "user_gone")).toBeUndefined();
    expect(
      await members.claimPseudonym({ team, userId: "user_stays", pseudonym: goneLink }),
    ).toMatchObject({ kind: "linked", link: { pseudonym: goneLink } });
  });

  it("deletes a dropped person's pending claim in the same step, and the link log keeps its rows (#804)", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_gone", "lead", 1],
      ["user_stays", "member", 2],
    ]);
    const inClerk = new Set(["user_admin", "user_stays"]);
    const { members, list } = leaveCheck(inClerk);
    const held = "d".repeat(64);
    expect(
      await members.claimPseudonym({ team, userId: "user_stays", pseudonym: held }),
    ).toMatchObject({ kind: "linked" });
    expect(
      await withTeam(team, (tx) =>
        linkVerified(tx, { team, userId: "user_gone", pseudonym: held }),
      ),
    ).toBe("pending");
    const logged = [{ user_id: "user_gone", kind: "login_pending", held_by: "user_stays" }];
    expect(await linkLog(team)).toEqual(logged);

    expect(ids(await list(team, "user_admin"))).toEqual(["user_admin", "user_stays"]);

    expect(await claims(team)).toEqual([]);
    expect(await linkLog(team)).toEqual(logged);
  });

  it("deletes a dropped person's Laptop profile assignment with their Role row; the kept Admin keeps theirs (#809)", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_gone", "lead", 1],
      ["user_stays", "member", 2],
    ]);
    const inClerk = new Set(["user_gone", "user_stays"]);
    const { list } = leaveCheck(inClerk);
    const profile = await makeLaptopProfile(withTeam, team, [
      "user_admin",
      "user_gone",
      "user_stays",
    ]);

    inClerk.delete("user_gone");
    expect(ids(await list(team, "user_stays"))).toEqual(["user_admin", "user_stays"]);

    expect((await assignments(team)).map((row) => [row.user_id, row.laptop_profile_id])).toEqual([
      ["user_admin", profile],
      ["user_stays", profile],
    ]);
  });

  it("drops the kept Admin, with their left row, at the first read once someone else is Admin", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_member", "member", 1],
    ]);
    const inClerk = new Set(["user_member"]);
    const { list } = leaveCheck(inClerk);
    expect((await list(team, "user_member"))[0]).toMatchObject({
      userId: "user_admin",
      left: true,
    });

    // The README's way: the Organization's admin adds them back, they make someone Admin, and they're removed again.
    inClerk.add("user_admin");
    await withTeam(team, (tx) =>
      tx
        .updateTable("team_members")
        .set({ role: "admin" })
        .where("user_id", "=", "user_member")
        .execute(),
    );
    inClerk.delete("user_admin");

    const listed = await list(team, "user_member");

    expect(listed.map(({ userId, role, left }) => ({ userId, role, left }))).toEqual([
      { userId: "user_member", role: "admin", left: undefined },
    ]);
    expect((await stored(team)).history).toEqual([leftRow("user_admin", "admin")]);
  });

  it.each([
    [
      "Clerk refuses",
      async (): Promise<string[]> => {
        throw new Error("Clerk is down");
      },
      "Clerk is down",
    ],
    ["Clerk doesn't answer", () => new Promise<string[]>(() => {}), "didn't answer"],
  ])(
    "drops nobody when %s: the rows answer as stored, and an error is logged",
    async (_name, memberIds, logged) => {
      const team = await teamJoinedAt([
        ["user_admin", "admin", 0],
        ["user_member", "member", 1],
      ]);
      const { list, errors } = leaveCheck(new Set(), memberIds, 50);

      expect(ids(await list(team, "user_member"))).toEqual(["user_admin", "user_member"]);
      expect((await stored(team)).history).toEqual([]);
      expect(errors()).toMatchObject([{ team }]);
      expect(JSON.stringify(errors())).toContain(logged);
    },
  );

  it("answers a person missing from Clerk's list as no longer in the Team, and drops nobody", async () => {
    const team = await teamJoinedAt([
      ["user_admin", "admin", 0],
      ["user_member", "member", 1],
    ]);
    const { members, errors } = leaveCheck(new Set(["user_admin"]));

    expect(await members.list(team, "user_member")).toEqual({ kind: "not_in_team" });
    expect((await stored(team)).members).toHaveLength(2);
    expect((await stored(team)).history).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it("reads Clerk's list before taking the Team's lock: a first visit while it's read isn't held up, or dropped", async () => {
    const team = await teamJoinedAt([["user_admin", "admin", 0]]);
    let asked!: () => void;
    const clerkAsked = new Promise<void>((resolve) => (asked = resolve));
    let visited!: () => void;
    const visitDone = new Promise<void>((resolve) => (visited = resolve));
    const order: string[] = [];
    // Clerk's list, read before the newcomer's membership, is held until their visit has joined them (or a second,
    // were the read made under the Team's lock, which the visit would wait on).
    const { list, members } = leaveCheck(new Set(), async () => {
      asked();
      await Promise.race([visitDone, new Promise((resolve) => setTimeout(resolve, 1000))]);
      order.push("Clerk answered");
      return ["user_admin"];
    });

    const listing = list(team, "user_admin");
    await clerkAsked;
    const visit = members.open({
      team,
      userId: "user_new",
      clerkRole: "org:member",
      teamCreator: false,
    });
    void visit.then(
      () => {
        order.push("joined");
        visited();
      },
      () => visited(),
    );

    expect(ids(await listing)).toEqual(["user_admin", "user_new"]);
    expect(await visit).toEqual({ kind: "in_team", role: "member", firstVisit: true });
    expect(order).toEqual(["joined", "Clerk answered"]);
    expect(await stored(team)).toMatchObject({
      members: [
        { user_id: "user_admin", role: "admin" },
        { user_id: "user_new", role: "member" },
      ],
      history: [joined("user_new", "member", "user_new")],
    });
  });
});

describe("GET /api/me without an active Organization", () => {
  it("answers no Team and no Role, and never reaches the database", async () => {
    const teamsReached: string[] = [];
    const spied: WithTeam = (team, work) => {
      teamsReached.push(team);
      return withTeam(team, work);
    };
    const { app: spiedApp } = testApp({ publicPem, withTeam: spied });
    const token = await sessionToken(key, "user_solo");

    const res = await spiedApp.request("/api/me", {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "user_solo",
      team: null,
      role: null,
      level: null,
      firstVisit: false,
    });
    expect(teamsReached).toEqual([]);
  });
});

describe("Team B and Team A", () => {
  it("withTeam(B) reads none of Team A's members or Role history", async () => {
    const a = newTeam();
    const b = newTeam();
    await me("user_a", a, "admin");
    await me("user_b", b, "admin");

    const seenByB = await stored(b);

    expect(seenByB.members).toEqual([{ user_id: "user_b", role: "admin" }]);
    expect(seenByB.history.map((row) => row.user_id)).toEqual(["user_b"]);
  });

  it("a Team B person's GET /api/me never answers their Team A Role", async () => {
    const a = newTeam();
    const b = newTeam();
    await seedTeam(withTeam, a, [["user_both", "admin"]]);
    await seedTeam(withTeam, b, [["user_b_admin", "admin"]]);

    expect((await me("user_both", b, "admin")).body).toEqual({
      userId: "user_both",
      team: b,
      role: "member",
      level: "quick",
      firstVisit: true,
    });
    // Seeded into Team A before first days were kept: B's first visit isn't A's.
    expect((await me("user_both", a, "member")).body).toEqual({
      userId: "user_both",
      team: a,
      role: "admin",
      level: "quick",
      firstVisit: false,
    });
  });
});
