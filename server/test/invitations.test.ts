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
  type InvitationRequest,
} from "../src/members.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  activeOrganization,
  DASHBOARD_ORIGIN,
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

/**
 * A Clerk seam that keeps each invitation it's sent (as `earlier` were), lists them back through `invitationsSince`
 * after a moment's pause (so two sends at once both read before either sends, unless something holds them apart), and
 * answers each `invite` with what `answer` answers ("invited" unless it says otherwise) or throws what it throws.
 */
function fakeClerk({
  earlier = [],
  answer = async () => {},
}: {
  earlier?: Earlier[];
  answer?: (request: InvitationRequest) => Promise<ClerkInvited | void>;
} = {}) {
  const held = [...earlier];
  const sent: InvitationRequest[] = [];
  const askedSince: string[] = [];
  const clerk: ClerkOrganizations = {
    ...noClerk,
    invitationsSince: async (organizationId, since) => {
      askedSince.push(organizationId);
      // Read before the pause, as Clerk answers what it held when asked.
      const found = held
        .filter((each) => each.organizationId === organizationId && each.at >= since)
        .map((each) => each.at);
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
  return { clerk, sent, askedSince };
}

const PEOPLE: [string, Role][] = [
  ["user_admin", "admin"],
  ["user_lead", "lead"],
  ["user_member", "member"],
];

/** A new Team with an Admin, a Lead and a Member, and an app over it with `clerk` as its Clerk seam. */
async function teamWith(clerk = fakeClerk(), options: { clerkTimeoutMs?: number } = {}) {
  const team = `org_${randomUUID()}`;
  await seedTeam(withTeam, team, PEOPLE);
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk.clerk,
    clerkTimeoutMs: options.clerkTimeoutMs,
  });
  /** `body` is sent as JSON, from `origin` when given. */
  const invite = async (actor: string, body: unknown, origin?: string) => {
    const token = await sessionToken(key, actor, 60, activeOrganization(team));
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
  return { team, invite, lines, ...clerk };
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

    await invite("user_admin", LEAD_INVITE, DASHBOARD_ORIGIN);
    await invite(
      "user_admin",
      { ...LEAD_INVITE, emailAddress: "other@acme.test" },
      "https://evil.test",
    );

    expect(sent.map((each) => each.redirectUrl)).toEqual([DASHBOARD_ORIGIN, undefined]);
  });
});

describe("the hourly invitation limit", () => {
  it(`answers the next past ${INVITATIONS_PER_HOUR} in the last hour 429 with Retry-After, and sends nothing; another Team's don't count`, async () => {
    const other = `org_${randomUUID()}`;
    const team = `org_${randomUUID()}`;
    // Made 59 minutes ago down to 40: the oldest ages out of the hour in about a minute.
    const earlier: Earlier[] = [
      ...Array.from({ length: INVITATIONS_PER_HOUR }, (_, i) => ({
        organizationId: team,
        at: minutesAgo(59 - i),
      })),
      { organizationId: team, at: minutesAgo(61) },
    ];
    const clerk = fakeClerk({ earlier });
    await seedTeam(withTeam, team, PEOPLE);
    const { app } = testApp({ publicPem, withTeam, clerkOrganizations: clerk.clerk });
    const send = async (teamId: string) => {
      const token = await sessionToken(key, "user_admin", 60, activeOrganization(teamId));
      return app.request("/api/team/invitations", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(LEAD_INVITE),
      });
    };

    const limited = await send(team);

    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({
      error: `A Team sends at most ${INVITATIONS_PER_HOUR} invitations an hour`,
    });
    const retryAfter = Number(limited.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(clerk.sent).toEqual([]);

    // Another Team's Admin, with none of its own in the hour, still sends.
    await seedTeam(withTeam, other, PEOPLE);
    expect((await send(other)).status).toBe(201);
    expect(clerk.sent.map((each) => each.organizationId)).toEqual([other]);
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
    const { invite } = await teamWith(fakeClerk({ answer: async () => ({ kind: "already" }) }));

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 409,
      body: { error: "That address is already invited, or already in the Team" },
    });
  });

  it("answers 502 when Clerk refuses for any other reason, and logs Clerk's error", async () => {
    const { invite, lines } = await teamWith(
      fakeClerk({
        answer: async () => {
          throw new Error("Clerk said no");
        },
      }),
    );

    expect(await invite("user_admin", LEAD_INVITE)).toMatchObject({
      status: 502,
      body: { error: "Clerk didn't send the invitation" },
    });
    expect(lines.some((line) => line.includes("Clerk said no"))).toBe(true);
  });

  it("answers 502 when Clerk can't list the Team's invitations, and sends nothing", async () => {
    const clerk = fakeClerk();
    clerk.clerk.invitationsSince = async () => {
      throw new Error("Clerk is down");
    };
    const { invite, sent } = await teamWith(clerk);

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(502);
    expect(sent).toEqual([]);
  });

  it("answers 502 when Clerk doesn't answer in time", async () => {
    const { invite } = await teamWith(fakeClerk({ answer: () => new Promise(() => {}) }), {
      clerkTimeoutMs: 50,
    });

    expect((await invite("user_admin", LEAD_INVITE)).status).toBe(502);
  });
});

describe("Members.invite", () => {
  it("answers not_admin, sending nothing, when the actor isn't an Admin under the Team's lock", async () => {
    const team = `org_${randomUUID()}`;
    await seedTeam(withTeam, team, PEOPLE);
    const clerk = fakeClerk();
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
