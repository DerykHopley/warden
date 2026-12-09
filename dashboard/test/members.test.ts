// The members calls (spec #561, stories 1 and 2): `sendInvitation` posts an InviteBody, `fetchInvitations` reads the
// Team's pending invitations and `revokeInvitation` revokes one, each reading every answer into the result People
// shows; the members 409s are told apart by their code. The `InTeam` writes are sent, and the `InTeam` reads asked, only
// once /api/me confirms the page's Team (#603, #599). What People shows for each is People.test.tsx's.
import {
  NO_SUCH_LAPTOP_PROFILE,
  type InvitationBody,
  type LinkedPerson,
  type PendingClaim,
  type PendingInvitation,
} from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  changeMemberLaptopProfile,
  changeMemberLaptopProfileInTeam,
  changeMemberRole,
  changeMemberRoleInTeam,
  clearPseudonymLinkInTeam,
  fetchInvitations,
  fetchInvitationsInTeam,
  fetchMembersInTeam,
  fetchPseudonymLinksInTeam,
  revokeInvitation,
  revokeInvitationInTeam,
  sendInvitation,
  sendInvitationInTeam,
} from "../src/members.ts";
import {
  authorizations,
  callsTo,
  fetchMock,
  json,
  meIn,
  noContent,
  serve,
  type Routes,
} from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;
const BODY = { emailAddress: "karen@example.com", role: "lead" } as const;
const INVITATION: InvitationBody = { id: "orginv_1", ...BODY };
const PROFILE_ID = "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11";

describe("sendInvitation", () => {
  it("posts the InviteBody with the session token, and reads a 201 that parses as invited", async () => {
    serve({ invite: () => json(201, INVITATION) });

    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "invited",
      invitation: INVITATION,
    });
    const [init] = callsTo("/api/team/invitations").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual(BODY);
  });

  it("reads a 400 with no words as refused with none", async () => {
    serve({ invite: () => json(400, {}) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "refused", error: null });
  });

  it.each<[string, number, object, string]>([
    [
      "a 403 with code no_team as not in the Team",
      403,
      { error: "Choose a Team first", code: "no_team" },
      "no-team",
    ],
    [
      "a 409 coded team_not_opened as the Team not opened",
      409,
      {
        error: "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        code: "team_not_opened",
      },
      "team-not-opened",
    ],
    [
      "a 409 with no code as already invited",
      409,
      { error: "That address is already invited" },
      "already-invited",
    ],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ invite: () => json(status, body) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind });
  });

  it("tells the 409s apart by code, not words: the Team-not-opened words coded already_invited read as already invited", async () => {
    serve({
      invite: () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "already_invited",
        }),
    });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "already-invited" });

    serve({ invite: () => json(409, { error: "Something else", code: "team_not_opened" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "team-not-opened" });
  });

  it("reads a 429 as too many, with Retry-After's seconds when it's sent and null when it isn't", async () => {
    serve({ invite: () => json(429, { error: "limit" }, { "Retry-After": "120" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "too-many-attempts",
      retryAfter: 120,
    });

    serve({ invite: () => json(429, { error: "limit" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "too-many-attempts",
      retryAfter: null,
    });
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a 201 whose body doesn't parse", () => json(201, { id: "orginv_1", role: "boss" })],
    ["a 500", () => json(500, { error: "boom" })],
  ])("reads %s as not answering", async (_, answer) => {
    serve({ invite: answer });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "not-answering" });
  });

  it("reads a 404 in the unknown profile's words as no such Laptop profile, and any other 404 as not answering (#818)", async () => {
    serve({ invite: () => json(404, { error: NO_SUCH_LAPTOP_PROFILE }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "no-such-laptop-profile" });

    serve({ invite: () => json(404, { error: "Not Found" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "not-answering" });
  });
});

describe("changeMemberLaptopProfile (#818)", () => {
  it("puts { laptopProfileId } at the person's laptop-profile path with the session token, and reads a 204 as changed", async () => {
    const sent: [string, unknown][] = [];
    serve({
      assignLaptopProfile: (userId, body) => {
        sent.push([userId, body]);
        return noContent();
      },
    });

    expect(await changeMemberLaptopProfile(getToken, "user/b", PROFILE_ID)).toEqual({
      kind: "changed",
    });
    expect(await changeMemberLaptopProfile(getToken, "user/b", null)).toEqual({ kind: "changed" });
    expect(sent).toEqual([
      ["user/b", { laptopProfileId: PROFILE_ID }],
      ["user/b", { laptopProfileId: null }],
    ]);
    const [init] = callsTo("/api/team/members/user%2Fb/laptop-profile").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "PUT",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
  });

  it.each<[string, number, object, object]>([
    [
      "a 404 No such member as no such member",
      404,
      { error: "No such member" },
      { kind: "no-such-member" },
    ],
    [
      "a 404 in the unknown profile's words as no such Laptop profile",
      404,
      { error: NO_SUCH_LAPTOP_PROFILE },
      { kind: "no-such-laptop-profile" },
    ],
    [
      "a 403 with no code as not an Admin",
      403,
      { error: "Your Role can't do this" },
      { kind: "not-admin" },
    ],
    [
      "a 403 coded no_team as not in the Team",
      403,
      { error: "Choose a Team first", code: "no_team" },
      { kind: "no-team" },
    ],
    [
      "a 409 coded team_not_opened as the Team not opened",
      409,
      {
        error: "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        code: "team_not_opened",
      },
      { kind: "team-not-opened" },
    ],
    ["a 409 with no code as not answering", 409, { error: "?" }, { kind: "not-answering" }],
    [
      "a 429 as too many, with its wait",
      429,
      { error: "limit" },
      { kind: "too-many-attempts", retryAfter: 30 },
    ],
    ["a 500 as not answering", 500, { error: "boom" }, { kind: "not-answering" }],
  ])("reads %s", async (_, status, body, result) => {
    serve({
      assignLaptopProfile: () =>
        json(status, body, status === 429 ? { "Retry-After": "30" } : undefined),
    });
    expect(await changeMemberLaptopProfile(getToken, "user_b", PROFILE_ID)).toEqual(result);
  });
});

describe("changeMemberRole's 409s, told apart by code", () => {
  // Each code read on its own is People.test.tsx's: its Role change rows for team_not_opened, last_admin and no code.
  it("reads a 409 coded last_admin as the last Admin, whatever its words", async () => {
    serve({
      changeRole: () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "last_admin",
        }),
    });
    expect(await changeMemberRole(getToken, "user_b", "lead")).toEqual({ kind: "last-admin" });
  });
});

const PENDING: PendingInvitation = {
  id: "orginv_1",
  emailAddress: "karen@example.com",
  role: "lead",
  invitedAt: "2026-11-28T09:00:00.000Z",
};

const LINKED: LinkedPerson = {
  userId: "user_b",
  linkedAt: "2026-11-29T09:00:00.000Z",
  verified: true,
};
const CLAIM: PendingClaim = {
  userId: "user_c",
  claimedAt: "2026-11-30T09:00:00.000Z",
  heldBy: "user_b",
};

describe("fetchInvitations", () => {
  it("reads a 200 that parses as the Team's pending invitations, asked with the session token", async () => {
    serve({ invitations: () => json(200, { invitations: [PENDING] }) });

    expect(await fetchInvitations(getToken)).toEqual({
      kind: "invitations",
      invitations: [PENDING],
    });
    const [init] = callsTo("/api/team/invitations").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });
  });

  it.each<[string, () => Response | Promise<Response>, object]>([
    [
      "a 409 coded team_not_opened as the Team not opened",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "team_not_opened",
        }),
      { kind: "team-not-opened" },
    ],
    [
      "a 409 without that code as not answering",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        }),
      { kind: "not-answering" },
    ],
    [
      "a 200 whose body doesn't parse as not answering",
      () => json(200, { invitations: [{ ...PENDING, role: "boss" }] }),
      { kind: "not-answering" },
    ],
  ])("reads %s", async (_, answer, result) => {
    serve({ invitations: answer });
    expect(await fetchInvitations(getToken)).toEqual(result);
  });
});

describe("revokeInvitation", () => {
  // Its 204, 404, 403, 502 and 401 are People.test.tsx's Revoke cases; its 429 and no answer are callWarden's.
  it.each<[string, () => Response | Promise<Response>, object]>([
    [
      "a 403 coded no_team as no Team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      { kind: "no-team" },
    ],
    [
      "a 409 coded team_not_opened as the Team not opened",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "team_not_opened",
        }),
      { kind: "team-not-opened" },
    ],
    [
      "a 409 without that code as not answering",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "last_admin",
        }),
      { kind: "not-answering" },
    ],
    ["a 200 as not answering", () => json(200, {}), { kind: "not-answering" }],
  ])("reads %s", async (_, answer, result) => {
    serve({ revokeInvitation: answer });
    expect(await revokeInvitation(getToken, "orginv_1")).toEqual(result);
  });
});

describe("People's writes confirm the active Team first (#603)", () => {
  const MEMBER = { userId: "user_b", role: "lead", joinedAt: "2026-11-01T09:00:00.000Z" };

  // Each write: the route that answers it, the path it's sent to, and the wrapper that sends it in the Team.
  const writes: [
    string,
    Routes,
    string,
    (getToken: () => Promise<string | null>, team: string | null) => Promise<unknown>,
    object,
  ][] = [
    [
      "changeMemberRoleInTeam",
      { changeRole: () => json(200, MEMBER) },
      "/api/team/members/user_b/role",
      (t, team) => changeMemberRoleInTeam(t, team, "user_b", "lead"),
      { kind: "changed", member: MEMBER },
    ],
    [
      "sendInvitationInTeam",
      { invite: () => json(201, INVITATION) },
      "/api/team/invitations",
      (t, team) => sendInvitationInTeam(t, team, BODY),
      { kind: "invited", invitation: INVITATION },
    ],
    [
      "revokeInvitationInTeam",
      { revokeInvitation: () => noContent() },
      "/api/team/invitations/orginv_1",
      (t, team) => revokeInvitationInTeam(t, team, "orginv_1"),
      { kind: "revoked" },
    ],
    [
      "clearPseudonymLinkInTeam",
      { clearPseudonymLink: () => noContent() },
      "/api/team/members/user_b/pseudonym",
      (t, team) => clearPseudonymLinkInTeam(t, team, "user_b"),
      { kind: "cleared" },
    ],
    [
      "changeMemberLaptopProfileInTeam",
      { assignLaptopProfile: () => noContent() },
      "/api/team/members/user_b/laptop-profile",
      (t, team) => changeMemberLaptopProfileInTeam(t, team, "user_b", PROFILE_ID),
      { kind: "changed" },
    ],
  ];

  const writesTo = (path: string) =>
    callsTo(path).filter(([, init]) => (init?.method ?? "GET") !== "GET");

  it.each(writes)(
    "%s sends the write with the token /api/me confirmed the Team with, not a later one",
    async (_, route, path, send, result) => {
      let tokens = 0;
      const freshTokens = async () => `token-${++tokens}` as string | null;
      serve({ me: meIn("org_a"), ...route });

      expect(await send(freshTokens, "org_a")).toEqual(result);
      expect(writesTo(path)).toHaveLength(1);
      expect(authorizations(path)).toEqual(["Bearer token-1"]);
    },
  );

  it.each(writes)(
    "%s sends nothing while /api/me names another Team, and counts as not answering",
    async (_, route, path, send) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        serve({ me: meIn("org_left"), ...route });
        const answer = send(getToken, "org_a");
        await vi.runAllTimersAsync();

        expect(await answer).toEqual({ kind: "not-answering" });
        expect(writesTo(path)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Every write hands the refusal back through the one writeInTeam, so two stand for them all.
  const tooManySignIns = () => json(429, {}, { "Retry-After": "30" });
  it.each<[string, string, () => Response, object]>([
    [
      "changeMemberRoleInTeam",
      "429",
      tooManySignIns,
      { kind: "too-many-sign-ins", retryAfter: 30 },
    ],
    [
      "changeMemberLaptopProfileInTeam",
      "429",
      tooManySignIns,
      { kind: "too-many-sign-ins", retryAfter: 30 },
    ],
    ["changeMemberRoleInTeam", "401", () => json(401, {}), { kind: "session-ended" }],
  ])(
    "%s hands back the Team check's refusal to /api/me's %s unchanged and sends nothing",
    async (name, _status, me, refusal) => {
      const [, route, path, send] = writes.find(([write]) => write === name)!;
      serve({ me, ...route });
      expect(await send(getToken, "org_a")).toEqual(refusal);
      expect(writesTo(path)).toHaveLength(0);
    },
  );
});

describe("People's reads confirm the active Team first (#599)", () => {
  const MEMBER = { userId: "user_b", role: "lead", joinedAt: "2026-11-01T09:00:00.000Z" };

  // Each read: the route that answers it, the path it's asked at, and the wrapper that asks it in the Team.
  const reads: [
    string,
    Routes,
    string,
    (getToken: () => Promise<string | null>, team: string | null) => Promise<unknown>,
    object,
  ][] = [
    [
      "fetchMembersInTeam",
      { members: () => json(200, { members: [MEMBER] }) },
      "/api/team/members",
      fetchMembersInTeam,
      // A body with no `notOpened` (a server older than #634) reads as none.
      { kind: "members", members: [MEMBER], notOpened: [] },
    ],
    [
      "fetchInvitationsInTeam",
      { invitations: () => json(200, { invitations: [PENDING] }) },
      "/api/team/invitations",
      fetchInvitationsInTeam,
      { kind: "invitations", invitations: [PENDING] },
    ],
    [
      "fetchPseudonymLinksInTeam",
      { pseudonymLinks: () => json(200, { links: [LINKED], claims: [CLAIM] }) },
      "/api/team/pseudonym-links",
      fetchPseudonymLinksInTeam,
      { kind: "links", links: [LINKED], claims: [CLAIM] },
    ],
  ];

  it.each(reads)(
    "%s reads with the token /api/me confirmed the Team with, not a later one",
    async (_, route, path, read, result) => {
      let tokens = 0;
      const freshTokens = async () => `token-${++tokens}` as string | null;
      serve({ me: meIn("org_a"), ...route });

      expect(await read(freshTokens, "org_a")).toEqual(result);
      expect(authorizations(path)).toEqual(["Bearer token-1"]);
    },
  );

  it.each(reads)(
    "%s reads nothing while /api/me names another Team, and counts as not answering",
    async (_, route, path, read) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        serve({ me: meIn("org_left"), ...route });
        const answer = read(getToken, "org_a");
        await vi.runAllTimersAsync();

        expect(await answer).toEqual({ kind: "not-answering" });
        expect(callsTo(path)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
