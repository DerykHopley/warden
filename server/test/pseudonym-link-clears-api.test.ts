// An Admin clears a person's link to their pseudonym (People spec #561, story 9; #626): `DELETE
// /api/team/members/:userId/pseudonym` deletes the link and appends one row to the clear log, and `GET
// /api/team/pseudonym-links` lists who in the Team is linked, never the pseudonym. Clerk is a fake membership list; the
// database is the suite's real one, each case with Teams of its own.
import { randomBytes, randomUUID } from "node:crypto";
import { MeSessionsBody, PseudonymLinksBody } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import { createMembers, teamLockKey, type ClerkOrganizations } from "../src/members.ts";
import {
  createAgentSessions,
  type AgentSessionTables,
} from "../src/modules/guard/agent-sessions.ts";
import { pseudonym, pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { agentSessionRoutes } from "../src/modules/guard/session-routes.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, noClerk, queuedBehindLock, testApp, testKey } from "./helpers.ts";

const PSEUDONYM_KEY = randomBytes(32);
const LEAD = "user_lead";
const MEMBER = "user_member";
const ALICE = "user_alice";
const BOB = "user_bob";
const B_ADMIN = "user_b_admin";
/** Everyone Clerk's membership list holds, in every Organization, unless a case's fake says otherwise. */
const IN_CLERK = [ADMIN, LEAD, MEMBER, ALICE, BOB, B_ADMIN];

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
/** Its own pool, for reading pg_locks while a test holds the Team's lock. */
let probe: pg.Pool;
let withTeam: WithTeam;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  probe = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
  await probe.end();
});

type App = Hono<AppEnv>;

const inClerk = (ids = IN_CLERK): ClerkOrganizations => ({
  ...noClerk,
  memberIds: async () => ids,
});

const clerkDown: ClerkOrganizations = {
  ...noClerk,
  memberIds: async () => {
    throw new Error("Clerk is down");
  },
};

/** The app with linking and Me's sessions route on one pseudonym key, as the start-up file wires them. */
function linksApp(clerk: ClerkOrganizations = inClerk()) {
  const logger = createLogger(() => {});
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    pseudonymOf: pseudonymOfUserName(PSEUDONYM_KEY),
    moduleRoutes: [
      agentSessionRoutes({
        findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
        agentSessions: createAgentSessions({ withTeam }),
        members: createMembers({ withTeam, clerkOrganizations: clerk, logger }),
      }),
    ],
  });
  return { app, lines };
}

/** A Team of one person at each Role, and Alice and Bob as Members. */
const team = () =>
  newTeam(withTeam, [
    [ADMIN, "admin"],
    [LEAD, "lead"],
    [MEMBER, "member"],
    [ALICE, "member"],
    [BOB, "member"],
  ]);

/** A laptop user name no other case uses. */
const laptop = (who: string) => `${who}-${randomUUID()}`;

/** `as` links their laptop user name in `team`, and the answer's status. */
async function claim(app: App, as: string, team: string, userName: string) {
  return (
    await call(app, key, "PUT", "/api/me/pseudonym", { as, teamId: team, body: { userName } })
  ).status;
}

const clearPath = (userId: string) => `/api/team/members/${encodeURIComponent(userId)}/pseudonym`;

const clear = (app: App, as: string, team: string, userId: string) =>
  call(app, key, "DELETE", clearPath(userId), { as, teamId: team });

const listLinks = (app: App, as: string, team: string) =>
  call(app, key, "GET", "/api/team/pseudonym-links", { as, teamId: team });

/** The Team's links, read as that Team. */
const linkRows = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("pseudonym_links")
      .select(["user_id", "pseudonym", "linked_at"])
      .orderBy("user_id")
      .execute(),
  );

/** The Team's clear log, read as that Team. */
const clearRows = (team: string) =>
  withTeam(team, (tx) =>
    tx
      .selectFrom("pseudonym_link_clears")
      .select(["user_id", "cleared_by", "cleared_at"])
      .orderBy("id")
      .execute(),
  );

/** An Agent session under `userName`'s pseudonym in `team`, written straight into the table. Answers its id. */
async function seedSession(team: string, userName: string) {
  const sessionId = `sess-${randomUUID()}`;
  await withTeam(team, (tx) =>
    tx
      .$extendTables<AgentSessionTables>()
      .insertInto("agent_sessions")
      .values({
        team_id: team,
        session_id: sessionId,
        developer: pseudonym(PSEUDONYM_KEY, team, userName),
        agent: "claude-code",
        started_at: new Date("2026-11-30T09:00:00.000Z"),
        ended_at: null,
        judged_at: null,
        outcome: null,
      })
      .execute(),
  );
  return sessionId;
}

describe("DELETE /api/team/members/:userId/pseudonym: an Admin clears a link", () => {
  it("answers 204, deletes the link, and appends one clear row naming the person, the Admin and a time", async () => {
    const { app } = linksApp();
    const id = await team();
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);
    expect(await claim(app, BOB, id, laptop("bob"))).toBe(201);
    const before = Date.now();

    const res = await clear(app, ADMIN, id, ALICE);

    expect(res).toMatchObject({ status: 204, text: "" });
    expect((await linkRows(id)).map((row) => row.user_id)).toEqual([BOB]);
    const log = await clearRows(id);
    expect(log).toEqual([{ user_id: ALICE, cleared_by: ADMIN, cleared_at: expect.any(Date) }]);
    expect(log[0]!.cleared_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("lets an Admin clear their own link", async () => {
    const { app } = linksApp();
    const id = await team();
    expect(await claim(app, ADMIN, id, laptop("admin"))).toBe(201);

    expect((await clear(app, ADMIN, id, ADMIN)).status).toBe(204);
    expect(await linkRows(id)).toEqual([]);
    expect(await clearRows(id)).toMatchObject([{ user_id: ADMIN, cleared_by: ADMIN }]);
  });

  it("leaves the person unlinked on Me: no link, and linked: false with no sessions, though their sessions are stored", async () => {
    const { app } = linksApp();
    const id = await team();
    const userName = laptop("alice");
    expect(await claim(app, ALICE, id, userName)).toBe(201);
    const sessionId = await seedSession(id, userName);
    const linked = await call(app, key, "GET", "/api/me/sessions", { as: ALICE, teamId: id });
    expect(MeSessionsBody.parse(linked.body).sessions.map((s) => s.session_id)).toEqual([
      sessionId,
    ]);

    expect((await clear(app, ADMIN, id, ALICE)).status).toBe(204);

    expect(
      await call(app, key, "GET", "/api/me/pseudonym", { as: ALICE, teamId: id }),
    ).toMatchObject({ status: 200, body: { link: null } });
    expect(
      await call(app, key, "GET", "/api/me/sessions", { as: ALICE, teamId: id }),
    ).toMatchObject({
      status: 200,
      body: { linked: false, sessions: [], more: false, findings: [] },
    });
    const stored = await withTeam(id, (tx) =>
      tx
        .$extendTables<AgentSessionTables>()
        .selectFrom("agent_sessions")
        .select("session_id")
        .execute(),
    );
    expect(stored).toEqual([{ session_id: sessionId }]);
  });

  it("frees the pseudonym: another person claims it (201), and the cleared person can claim again (201)", async () => {
    const { app } = linksApp();
    const id = await team();
    const userName = laptop("shared");
    expect(await claim(app, ALICE, id, userName)).toBe(201);
    expect(await claim(app, BOB, id, userName)).toBe(409);

    expect((await clear(app, ADMIN, id, ALICE)).status).toBe(204);
    expect(await claim(app, BOB, id, userName)).toBe(201);
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);

    const pseudonymOf = (userId: string) =>
      linkRows(id).then((rows) => rows.find((row) => row.user_id === userId)?.pseudonym);
    expect(await pseudonymOf(BOB)).toBe(pseudonym(PSEUDONYM_KEY, id, userName));
    expect(await pseudonymOf(ALICE)).not.toBe(pseudonym(PSEUDONYM_KEY, id, userName));
  });

  it.each([
    ["a person with no link", BOB],
    ["a user id not in the Team", "user_stranger"],
    ["a malformed user id", "user\0alice"],
  ])("answers 404 for %s, and appends no clear row", async (_name, userId) => {
    const { app } = linksApp();
    const id = await team();
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);
    const before = await linkRows(id);

    expect(await clear(app, ADMIN, id, userId)).toEqual(
      expect.objectContaining({ status: 404, body: { error: "No link to clear" } }),
    );
    expect(await linkRows(id)).toEqual(before);
    expect(await clearRows(id)).toEqual([]);
  });
});

describe("DELETE /api/team/members/:userId/pseudonym: who may clear", () => {
  it.each([LEAD, MEMBER])(
    "answers %s 403, and the link and the log are unchanged",
    async (actor) => {
      const { app } = linksApp();
      const id = await team();
      expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);
      const before = await linkRows(id);

      expect(await clear(app, actor, id, ALICE)).toMatchObject({
        status: 403,
        body: { error: "Your Role can't do this" },
      });
      expect(await linkRows(id)).toEqual(before);
      expect(await clearRows(id)).toEqual([]);
    },
  );

  it("answers an Admin missing from Clerk's list 403 coded no_team, and writes nothing", async () => {
    const { app: linking } = linksApp();
    const id = await team();
    expect(await claim(linking, ALICE, id, laptop("alice"))).toBe(201);
    const before = await linkRows(id);
    const { app } = linksApp(inClerk([LEAD, ALICE]));

    expect(await clear(app, ADMIN, id, ALICE)).toMatchObject({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    expect(await linkRows(id)).toEqual(before);
    expect(await clearRows(id)).toEqual([]);
  });

  it("answers 502, writing nothing, when Clerk refuses its membership list", async () => {
    const { app: linking } = linksApp();
    const id = await team();
    expect(await claim(linking, ALICE, id, laptop("alice"))).toBe(201);
    const before = await linkRows(id);
    const { app, lines } = linksApp(clerkDown);

    expect((await clear(app, ADMIN, id, ALICE)).status).toBe(502);
    expect(await linkRows(id)).toEqual(before);
    expect(await clearRows(id)).toEqual([]);
    expect(lines.some((line) => line.includes("Clerk is down"))).toBe(true);
  });
});

describe("Members.clearPseudonymLink", () => {
  it("rechecks the actor under the Team's lock: an Admin demoted while their clear waits gets not_admin, and nothing is written", async () => {
    const id = await team();
    const { app } = linksApp();
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);
    const before = await linkRows(id);
    const members = createMembers({
      withTeam,
      clerkOrganizations: inClerk(),
      logger: createLogger(() => {}),
    });

    // Another change holds the Team's lock and demotes the Admin, committing only once the clear is queued behind the
    // lock: the clear passed requireRole as an Admin, and under the lock it's a Lead's.
    let answer!: ReturnType<typeof members.clearPseudonymLink>;
    await withTeam(id, async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${teamLockKey(id)}::text, 0))`.execute(
        tx,
      );
      await tx
        .updateTable("team_members")
        .set({ role: "lead" })
        .where("user_id", "=", ADMIN)
        .execute();
      answer = members.clearPseudonymLink({ team: id, userId: ALICE, actorId: ADMIN });
      await queuedBehindLock(probe, teamLockKey(id), "the Team's members lock");
    });

    expect(await answer).toEqual({ kind: "not_admin" });
    expect(await linkRows(id)).toEqual(before);
    expect(await clearRows(id)).toEqual([]);
  });
});

describe("GET /api/team/pseudonym-links: who in the Team is linked", () => {
  it("lists each linked person's userId and linkedAt, and no pseudonym", async () => {
    const { app } = linksApp();
    const id = await team();
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);
    expect(await claim(app, ADMIN, id, laptop("admin"))).toBe(201);
    const stored = await linkRows(id);

    const res = await listLinks(app, ADMIN, id);

    expect(res.status).toBe(200);
    expect(PseudonymLinksBody.parse(res.body)).toEqual(res.body);
    const listed = (res.body as PseudonymLinksBody).links;
    expect([...listed].sort((a, b) => a.userId.localeCompare(b.userId))).toEqual(
      stored.map((row) => ({ userId: row.user_id, linkedAt: row.linked_at.toISOString() })),
    );
    expect(res.text).not.toContain('pseudonym"');
    for (const row of stored) expect(res.text).not.toContain(row.pseudonym);
  });

  it("answers an empty list to a Team with no links", async () => {
    const { app } = linksApp();
    const id = await team();

    expect(await listLinks(app, ADMIN, id)).toMatchObject({ status: 200, body: { links: [] } });
  });

  it.each([LEAD, MEMBER])("answers %s 403", async (actor) => {
    const { app } = linksApp();
    const id = await team();
    expect(await claim(app, ALICE, id, laptop("alice"))).toBe(201);

    expect(await listLinks(app, actor, id)).toMatchObject({
      status: 403,
      body: { error: "Your Role can't do this" },
    });
  });

  it("answers an Admin missing from Clerk's list 403 coded no_team", async () => {
    const { app } = linksApp(inClerk([LEAD]));
    const id = await team();

    expect(await listLinks(app, ADMIN, id)).toMatchObject({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
  });

  it("answers 502 when Clerk refuses its membership list", async () => {
    const { app, lines } = linksApp(clerkDown);
    const id = await team();

    expect((await listLinks(app, ADMIN, id)).status).toBe(502);
    expect(lines.some((line) => line.includes("Clerk is down"))).toBe(true);
  });
});

describe("Team B and Team A's links", () => {
  it("Team B's Admin can't clear a Team A person's link (404, Team A unchanged) nor see Team A's in their list", async () => {
    const { app } = linksApp();
    const teamA = await team();
    const teamB = await newTeam(withTeam, [[B_ADMIN, "admin"]]);
    expect(await claim(app, ALICE, teamA, laptop("alice"))).toBe(201);
    const before = await linkRows(teamA);

    expect(await clear(app, B_ADMIN, teamB, ALICE)).toMatchObject({
      status: 404,
      body: { error: "No link to clear" },
    });
    expect(await linkRows(teamA)).toEqual(before);
    expect(await clearRows(teamA)).toEqual([]);
    expect(await clearRows(teamB)).toEqual([]);

    expect(await listLinks(app, B_ADMIN, teamB)).toMatchObject({
      status: 200,
      body: { links: [] },
    });
  });
});
