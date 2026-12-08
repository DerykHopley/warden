// An Admin confirms a pending claim (Guard Local spec #562, story 7; #848): `POST
// /api/team/members/:userId/pseudonym-claim` moves the claim's pseudonym to its claimant as a verified link, the only
// thing that moves a name another person holds, and logs one `confirmed` row. A claim is made the way a login makes it
// (`linkVerified`, #804). Clerk is a fake membership list; the database is the suite's real one, each case with Teams
// of its own.
import { randomBytes, randomUUID } from "node:crypto";
import { MembersBody, PseudonymLinkBody, PseudonymLinkStatusBody } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createLogger } from "../src/log.ts";
import {
  createMembers,
  linkVerified,
  teamLockKey,
  type ClerkOrganizations,
} from "../src/members.ts";
import { pseudonym, pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ADMIN,
  call,
  heldOpen,
  newTeam,
  noClerk,
  queuedBehindLock,
  testApp,
  testKey,
} from "./helpers.ts";

const PSEUDONYM_KEY = randomBytes(32);
const LEAD = "user_lead";
const MEMBER = "user_member";
const ALICE = "user_alice";
const CAROL = "user_carol";
const B_ADMIN = "user_b_admin";
/** Everyone Clerk's membership list holds, in every Organization, unless a case's fake says otherwise. */
const IN_CLERK = [ADMIN, LEAD, MEMBER, ALICE, CAROL, B_ADMIN];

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

function claimsApp(clerk: ClerkOrganizations = inClerk()) {
  return testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    pseudonymOf: pseudonymOfUserName(PSEUDONYM_KEY),
  });
}

/** A Team of one person at each Role, and Alice and Carol as Members. */
const team = () =>
  newTeam(withTeam, [
    [ADMIN, "admin"],
    [LEAD, "lead"],
    [MEMBER, "member"],
    [ALICE, "member"],
    [CAROL, "member"],
  ]);

/** A laptop user name no other case uses. */
const laptop = (who: string) => `${who}-${randomUUID()}`;

/** `userId`'s login claims the pseudonym `userName` gives in `t`, as the issue of their Device writes it (#804). */
const loginClaim = (t: string, userId: string, userName: string) =>
  withTeam(t, (tx) =>
    linkVerified(tx, { team: t, userId, pseudonym: pseudonym(PSEUDONYM_KEY, t, userName) }),
  );

/** `as` types `userName` as their laptop user on Me: a typed link. */
async function typeLink(app: App, as: string, t: string, userName: string) {
  const answer = await call(app, key, "PUT", "/api/me/pseudonym", {
    as,
    teamId: t,
    body: { userName },
  });
  expect(answer.status).toBe(201);
}

/** Alice holds a name by a typed link, Carol has a typed link of her own, and Carol's login claims Alice's name. */
async function aliceHoldsCarolClaims(app: App, t: string) {
  const held = laptop("alice");
  await typeLink(app, ALICE, t, held);
  await typeLink(app, CAROL, t, laptop("carol"));
  expect(await loginClaim(t, CAROL, held)).toBe("pending");
  return pseudonym(PSEUDONYM_KEY, t, held);
}

const confirmPath = (userId: string) =>
  `/api/team/members/${encodeURIComponent(userId)}/pseudonym-claim`;

const confirm = (app: App, as: string, t: string, userId: string) =>
  call(app, key, "POST", confirmPath(userId), { as, teamId: t });

const linkRows = (t: string) =>
  withTeam(t, (tx) =>
    tx
      .selectFrom("pseudonym_links")
      .select(["user_id", "pseudonym", "verified", "linked_by"])
      .orderBy("user_id")
      .execute(),
  );

const claimRows = (t: string) =>
  withTeam(t, (tx) =>
    tx.selectFrom("pseudonym_link_claims").select(["user_id", "pseudonym"]).execute(),
  );

const logRows = (t: string) =>
  withTeam(t, (tx) =>
    tx
      .selectFrom("pseudonym_link_log")
      .select(["user_id", "kind", "held_by", "actor_id"])
      .orderBy("id")
      .execute(),
  );

/** Every link, claim and log row of the Team, to show a refusal wrote nothing. */
const written = async (t: string) => ({
  links: await linkRows(t),
  claims: await claimRows(t),
  log: await logRows(t),
});

describe("POST /api/team/members/:userId/pseudonym-claim: an Admin confirms a pending claim", () => {
  it("answers 204: the holder's link and the claimant's own go, the claimant gets a verified link, the claim goes, and one confirmed row names the Admin and the holder", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = await aliceHoldsCarolClaims(app, t);
    const logBefore = await logRows(t);

    const res = await confirm(app, ADMIN, t, CAROL);

    expect(res).toMatchObject({ status: 204, text: "" });
    expect(await linkRows(t)).toEqual([
      { user_id: CAROL, pseudonym: held, verified: true, linked_by: CAROL },
    ]);
    expect(await claimRows(t)).toEqual([]);
    expect(await logRows(t)).toEqual([
      ...logBefore,
      { user_id: CAROL, kind: "confirmed", held_by: ALICE, actor_id: ADMIN },
    ]);
    const own = await call(app, key, "GET", "/api/me/pseudonym", { as: CAROL, teamId: t });
    expect(PseudonymLinkStatusBody.parse(own.body).link).toMatchObject({
      pseudonym: held,
      verified: true,
    });
    const alice = await call(app, key, "GET", "/api/me/pseudonym", { as: ALICE, teamId: t });
    expect(PseudonymLinkStatusBody.parse(alice.body)).toEqual({ link: null });
  });

  it("moves a name held by a verified link too", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = laptop("alice");
    expect(await loginClaim(t, ALICE, held)).toBe("verified");
    expect(await loginClaim(t, CAROL, held)).toBe("pending");

    expect((await confirm(app, ADMIN, t, CAROL)).status).toBe(204);

    expect(await linkRows(t)).toEqual([
      {
        user_id: CAROL,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, held),
        verified: true,
        linked_by: CAROL,
      },
    ]);
    expect((await logRows(t)).at(-1)).toEqual({
      user_id: CAROL,
      kind: "confirmed",
      held_by: ALICE,
      actor_id: ADMIN,
    });
  });

  it("links the claimant when nobody holds the name any more (an Admin cleared the holder's link), logging held_by null", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = await aliceHoldsCarolClaims(app, t);
    const cleared = await call(app, key, "DELETE", `/api/team/members/${ALICE}/pseudonym`, {
      as: ADMIN,
      teamId: t,
    });
    expect(cleared.status).toBe(204);

    expect((await confirm(app, ADMIN, t, CAROL)).status).toBe(204);

    expect(await linkRows(t)).toEqual([
      { user_id: CAROL, pseudonym: held, verified: true, linked_by: CAROL },
    ]);
    expect(await claimRows(t)).toEqual([]);
    expect((await logRows(t)).at(-1)).toEqual({
      user_id: CAROL,
      kind: "confirmed",
      held_by: null,
      actor_id: ADMIN,
    });
  });

  it("lets an Admin confirm their own claim, logged like any other", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = laptop("alice");
    await typeLink(app, ALICE, t, held);
    expect(await loginClaim(t, ADMIN, held)).toBe("pending");

    expect((await confirm(app, ADMIN, t, ADMIN)).status).toBe(204);

    expect(await linkRows(t)).toEqual([
      {
        user_id: ADMIN,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, held),
        verified: true,
        linked_by: ADMIN,
      },
    ]);
    expect((await logRows(t)).at(-1)).toEqual({
      user_id: ADMIN,
      kind: "confirmed",
      held_by: ALICE,
      actor_id: ADMIN,
    });
  });

  it.each([
    ["a person with no pending claim", ALICE],
    ["a user id not in the Team", "user_stranger"],
    ["a malformed user id", "user\0carol"],
  ])("answers 404 for %s, writing nothing", async (_name, userId) => {
    const { app } = claimsApp();
    const t = await team();
    await aliceHoldsCarolClaims(app, t);
    const before = await written(t);

    expect(await confirm(app, ADMIN, t, userId)).toMatchObject({
      status: 404,
      body: { error: "No pending claim to confirm" },
    });
    expect(await written(t)).toEqual(before);
  });
});

describe("POST /api/team/members/:userId/pseudonym-claim: who may confirm", () => {
  it.each([LEAD, MEMBER])("answers %s 403, writing nothing", async (actor) => {
    const { app } = claimsApp();
    const t = await team();
    await aliceHoldsCarolClaims(app, t);
    const before = await written(t);

    expect(await confirm(app, actor, t, CAROL)).toMatchObject({
      status: 403,
      body: { error: "Your Role can't do this" },
    });
    expect(await written(t)).toEqual(before);
  });

  it("answers an Admin missing from Clerk's list 403 coded no_team, writing nothing", async () => {
    const { app: linking } = claimsApp();
    const t = await team();
    await aliceHoldsCarolClaims(linking, t);
    const before = await written(t);
    const { app } = claimsApp(inClerk([ALICE, CAROL]));

    expect(await confirm(app, ADMIN, t, CAROL)).toMatchObject({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    expect(await written(t)).toEqual(before);
  });

  it("answers 502, writing nothing, when Clerk refuses its membership list", async () => {
    const { app: linking } = claimsApp();
    const t = await team();
    await aliceHoldsCarolClaims(linking, t);
    const before = await written(t);
    const { app, lines } = claimsApp(clerkDown);

    expect((await confirm(app, ADMIN, t, CAROL)).status).toBe(502);
    expect(await written(t)).toEqual(before);
    expect(lines.some((line) => line.includes("Clerk is down"))).toBe(true);
  });
});

describe("Members.confirmPseudonymClaim", () => {
  it("rechecks the actor under the Team's lock: an Admin demoted while their confirm waits gets not_admin, and nothing is written", async () => {
    const t = await team();
    const { app } = claimsApp();
    await aliceHoldsCarolClaims(app, t);
    const before = await written(t);
    const members = createMembers({
      withTeam,
      clerkOrganizations: inClerk(),
      logger: createLogger(() => {}),
    });

    // Another change holds the Team's lock and demotes the Admin, committing only once the confirm is queued behind
    // the lock: the confirm passed requireRole as an Admin, and under the lock it's a Lead's.
    let answer!: ReturnType<typeof members.confirmPseudonymClaim>;
    await withTeam(t, async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${teamLockKey(t)}::text, 0))`.execute(
        tx,
      );
      await tx
        .updateTable("team_members")
        .set({ role: "lead" })
        .where("user_id", "=", ADMIN)
        .execute();
      answer = members.confirmPseudonymClaim({ team: t, userId: CAROL, actorId: ADMIN });
      await queuedBehindLock(probe, teamLockKey(t), "the Team's members lock");
    });

    expect(await answer).toEqual({ kind: "not_admin" });
    expect(await written(t)).toEqual(before);
  });

  it("drops a claimant Clerk no longer holds first, as the link reads drop them: no_claim, their claim gone with their row", async () => {
    const t = await team();
    const { app } = claimsApp();
    await aliceHoldsCarolClaims(app, t);
    const members = createMembers({
      withTeam,
      clerkOrganizations: inClerk(IN_CLERK.filter((userId) => userId !== CAROL)),
      logger: createLogger(() => {}),
    });

    expect(await members.confirmPseudonymClaim({ team: t, userId: CAROL, actorId: ADMIN })).toEqual(
      { kind: "no_claim" },
    );
    expect(await claimRows(t)).toEqual([]);
    expect((await logRows(t)).map((row) => row.kind)).not.toContain("confirmed");
  });
});

describe("a confirm and other link writes at once (#848 review)", () => {
  it("answers 409 name_taken, writing nothing, when another person's link to the unheld name commits before the confirm writes", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = await aliceHoldsCarolClaims(app, t);
    const cleared = await call(app, key, "DELETE", `/api/team/members/${ALICE}/pseudonym`, {
      as: ADMIN,
      teamId: t,
    });
    expect(cleared.status).toBe(204);
    const before = await written(t);

    // The Member types the unheld name, not yet committed when the confirm writes Carol's link to it.
    const typed = await heldOpen(
      t,
      "insert into pseudonym_links (team_id, user_id, pseudonym, linked_by) values ($1, $2, $3, $2)",
      [t, MEMBER, held],
    );
    try {
      const answer = confirm(app, ADMIN, t, CAROL);
      await typed.queued(1);
      await typed.end("commit");
      expect(await answer).toMatchObject({
        status: 409,
        body: {
          error:
            "Someone else in the Team has just linked that user name, so the claim stays pending",
          code: "name_taken",
        },
      });
    } finally {
      await typed.end("rollback");
    }
    expect(await written(t)).toEqual({
      ...before,
      links: [
        ...before.links,
        { user_id: MEMBER, pseudonym: held, verified: false, linked_by: MEMBER },
      ].sort((a, b) => a.user_id.localeCompare(b.user_id)),
    });
  });

  it("takes turns with the claimant's login, which went first: the login links them and the confirm finds no claim, never a deadlock", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = laptop("alice");
    await typeLink(app, ALICE, t, held);
    expect(await loginClaim(t, CAROL, held)).toBe("pending");
    const own = laptop("carol");

    // Carol's row held by another change, so her login (to a name nobody holds) and then the confirm queue behind it.
    const gate = await heldOpen(t, CLAIMANT_ROW, [CAROL]);
    try {
      const login = loginClaim(t, CAROL, own);
      await gate.queued(1);
      const confirmed = membersOf().confirmPseudonymClaim({
        team: t,
        userId: CAROL,
        actorId: ADMIN,
      });
      await gate.queued(2);
      await gate.end("rollback");
      expect(await Promise.allSettled([login, confirmed])).toEqual([
        { status: "fulfilled", value: "verified" },
        { status: "fulfilled", value: { kind: "no_claim" } },
      ]);
    } finally {
      await gate.end("rollback");
    }
    expect(await linkRows(t)).toEqual([
      {
        user_id: ALICE,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, held),
        verified: false,
        linked_by: ALICE,
      },
      {
        user_id: CAROL,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, own),
        verified: true,
        linked_by: CAROL,
      },
    ]);
    expect(await claimRows(t)).toEqual([]);
    expect((await logRows(t)).map((row) => row.kind)).not.toContain("confirmed");
  });

  it("takes turns with the claimant's typed link, which went first: the confirm then moves the name, never an error", async () => {
    const { app } = claimsApp();
    const t = await team();
    const held = laptop("alice");
    await typeLink(app, ALICE, t, held);
    expect(await loginClaim(t, CAROL, held)).toBe("pending");
    const members = membersOf();

    const gate = await heldOpen(t, CLAIMANT_ROW, [CAROL]);
    try {
      const typed = members.claimPseudonym({
        team: t,
        userId: CAROL,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, laptop("carol")),
      });
      await gate.queued(1);
      const confirmed = members.confirmPseudonymClaim({ team: t, userId: CAROL, actorId: ADMIN });
      await gate.queued(2);
      await gate.end("rollback");
      expect(await Promise.allSettled([typed, confirmed])).toEqual([
        { status: "fulfilled", value: expect.objectContaining({ kind: "linked" }) },
        { status: "fulfilled", value: { kind: "confirmed" } },
      ]);
    } finally {
      await gate.end("rollback");
    }
    expect(await linkRows(t)).toEqual([
      {
        user_id: CAROL,
        pseudonym: pseudonym(PSEUDONYM_KEY, t, held),
        verified: true,
        linked_by: CAROL,
      },
    ]);
    expect((await logRows(t)).at(-1)).toEqual({
      user_id: CAROL,
      kind: "confirmed",
      held_by: ALICE,
      actor_id: ADMIN,
    });
  });
});

/** Locks a person's `team_members` row as a change to it would, so what queues on that row waits. */
const CLAIMANT_ROW = "select user_id from team_members where user_id = $1 for update";

const membersOf = () =>
  createMembers({ withTeam, clerkOrganizations: inClerk(), logger: createLogger(() => {}) });

describe("the leave step and a typed link at once (#851)", () => {
  it("drops two leavers while the second types the first's name on Me, never a deadlock: the typed link answers 201 or 409 pseudonym_taken, the members list 200", async () => {
    // Clerk no longer lists Alice or Carol, so the Admin's members list drops them both, Alice first as she sorts first.
    // Carol plays the ticket's Bob: this file's Team has no Bob.
    const { app } = claimsApp(inClerk(IN_CLERK.filter((id) => id !== ALICE && id !== CAROL)));
    const t = await team();
    const held = laptop("alice");
    await typeLink(app, ALICE, t, held);

    // Carol's row held `for share` by another session, and the leave step queued on it. Without #851's lock, the step
    // deletes Alice, her link with her, then queues on Carol's row; Carol's typed link takes her row alongside the gate,
    // then its insert queues on Alice's deleted link, so `queued(2)` sees both, and ending the gate deadlocks them. With
    // the lock, the step queues on Carol's row before any delete; the typed link finds Alice's link and answers, so
    // `queued(2, typed)` returns because the typed link settled.
    const gate = await heldOpen(t, "select 1 from team_members where user_id = $1 for share", [
      CAROL,
    ]);
    let answers: [Awaited<ReturnType<typeof call>>, Awaited<ReturnType<typeof call>>];
    try {
      const listed = call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: t });
      await gate.queued(1);
      const typed = call(app, key, "PUT", "/api/me/pseudonym", {
        as: CAROL,
        teamId: t,
        body: { userName: held },
      });
      await gate.queued(2, typed);
      await gate.end("rollback");
      answers = await Promise.all([typed, listed]);
    } finally {
      await gate.end("rollback");
    }

    const [typed, listed] = answers;
    if (typed.status === 201) {
      expect(PseudonymLinkBody.parse(typed.body).pseudonym).toBe(pseudonym(PSEUDONYM_KEY, t, held));
    } else {
      expect(typed).toMatchObject({ status: 409, body: { code: "pseudonym_taken" } });
    }
    expect(listed.status).toBe(200);
    const userIds = MembersBody.parse(listed.body).members.map((member) => member.userId);
    expect(userIds).not.toContain(ALICE);
    expect(userIds).not.toContain(CAROL);
    expect(await linkRows(t)).toEqual([]);
    expect(await claimRows(t)).toEqual([]);
  });
});

describe("Team B and Team A's claims", () => {
  it("Team B's Admin can't confirm a Team A person's claim: 404, Team A unchanged", async () => {
    const { app } = claimsApp();
    const teamA = await team();
    const teamB = await newTeam(withTeam, [[B_ADMIN, "admin"]]);
    await aliceHoldsCarolClaims(app, teamA);
    const before = await written(teamA);

    expect(await confirm(app, B_ADMIN, teamB, CAROL)).toMatchObject({
      status: 404,
      body: { error: "No pending claim to confirm" },
    });
    expect(await written(teamA)).toEqual(before);
    expect(await logRows(teamB)).toEqual([]);
  });
});
