// Stories 1 and 2 at the API: an Admin invites someone by email with a Role through POST /api/team/invitations. Clerk
// sends the invitation, carrying the Warden Role and the inviter in its publicMetadata (ADR 0008), at most
// INVITATIONS_PER_HOUR a Team. An Admin lists the Team's pending invitations (GET) and revokes one (DELETE). Clerk is a
// fake that keeps the invitations it was sent; the database is the suite's real one, each case with Teams of its own.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { InvitationBody, InvitationsBody, MembersBody, type Role } from "@warden/contracts";
import { createLogger } from "../src/log.ts";
import {
  createMembers,
  INVITATIONS_PER_HOUR,
  teamLockKey,
  type ClerkInvited,
  type ClerkOrganizations,
  type ClerkInvitationRequest,
  type ClerkPendingInvitation,
} from "../src/members.ts";
import type { LaptopProfileTables } from "../src/modules/guard/laptop-profiles.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  activeOrganization,
  createdTeam,
  DASHBOARD_ORIGIN,
  makeLaptopProfile,
  leftRow,
  minutesAgo,
  noClerk,
  queuedBehindLock,
  seedTeam,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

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

/** An invitation Clerk already holds: its Organization and when it was made. */
type Earlier = { organizationId: string; at: Date };

type FakeClerkOptions = {
  earlier?: Earlier[];
  answer?: (request: ClerkInvitationRequest) => Promise<ClerkInvited | void>;
  invitationsSince?: ClerkOrganizations["invitationsSince"];
  memberIds?: ClerkOrganizations["memberIds"];
  pendingInvitations?: ClerkOrganizations["pendingInvitations"];
  revokeInvitation?: ClerkOrganizations["revokeInvitation"];
};

/** An invitation the fake holds, with its status: pending until it's revoked. */
type HeldInvitation = ClerkPendingInvitation & {
  organizationId: string;
  status: "pending" | "revoked";
};

/** A revoke the fake was asked for. */
type RevokeCall = { organizationId: string; invitationId: string; requestingUserId: string };

/**
 * A Clerk seam that keeps each invitation it's sent (as `earlier` were), lists them back through `invitationsSince`
 * (at most the `enough` it's asked for) after a moment's pause (so two sends at once both read before either sends,
 * unless something holds them apart), and answers each `invite` with what `answer` answers ("invited" unless it says
 * otherwise) or throws what it throws. `invitationsSince`, when given, answers in place of the list.
 *
 * Every Organization's membership list (`memberIds`, or what it answers when given) holds PEOPLE and each person who
 * `accept`ed, less each who `leave`s. `accept` takes the last invitation sent, so the membership carries its metadata,
 * as Clerk's does (`invitedRole`). Each Clerk role it's told to set is recorded (`roleChanges`) and taken.
 *
 * Each invitation it sends, and each it's told to `hold`, is pending until it's revoked: `pendingInvitations` lists an
 * Organization's, and `revokeInvitation` revokes one it holds pending in that Organization, or answers
 * `no_such_invitation`. `pendingInvitations` and `revokeInvitation`, when given, answer in place of these, and every
 * call is recorded (`askedPending`, `revokes`).
 */
function fakeClerk({
  earlier = [],
  answer = async () => {},
  invitationsSince,
  memberIds,
  pendingInvitations,
  revokeInvitation,
}: FakeClerkOptions) {
  const held = [...earlier];
  const invitations: HeldInvitation[] = [];
  const askedPending: string[] = [];
  const revokes: RevokeCall[] = [];
  const hold = (
    organizationId: string,
    invitation: Partial<ClerkPendingInvitation> & { id: string },
  ) => {
    invitations.push({
      organizationId,
      emailAddress: `${invitation.id}@acme.test`,
      invitedAt: new Date("2026-11-30T12:00:00Z"),
      publicMetadata: {},
      status: "pending",
      ...invitation,
    });
  };
  const statusOf = (id: string) => invitations.find((each) => each.id === id)?.status;
  const sent: ClerkInvitationRequest[] = [];
  const askedSince: string[] = [];
  const askedEnough: number[] = [];
  const left = new Set<string>();
  const accepted = new Map<string, ClerkInvitationRequest>();
  const leave = (userId: string) => left.add(userId);
  const accept = (userId: string) => {
    left.delete(userId);
    accepted.set(userId, sent.at(-1)!);
  };
  const roleChanges: Parameters<ClerkOrganizations["setMembershipRole"]>[0][] = [];
  const clerk: ClerkOrganizations = {
    ...noClerk,
    setMembershipRole: async (change) => {
      roleChanges.push(change);
      return "set";
    },
    memberIds:
      memberIds ??
      (async () =>
        [...PEOPLE.map(([userId]) => userId), ...accepted.keys()].filter((id) => !left.has(id))),
    invitedRole: async (organizationId, userId) => {
      const invitation = accepted.get(userId);
      return invitation?.organizationId === organizationId ? invitation.publicMetadata : null;
    },
    invitationsSince: async (organizationId, since, enough) => {
      askedSince.push(organizationId);
      askedEnough.push(enough);
      if (invitationsSince !== undefined) return invitationsSince(organizationId, since, enough);
      // Read before the pause, as Clerk answers what it held when asked.
      const found = held
        .filter((each) => each.organizationId === organizationId && each.at >= since)
        .map((each) => each.at)
        .slice(0, enough);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return found;
    },
    invite: async (request) => {
      const answered = (await answer(request)) ?? { kind: "invited", id: `orginv_${sent.length}` };
      sent.push(request);
      if (answered.kind === "invited") {
        held.push({ organizationId: request.organizationId, at: new Date() });
        hold(request.organizationId, {
          id: answered.id,
          emailAddress: request.emailAddress,
          invitedAt: new Date(),
          publicMetadata: request.publicMetadata,
        });
      }
      return answered;
    },
    pendingInvitations: async (organizationId) => {
      askedPending.push(organizationId);
      if (pendingInvitations !== undefined) return pendingInvitations(organizationId);
      return invitations
        .filter((each) => each.organizationId === organizationId && each.status === "pending")
        .map(({ id, emailAddress, invitedAt, publicMetadata }) => ({
          id,
          emailAddress,
          invitedAt,
          publicMetadata,
        }));
    },
    revokeInvitation: async (organizationId, invitationId, requestingUserId) => {
      revokes.push({ organizationId, invitationId, requestingUserId });
      if (revokeInvitation !== undefined) {
        return revokeInvitation(organizationId, invitationId, requestingUserId);
      }
      const invitation = invitations.find(
        (each) => each.id === invitationId && each.organizationId === organizationId,
      );
      if (invitation?.status !== "pending") return "no_such_invitation";
      invitation.status = "revoked";
      return "revoked";
    },
  };
  return {
    clerk,
    sent,
    roleChanges,
    askedSince,
    askedEnough,
    leave,
    accept,
    hold,
    statusOf,
    askedPending,
    revokes,
  };
}

const ADMIN_ID = "user_admin";
const OTHERS: [string, Role][] = [
  ["user_lead", "lead"],
  ["user_member", "member"],
];
const PEOPLE: [string, Role][] = [[ADMIN_ID, "admin"], ...OTHERS];

/**
 * A new Team with an Admin, a Lead and a Member, and an app over it whose Clerk seam is a `fakeClerk` built from
 * `fake`. `earlier` are when the Team's invitations already in Clerk were made. With `otherTeam`, a second Team with
 * the same people, on the same app and fake Clerk.
 */
async function teamWith({
  fake = {},
  earlier = [],
  otherTeam = false,
  clerkTimeoutMs,
  authorizedParties,
}: {
  fake?: Omit<FakeClerkOptions, "earlier">;
  earlier?: Date[];
  otherTeam?: boolean;
  clerkTimeoutMs?: number;
  authorizedParties?: string[];
} = {}) {
  const team = `org_${randomUUID()}`;
  const other = `org_${randomUUID()}`;
  // Written as Warden writes a Team, so the joins below are an invited person's first visit to a created Team.
  await createdTeam(withTeam, team, ADMIN_ID, OTHERS);
  if (otherTeam) await createdTeam(withTeam, other, ADMIN_ID, OTHERS);
  const clerk = fakeClerk({
    ...fake,
    earlier: earlier.map((at) => ({ organizationId: team, at })),
  });
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk.clerk,
    clerkTimeoutMs,
    authorizedParties,
  });
  /** `body` is sent as JSON into `into` (the Team by default), from `origin` when given. */
  const invite = async (
    actor: string,
    body: unknown,
    { origin, into = team }: { origin?: string; into?: string } = {},
  ) => {
    const token = await sessionToken(key, actor, 60, activeOrganization(into));
    const res = await app.request("/api/team/invitations", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(origin === undefined ? {} : { Origin: origin }),
      },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      retryAfter: res.headers.get("Retry-After"),
      body: (await res.json()) as unknown,
    };
  };
  /** `actor`'s GET at `path`, in the Team, as Clerk's `clerkRole`: their first visit's join, when it's /api/me. */
  const get = async (actor: string, path: string, clerkRole: "admin" | "member" = "member") => {
    const token = await sessionToken(key, actor, 60, activeOrganization(team, clerkRole));
    const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  /** `actor`'s `method` at `path`, in `into` (the Team by default); a 204's body is null. */
  const ask = async (actor: string, method: string, path: string, into = team) => {
    const token = await sessionToken(key, actor, 60, activeOrganization(into));
    const res = await app.request(path, { method, headers: { Authorization: `Bearer ${token}` } });
    const text = await res.text();
    return { status: res.status, body: (text === "" ? null : JSON.parse(text)) as unknown };
  };
  const listInvitations = (actor: string, into = team) =>
    ask(actor, "GET", "/api/team/invitations", into);
  const revoke = (actor: string, invitationId: string, into = team) =>
    ask(actor, "DELETE", `/api/team/invitations/${encodeURIComponent(invitationId)}`, into);
  return { team, other, invite, get, listInvitations, revoke, lines, ...clerk };
}

/** The Team's Roles and Role history, read as that Team. */
function stored(team: string) {
  return withTeam(team, async (tx) => ({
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

const LEAD_INVITE = { emailAddress: "new@acme.test", role: "lead" };

describe("POST /api/team/invitations", () => {
  it("story 1: an Admin invites by email with a Role; Clerk is sent it once, into the session's Team, carrying the Role and the inviter", async () => {
    const { team, invite, sent } = await teamWith();

    const answer = await invite("user_admin", LEAD_INVITE);

    expect(answer.status).toBe(201);
    expect(InvitationBody.parse(answer.body)).toEqual({
      id: "orginv_0",
      emailAddress: "new@acme.test",
      role: "lead",
    });
    expect(sent).toEqual([
      {
        organizationId: team,
        emailAddress: "new@acme.test",
        role: "org:member",
        inviterUserId: "user_admin",
        publicMetadata: { wardenRole: "lead", invitedBy: "user_admin" },
      },
    ]);
  });

  // Every invitation is org:member: an invited Admin is made org:admin at their first visit, and only while the inviter
  // is still an Admin in the Organization (#612), so a demoted inviter's Admin invitation never makes anyone org:admin.
  it.each([
    ["admin", "org:member"],
    ["lead", "org:member"],
    ["member", "org:member"],
  ] as const)("a %s invitation sends Clerk role %s", async (role, clerkRole) => {
    const { invite, sent } = await teamWith();

    expect((await invite("user_admin", { emailAddress: "new@acme.test", role })).status).toBe(201);
    expect(sent.map((each) => [each.role, each.publicMetadata.wardenRole])).toEqual([
      [clerkRole, role],
    ]);
  });

  it.each(["user_lead", "user_member"])("answers %s 403 and never calls Clerk", async (actor) => {
    const { invite, sent, askedSince } = await teamWith();

    expect(await invite(actor, LEAD_INVITE)).toMatchObject({
      status: 403,
      body: { error: "Your Role can't do this" },
    });
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
  });

  it("an Admin of Team B whose body names Team A still invites into Team B only", async () => {
    const teamA = `org_${randomUUID()}`;
    const { team: teamB, invite, sent, askedSince } = await teamWith();

    const answer = await invite("user_admin", { ...LEAD_INVITE, organizationId: teamA });

    expect(answer.status).toBe(201);
    expect(sent.map((each) => each.organizationId)).toEqual([teamB]);
    expect(askedSince).toEqual([teamB]);
  });

  it.each([
    ["a malformed email", { emailAddress: "not-an-email", role: "lead" }, "emailAddress"],
    ["a Role that isn't one", { emailAddress: "new@acme.test", role: "owner" }, "role"],
  ])("answers %s 400, naming the field, and sends nothing", async (_name, body, field) => {
    const { invite, sent, askedSince } = await teamWith();

    const answer = await invite("user_admin", body);

    expect(answer.status).toBe(400);
    expect((answer.body as { error: string }).error).toContain(`${field}:`);
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
  });

  it("sends the request's Origin as the redirect URL when it's an authorized party, and none otherwise", async () => {
    const { invite, sent } = await teamWith();

    await invite("user_admin", LEAD_INVITE, { origin: DASHBOARD_ORIGIN });
    await invite(
      "user_admin",
      { ...LEAD_INVITE, emailAddress: "other@acme.test" },
      { origin: "https://evil.test" },
    );

    expect(sent.map((each) => each.redirectUrl)).toEqual([DASHBOARD_ORIGIN, undefined]);
  });

  it("matches the Origin to an authorized party by origin, so a party configured with a trailing slash still counts", async () => {
    const { invite, sent } = await teamWith({
      authorizedParties: ["https://warden.example/"],
    });

    await invite("user_admin", LEAD_INVITE, { origin: "https://warden.example" });
    await invite(
      "user_admin",
      { ...LEAD_INVITE, emailAddress: "other@acme.test" },
      { origin: "https://warden.example.evil.test" },
    );

    expect(sent.map((each) => each.redirectUrl)).toEqual(["https://warden.example", undefined]);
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

describe("an invitation with a Laptop profile (#809, story 2)", () => {
  it("carries the profile in Clerk's publicMetadata, and the first visit gives it by the inviter's hand", async () => {
    const { team, invite, sent, accept, get } = await teamWith();
    const profile = await makeLaptopProfile(withTeam, team);

    const answer = await invite("user_admin", { ...LEAD_INVITE, laptopProfileId: profile });

    expect(answer.status).toBe(201);
    expect(sent.map((each) => each.publicMetadata)).toEqual([
      { wardenRole: "lead", invitedBy: "user_admin", laptopProfileId: profile },
    ]);
    accept("user_new");
    expect((await get("user_new", "/api/me")).body).toMatchObject({ role: "lead" });
    expect(await assignments(team)).toEqual([
      { user_id: "user_new", laptop_profile_id: profile, given_by: "user_admin" },
    ]);
  });

  it("answers a profile not in the Team 404, before Clerk is asked anything", async () => {
    const { team, other, invite, sent, askedSince } = await teamWith({ otherTeam: true });
    const theirs = await makeLaptopProfile(withTeam, other);

    for (const laptopProfileId of [theirs, randomUUID()]) {
      expect(await invite("user_admin", { ...LEAD_INVITE, laptopProfileId })).toEqual({
        status: 404,
        retryAfter: null,
        body: { error: "No such Laptop profile in your Team" },
      });
    }
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
    expect(await assignments(team)).toEqual([]);
  });

  it("answers a laptopProfileId that isn't a profile id 400, naming the field, and sends nothing", async () => {
    const { invite, sent, askedSince } = await teamWith();

    const answer = await invite("user_admin", { ...LEAD_INVITE, laptopProfileId: "laptops" });

    expect(answer.status).toBe(400);
    expect((answer.body as { error: string }).error).toContain("laptopProfileId:");
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
  });
});

describe("the hourly invitation limit", () => {
  it(`answers the next past ${INVITATIONS_PER_HOUR} in the last hour 429 with Retry-After, and sends nothing; another Team's don't count`, async () => {
    // Made 59 minutes ago down to 40: the oldest ages out of the hour in about a minute.
    const { other, invite, sent, askedEnough } = await teamWith({
      earlier: [
        ...Array.from({ length: INVITATIONS_PER_HOUR }, (_, i) => minutesAgo(59 - i)),
        minutesAgo(61),
      ],
      otherTeam: true,
    });

    const limited = await invite("user_admin", LEAD_INVITE);

    expect(limited).toMatchObject({
      status: 429,
      body: { error: `A Team sends at most ${INVITATIONS_PER_HOUR} invitations an hour` },
    });
    const retryAfter = Number(limited.retryAfter);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(sent).toEqual([]);
    // Counting stops at the limit: Clerk's list is read no further than that.
    expect(askedEnough).toEqual([INVITATIONS_PER_HOUR]);

    // Another Team's Admin, with none of its own in the hour, still sends.
    expect((await invite("user_admin", LEAD_INVITE, { into: other })).status).toBe(201);
    expect(sent.map((each) => each.organizationId)).toEqual([other]);
  });

  it(`sends exactly one of two invitations sent at once at ${INVITATIONS_PER_HOUR - 1}`, async () => {
    const { team, invite, sent } = await teamWith();
    for (let i = 0; i < INVITATIONS_PER_HOUR - 1; i++) {
      expect(
        (await invite("user_admin", { ...LEAD_INVITE, emailAddress: `p${i}@acme.test` })).status,
      ).toBe(201);
    }

    const answers = await Promise.all([
      invite("user_admin", { ...LEAD_INVITE, emailAddress: "a@acme.test" }),
      invite("user_admin", { ...LEAD_INVITE, emailAddress: "b@acme.test" }),
    ]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 429]);
    expect(sent.filter((each) => each.organizationId === team)).toHaveLength(INVITATIONS_PER_HOUR);
  });
});

describe("Clerk refusing an invitation", () => {
  it.each([
    ["already_invited", "That address is already invited"],
    ["already_member", "That address is already in the Team"],
  ] as const)(
    "answers 409 coded %s when Clerk says so, each in its own words (#634)",
    async (kind, error) => {
      const { invite } = await teamWith({ fake: { answer: async () => ({ kind }) } });

      const answer = await invite("user_admin", LEAD_INVITE);

      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 409,
        body: { error, code: kind },
      });
    },
  );

  it("answers 502 when Clerk refuses for any other reason, and logs Clerk's error", async () => {
    const { invite, lines } = await teamWith({
      fake: {
        answer: async () => {
          throw new Error("Clerk said no");
        },
      },
    });

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 502,
      body: { error: "Clerk didn't send the invitation" },
    });
    expect(lines.some((line) => line.includes("Clerk said no"))).toBe(true);
  });

  it("answers 502 when Clerk can't list the Team's invitations, and sends nothing", async () => {
    const { invite, sent } = await teamWith({
      fake: {
        invitationsSince: async () => {
          throw new Error("Clerk is down");
        },
      },
    });

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(502);
    expect(sent).toEqual([]);
  });

  it("answers 502 when Clerk doesn't answer in time", async () => {
    const { invite } = await teamWith({
      fake: { answer: () => new Promise(() => {}) },
      clerkTimeoutMs: 50,
    });

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(502);
  });
});

describe("in the Clerk Organization, not opened Warden yet (#634)", () => {
  it("someone who accepted a Lead invitation is listed as not opened, then moves into the members as a Lead once they open Warden", async () => {
    const { invite, get, accept } = await teamWith();
    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(201);
    accept("user_new");

    expect(MembersBody.parse((await get("user_member", "/api/team/members")).body)).toEqual({
      members: PEOPLE.map(([userId, role]) => expect.objectContaining({ userId, role })),
      notOpened: [{ userId: "user_new" }],
    });

    expect((await get("user_new", "/api/me")).status).toBe(200);

    expect(MembersBody.parse((await get("user_member", "/api/team/members")).body)).toEqual({
      members: [
        ...PEOPLE.map(([userId, role]) => expect.objectContaining({ userId, role })),
        expect.objectContaining({ userId: "user_new", role: "lead" }),
      ],
      notOpened: [],
    });
  });
});

describe("invited again after leaving the Team (story 4)", () => {
  const joinedBy = (user_id: string, role_after: Role, actor_id: string) => ({
    user_id,
    role_before: null,
    role_after,
    change: "joined",
    actor_id,
  });
  /** The row `writeCreatedTeam` writes for the Team's Admin, first in its history. */
  const created = {
    user_id: ADMIN_ID,
    role_before: null,
    role_after: "admin",
    change: "created_team",
    actor_id: ADMIN_ID,
  };

  it("a Member dropped from People as left, then invited again as a Lead, opens Warden as a Lead (#574's verifier's steps)", async () => {
    const { team, invite, get, leave, accept } = await teamWith();
    leave("user_member");
    expect((await get("user_admin", "/api/team/members")).status).toBe(200);
    expect((await stored(team)).history).toEqual([created, leftRow("user_member", "member")]);

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(201);
    accept("user_member");

    expect(await get("user_member", "/api/me")).toMatchObject({
      status: 200,
      body: { role: "lead" },
    });
    expect((await stored(team)).history).toEqual([
      created,
      leftRow("user_member", "member"),
      joinedBy("user_member", "lead", "user_admin"),
    ]);
  });

  it("a Member who left only in Clerk, invited again as a Lead, is dropped with a left row as it's sent, and opens Warden as a Lead", async () => {
    const { team, invite, get, leave, accept, sent } = await teamWith();
    leave("user_member");

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(await stored(team)).toEqual({
      members: [
        { user_id: "user_admin", role: "admin" },
        { user_id: "user_lead", role: "lead" },
      ],
      history: [created, leftRow("user_member", "member")],
    });

    accept("user_member");
    expect(await get("user_member", "/api/me")).toMatchObject({
      status: 200,
      body: { role: "lead" },
    });
    expect((await stored(team)).history).toEqual([
      created,
      leftRow("user_member", "member"),
      joinedBy("user_member", "lead", "user_admin"),
    ]);
  });

  it("answers 502, sends nothing and drops nobody, when Clerk refuses its membership list at send time", async () => {
    const { team, invite, sent, askedSince } = await teamWith({
      fake: {
        memberIds: async () => {
          throw new Error("Clerk is down");
        },
      },
    });
    const before = await stored(team);

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 502,
      body: { error: "Clerk didn't send the invitation" },
    });
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
    expect(await stored(team)).toEqual(before);
  });

  it("answers an inviter missing from Clerk's list as no longer in the Team: 403, nothing sent, nobody dropped", async () => {
    const { team, invite, sent, askedSince } = await teamWith({
      fake: { memberIds: async () => ["user_lead"] },
    });
    const before = await stored(team);

    // The code tells it from the 403 for a Role too low, so the form words it as no Team (#597's verifier).
    expect(await invite("user_admin", LEAD_INVITE)).toEqual({
      status: 403,
      retryAfter: null,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
    expect(await stored(team)).toEqual(before);
  });
});

describe("an Admin invitation whose inviter is demoted before it's accepted (#612)", () => {
  it("sends the invitation as org:member and doesn't make the invitee Clerk's org:admin at their first visit, where they join as a Member", async () => {
    const { team, invite, get, accept, roleChanges, sent } = await teamWith();
    expect(
      (await invite("user_admin", { emailAddress: "x@acme.test", role: "admin" })).status,
    ).toBe(201);
    await withTeam(team, (tx) =>
      tx
        .updateTable("team_members")
        .set({ role: "lead" })
        .where("user_id", "=", "user_admin")
        .execute(),
    );
    accept("user_x");

    // The session carries org:member, the Clerk role every invitation now grants (the `it.each` above).
    expect(await get("user_x", "/api/me", "member")).toMatchObject({
      status: 200,
      body: { role: "member" },
    });
    expect(sent.map((each) => each.role)).toEqual(["org:member"]);
    expect(roleChanges.map((each) => each.role)).not.toContain("org:admin");
  });
});

describe("Members.invite", () => {
  it("answers not_admin, sending nothing, when the actor isn't an Admin under the Team's lock", async () => {
    const team = `org_${randomUUID()}`;
    await seedTeam(withTeam, team, PEOPLE);
    const clerk = fakeClerk({});
    const members = createMembers({
      withTeam,
      clerkOrganizations: clerk.clerk,
      logger: createLogger(() => {}),
    });

    expect(
      await members.invite({
        team,
        emailAddress: "new@acme.test",
        role: "lead",
        actorId: "user_lead",
      }),
    ).toEqual({ kind: "not_admin" });
    expect(clerk.sent).toEqual([]);
    expect(clerk.askedSince).toEqual([]);
  });
});

/** Clerk taking far longer than a test's `clerkTimeoutMs`. */
const neverAnswers = () => new Promise<never>(() => {});

describe("GET /api/team/invitations", () => {
  it("story 2: answers only the session's Team's pending invitations, each with its Role and when it was sent", async () => {
    const { team, other, listInvitations, hold, askedPending } = await teamWith({
      otherTeam: true,
    });
    hold(team, {
      id: "orginv_a",
      emailAddress: "karen@acme.test",
      invitedAt: new Date("2026-11-29T09:30:00Z"),
      publicMetadata: { wardenRole: "lead", invitedBy: "user_admin" },
    });
    hold(other, {
      id: "orginv_b",
      emailAddress: "bob@other.test",
      publicMetadata: { wardenRole: "admin", invitedBy: "user_admin" },
    });

    const theirs = await listInvitations("user_admin", other);
    const ours = await listInvitations("user_admin");

    expect(theirs.status).toBe(200);
    expect(InvitationsBody.parse(theirs.body).invitations.map((each) => each.id)).toEqual([
      "orginv_b",
    ]);
    expect(ours.status).toBe(200);
    expect(InvitationsBody.parse(ours.body)).toEqual({
      invitations: [
        {
          id: "orginv_a",
          emailAddress: "karen@acme.test",
          role: "lead",
          invitedAt: "2026-11-29T09:30:00.000Z",
        },
      ],
    });
    expect(askedPending).toEqual([other, team]);
  });

  it("lists an invitation sent from Warden straight after it's sent", async () => {
    const { invite, listInvitations } = await teamWith();
    await invite("user_admin", LEAD_INVITE);

    const answer = await listInvitations("user_admin");

    expect(InvitationsBody.parse(answer.body).invitations).toMatchObject([
      { emailAddress: "new@acme.test", role: "lead" },
    ]);
  });

  it.each([
    ["no wardenRole (sent outside Warden)", {}],
    ["a wardenRole that isn't a Role", { wardenRole: "owner" }],
  ])("lists an invitation with %s as Member", async (_name, publicMetadata) => {
    const { team, listInvitations, hold } = await teamWith();
    hold(team, { id: "orginv_odd", publicMetadata });

    const answer = await listInvitations("user_admin");

    expect(InvitationsBody.parse(answer.body).invitations).toMatchObject([
      { id: "orginv_odd", role: "member" },
    ]);
  });

  it.each([
    [
      "a Lead invitation whose inviter is no longer an Admin",
      { wardenRole: "lead", invitedBy: "user_lead" },
    ],
    ["an Admin invitation naming no inviter", { wardenRole: "admin" }],
    [
      "an Admin invitation whose inviter isn't in the Team",
      { wardenRole: "admin", invitedBy: "user_gone" },
    ],
  ])("lists %s as Member, the Role its first visit would give", async (_name, publicMetadata) => {
    const { team, listInvitations, hold } = await teamWith();
    hold(team, { id: "orginv_k", publicMetadata });

    expect(
      InvitationsBody.parse((await listInvitations("user_admin")).body).invitations,
    ).toMatchObject([{ id: "orginv_k", role: "member" }]);
  });

  it("lists an Admin invitation as Member once its inviter, still an Admin in Warden, has left the Organization", async () => {
    const { team, listInvitations, hold } = await teamWith({
      fake: { memberIds: async () => ["user_admin", "user_member"] },
    });
    // user_lead is made an Admin who has since left Clerk's Organization (the kept Admin of threat A8).
    await withTeam(team, (tx) =>
      tx
        .updateTable("team_members")
        .set({ role: "admin" })
        .where("user_id", "=", "user_lead")
        .execute(),
    );
    hold(team, { id: "orginv_k", publicMetadata: { wardenRole: "admin", invitedBy: "user_lead" } });
    hold(team, { id: "orginv_m", publicMetadata: { wardenRole: "lead", invitedBy: "user_admin" } });

    expect(
      InvitationsBody.parse((await listInvitations("user_admin")).body).invitations,
    ).toMatchObject([
      { id: "orginv_k", role: "member" },
      { id: "orginv_m", role: "lead" },
    ]);
  });

  it("answers an Admin missing from Clerk's list 403 coded no_team, and lists nothing", async () => {
    const { team, listInvitations, hold, askedPending } = await teamWith({
      fake: { memberIds: async () => ["user_lead"] },
    });
    hold(team, { id: "orginv_k" });

    expect(await listInvitations("user_admin")).toEqual({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    expect(askedPending).toEqual([]);
  });

  it("answers 502, listing nothing, when Clerk refuses its membership list", async () => {
    const { team, listInvitations, hold, askedPending } = await teamWith({
      fake: {
        memberIds: async () => {
          throw new Error("Clerk is down");
        },
      },
    });
    hold(team, { id: "orginv_k" });

    expect((await listInvitations("user_admin")).status).toBe(502);
    expect(askedPending).toEqual([]);
  });

  it("answers 502, listing nothing, when Clerk refuses", async () => {
    const { listInvitations, lines } = await teamWith({
      fake: {
        pendingInvitations: async () => {
          throw new Error("Clerk is down");
        },
      },
    });

    expect(await listInvitations("user_admin")).toEqual({
      status: 502,
      body: { error: "Clerk couldn't be reached, so no invitations were listed" },
    });
    expect(lines.some((line) => line.includes("Clerk is down"))).toBe(true);
  });

  it("answers 502 when Clerk doesn't answer in time", async () => {
    const { listInvitations } = await teamWith({
      clerkTimeoutMs: 50,
      fake: { pendingInvitations: neverAnswers },
    });

    expect((await listInvitations("user_admin")).status).toBe(502);
  });
});

describe("DELETE /api/team/invitations/:invitationId", () => {
  it("story 2: an Admin revokes one of the Team's pending invitations; Clerk is asked once, in the session's Team, naming the Admin", async () => {
    const { team, revoke, hold, revokes, statusOf, listInvitations } = await teamWith();
    hold(team, { id: "orginv_k" });

    const answer = await revoke("user_admin", "orginv_k");

    expect(answer).toEqual({ status: 204, body: null });
    expect(revokes).toEqual([
      { organizationId: team, invitationId: "orginv_k", requestingUserId: "user_admin" },
    ]);
    expect(statusOf("orginv_k")).toBe("revoked");
    expect(InvitationsBody.parse((await listInvitations("user_admin")).body)).toEqual({
      invitations: [],
    });
  });

  it("answers Team B's Admin 404 for Team A's invitation, which stays pending", async () => {
    const { team, other, revoke, hold, revokes, statusOf } = await teamWith({ otherTeam: true });
    hold(team, { id: "orginv_a" });

    expect(await revoke("user_admin", "orginv_a", other)).toEqual({
      status: 404,
      body: { error: "No such invitation" },
    });
    // The call names the session's Organization, never the invitation's.
    expect(revokes.map((each) => each.organizationId)).toEqual([other]);
    expect(statusOf("orginv_a")).toBe("pending");
  });

  it("answers 404 for an invitation no longer pending", async () => {
    const { team, revoke, hold } = await teamWith();
    hold(team, { id: "orginv_k" });
    await revoke("user_admin", "orginv_k");

    expect(await revoke("user_admin", "orginv_k")).toEqual({
      status: 404,
      body: { error: "No such invitation" },
    });
  });

  it("answers 404, without asking Clerk, for an id that can be no Clerk id", async () => {
    const { revoke, revokes } = await teamWith();

    expect((await revoke("user_admin", "orginv_k/revoke")).status).toBe(404);
    expect(revokes).toEqual([]);
  });

  it("answers 502, revoking nothing, when Clerk refuses for another reason", async () => {
    const { team, revoke, hold, statusOf, lines } = await teamWith({
      fake: {
        revokeInvitation: async () => {
          throw new Error("Clerk said no");
        },
      },
    });
    hold(team, { id: "orginv_k" });

    expect(await revoke("user_admin", "orginv_k")).toEqual({
      status: 502,
      body: { error: "Clerk couldn't be reached, so the invitation wasn't revoked" },
    });
    expect(statusOf("orginv_k")).toBe("pending");
    expect(lines.some((line) => line.includes("Clerk said no"))).toBe(true);
  });

  it("answers an Admin missing from Clerk's list 403 coded no_team, and revokes nothing", async () => {
    const { team, revoke, hold, revokes, statusOf } = await teamWith({
      fake: { memberIds: async () => ["user_lead"] },
    });
    hold(team, { id: "orginv_k" });

    expect(await revoke("user_admin", "orginv_k")).toEqual({
      status: 403,
      body: { error: "Choose a Team first", code: "no_team" },
    });
    expect(revokes).toEqual([]);
    expect(statusOf("orginv_k")).toBe("pending");
  });

  it("answers 502, revoking nothing, when Clerk refuses its membership list", async () => {
    const { team, revoke, hold, revokes, statusOf } = await teamWith({
      fake: {
        memberIds: async () => {
          throw new Error("Clerk is down");
        },
      },
    });
    hold(team, { id: "orginv_k" });

    expect((await revoke("user_admin", "orginv_k")).status).toBe(502);
    expect(revokes).toEqual([]);
    expect(statusOf("orginv_k")).toBe("pending");
  });

  it("answers 502 when Clerk doesn't answer in time", async () => {
    const { team, revoke, hold } = await teamWith({
      clerkTimeoutMs: 50,
      fake: { revokeInvitation: neverAnswers },
    });
    hold(team, { id: "orginv_k" });

    expect((await revoke("user_admin", "orginv_k")).status).toBe(502);
  });

  it("rechecks the actor under the Team's lock: an Admin demoted while their revoke waits gets 403, and nothing is revoked", async () => {
    const { team, revoke, hold, revokes, statusOf } = await teamWith();
    hold(team, { id: "orginv_k" });

    // Another change holds the Team's lock and demotes the Admin, committing only once the revoke is queued behind
    // the lock: the revoke passed requireRole as an Admin, and under the lock it's a Lead's.
    let answer!: ReturnType<typeof revoke>;
    await withTeam(team, async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${teamLockKey(team)}::text, 0))`.execute(
        tx,
      );
      await tx
        .updateTable("team_members")
        .set({ role: "lead" })
        .where("user_id", "=", "user_admin")
        .execute();
      answer = revoke("user_admin", "orginv_k");
      await queuedBehindLock(probe, teamLockKey(team), "the Team's members lock");
    });

    expect(await answer).toEqual({ status: 403, body: { error: "Your Role can't do this" } });
    expect(revokes).toEqual([]);
    expect(statusOf("orginv_k")).toBe("pending");
  });
});

describe("the invitation routes for a Lead or a Member", () => {
  it.each(["user_lead", "user_member"])(
    "answer %s 403, and Clerk's list and revoke are never called",
    async (actor) => {
      const { team, listInvitations, revoke, hold, askedPending, revokes, statusOf } =
        await teamWith();
      hold(team, { id: "orginv_k" });

      expect(await listInvitations(actor)).toEqual({
        status: 403,
        body: { error: "Your Role can't do this" },
      });
      expect(await revoke(actor, "orginv_k")).toEqual({
        status: 403,
        body: { error: "Your Role can't do this" },
      });
      expect(askedPending).toEqual([]);
      expect(revokes).toEqual([]);
      expect(statusOf("orginv_k")).toBe("pending");
    },
  );
});
