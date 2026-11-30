// Story 1 at the API: an Admin invites someone by email with a Role through POST /api/team/invitations. Clerk sends the
// invitation, carrying the Warden Role and the inviter in its publicMetadata (ADR 0008), at most INVITATIONS_PER_HOUR a
// Team. Clerk is a fake that keeps the invitations it was sent; the database is the suite's real one, each case with
// Teams of its own.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { InvitationBody, type Role } from "@warden/contracts";
import { createLogger } from "../src/log.ts";
import {
  createMembers,
  INVITATIONS_PER_HOUR,
  type ClerkInvited,
  type ClerkOrganizations,
  type ClerkInvitationRequest,
} from "../src/members.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  activeOrganization,
  DASHBOARD_ORIGIN,
  leftRow,
  minutesAgo,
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

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
});

/** An invitation Clerk already holds: its Organization and when it was made. */
type Earlier = { organizationId: string; at: Date };

type FakeClerkOptions = {
  earlier?: Earlier[];
  answer?: (request: ClerkInvitationRequest) => Promise<ClerkInvited | void>;
  invitationsSince?: ClerkOrganizations["invitationsSince"];
  memberIds?: ClerkOrganizations["memberIds"];
};

/**
 * A Clerk seam that keeps each invitation it's sent (as `earlier` were), lists them back through `invitationsSince`
 * (at most the `enough` it's asked for) after a moment's pause (so two sends at once both read before either sends,
 * unless something holds them apart), and answers each `invite` with what `answer` answers ("invited" unless it says
 * otherwise) or throws what it throws. `invitationsSince`, when given, answers in place of the list.
 *
 * Every Organization's membership list (`memberIds`, or what it answers when given) holds PEOPLE and each person who
 * `accept`ed, less each who `leave`s. `accept` takes the last invitation sent, so the membership carries its metadata,
 * as Clerk's does (`invitedRole`).
 */
function fakeClerk({
  earlier = [],
  answer = async () => {},
  invitationsSince,
  memberIds,
}: FakeClerkOptions) {
  const held = [...earlier];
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
  const clerk: ClerkOrganizations = {
    ...noClerk,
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
      }
      return answered;
    },
  };
  return { clerk, sent, askedSince, askedEnough, leave, accept };
}

const PEOPLE: [string, Role][] = [
  ["user_admin", "admin"],
  ["user_lead", "lead"],
  ["user_member", "member"],
];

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
  await seedTeam(withTeam, team, PEOPLE);
  if (otherTeam) await seedTeam(withTeam, other, PEOPLE);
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
  /** `actor`'s GET at `path`, in the Team: their first visit's join, when it's /api/me. */
  const get = async (actor: string, path: string) => {
    const token = await sessionToken(key, actor, 60, activeOrganization(team));
    const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  return { team, other, invite, get, lines, ...clerk };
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

  it.each([
    ["admin", "org:admin"],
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
  it("answers 409 when Clerk says the address is already invited or already in the Organization", async () => {
    const { invite } = await teamWith({ fake: { answer: async () => ({ kind: "already" }) } });

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 409,
      body: { error: "That address is already invited, or already in the Team" },
    });
  });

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

describe("invited again after leaving the Team (story 4)", () => {
  const joinedBy = (user_id: string, role_after: Role, actor_id: string) => ({
    user_id,
    role_before: null,
    role_after,
    change: "joined",
    actor_id,
  });

  it("a Member dropped from People as left, then invited again as a Lead, opens Warden as a Lead (#574's verifier's steps)", async () => {
    const { team, invite, get, leave, accept } = await teamWith();
    leave("user_member");
    expect((await get("user_admin", "/api/team/members")).status).toBe(200);
    expect((await stored(team)).history).toEqual([leftRow("user_member", "member")]);

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(201);
    accept("user_member");

    expect(await get("user_member", "/api/me")).toMatchObject({
      status: 200,
      body: { role: "lead" },
    });
    expect((await stored(team)).history).toEqual([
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
      history: [leftRow("user_member", "member")],
    });

    accept("user_member");
    expect(await get("user_member", "/api/me")).toMatchObject({
      status: 200,
      body: { role: "lead" },
    });
    expect((await stored(team)).history).toEqual([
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

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 403,
      body: { error: "Choose a Team first" },
    });
    expect(sent).toEqual([]);
    expect(askedSince).toEqual([]);
    expect(await stored(team)).toEqual(before);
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
