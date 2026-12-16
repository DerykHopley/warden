import { ClerkAPIResponseError } from "@clerk/backend/errors";
import { describe, expect, it } from "vitest";
import {
  clerkDiscordToken,
  clerkOrganizations,
  clerkSenderEmails,
  clerkTeamOrganizations,
  type DiscordTokenApi,
  type OrganizationApi,
  type SenderEmailApi,
  type TeamOrganizationApi,
} from "./clerk-organizations.ts";
import type { ClerkInvitationRequest } from "./members.ts";
import { ClerkRefusedName } from "./team-creation.ts";

const change = { organizationId: "org_1", userId: "user_1", role: "org:member" } as const;

const refusal = (status: number, code = "some_error") =>
  new ClerkAPIResponseError("Clerk refused", {
    data: [{ code, message: "refused", long_message: "Clerk refused" }],
    status,
  });

/** An `OrganizationApi` whose every call fails the test, with `calls` standing in for the ones a case makes. */
function api(calls: Partial<OrganizationApi>): OrganizationApi {
  const unexpected = () => Promise.reject(new Error("a call this case doesn't expect"));
  return {
    updateOrganizationMembership: unexpected,
    createOrganizationInvitation: unexpected,
    getOrganizationInvitationList: unexpected,
    getOrganizationMembershipList: unexpected,
    revokeOrganizationInvitation: unexpected,
    ...calls,
  };
}

const failingWith = (status: number) =>
  api({
    updateOrganizationMembership: async () => {
      throw refusal(status);
    },
  });

describe("clerkOrganizations", () => {
  it("passes the change to Clerk's updateOrganizationMembership and answers set", async () => {
    const sent: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        updateOrganizationMembership: async (params) => {
          sent.push(params);
          return {};
        },
      }),
    );

    expect(await seam.setMembershipRole(change)).toBe("set");
    expect(sent).toEqual([change]);
  });

  it("answers not_a_member when Clerk has no such membership (404)", async () => {
    expect(await clerkOrganizations(failingWith(404)).setMembershipRole(change)).toBe(
      "not_a_member",
    );
  });

  it.each([422])("throws Clerk's %i", async (status) => {
    await expect(clerkOrganizations(failingWith(status)).setMembershipRole(change)).rejects.toThrow(
      ClerkAPIResponseError,
    );
  });
});

describe("clerkOrganizations' invite", () => {
  const request: ClerkInvitationRequest = {
    organizationId: "org_1",
    emailAddress: "new@acme.test",
    role: "org:member",
    inviterUserId: "user_admin",
    publicMetadata: { wardenRole: "lead", invitedBy: "user_admin" },
    redirectUrl: "https://warden.example",
  };

  it("passes the invitation, publicMetadata included, to createOrganizationInvitation and answers its id", async () => {
    const sent: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        createOrganizationInvitation: async (params) => {
          sent.push(params);
          return { id: "orginv_1" };
        },
      }),
    );

    expect(await seam.invite(request)).toEqual({ kind: "invited", id: "orginv_1" });
    expect(sent).toEqual([request]);
  });

  // Clerk's codes, both 400s: https://clerk.com/docs/guides/development/errors/backend-api (#634).
  it.each([
    ["organization_invitation_not_unique", "already_invited"],
    ["already_a_member_in_organization", "already_member"],
  ])("answers %s as %s", async (code, kind) => {
    const seam = clerkOrganizations(
      api({
        createOrganizationInvitation: async () => {
          throw refusal(400, code);
        },
      }),
    );

    expect(await seam.invite(request)).toEqual({ kind });
  });

  it("throws any other refusal", async () => {
    const seam = clerkOrganizations(
      api({
        createOrganizationInvitation: async () => {
          throw refusal(429, "organization_invitation_rate_limit_exceeded");
        },
      }),
    );

    await expect(seam.invite(request)).rejects.toThrow(ClerkAPIResponseError);
  });
});

describe("clerkOrganizations' invitationsSince", () => {
  const since = new Date("2026-11-30T12:00:00Z");
  const at = (iso: string) => ({
    id: "orginv_1",
    emailAddress: "new@acme.test",
    createdAt: Date.parse(iso),
    publicMetadata: null,
  });

  it("asks for every status, and answers when each invitation since then was made", async () => {
    const asked: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async (params) => {
          asked.push(params);
          return {
            data: [
              at("2026-11-30T12:40:00Z"),
              at("2026-11-30T12:00:00Z"),
              at("2026-11-30T11:59:59Z"),
            ],
            totalCount: 3,
          };
        },
      }),
    );

    expect(await seam.invitationsSince("org_1", since, 20)).toEqual([
      new Date("2026-11-30T12:40:00Z"),
      new Date("2026-11-30T12:00:00Z"),
    ]);
    expect(asked).toEqual([{ organizationId: "org_1", limit: 500, offset: 0 }]);
  });

  it("finds each one since then wherever Clerk lists it, oldest first here, reading every page", async () => {
    const offsets: number[] = [];
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async ({ offset = 0 }) => {
          offsets.push(offset);
          const data =
            offset === 0
              ? Array.from({ length: 500 }, () => at("2026-11-30T09:00:00Z"))
              : [
                  at("2026-11-30T11:00:00Z"),
                  at("2026-11-30T12:10:00Z"),
                  at("2026-11-30T12:30:00Z"),
                ];
          return { data, totalCount: 503 };
        },
      }),
    );

    expect(await seam.invitationsSince("org_1", since, 20)).toEqual([
      new Date("2026-11-30T12:10:00Z"),
      new Date("2026-11-30T12:30:00Z"),
    ]);
    expect(offsets).toEqual([0, 500]);
  });

  it("stops reading once it has found `enough`, however many pages are left", async () => {
    const offsets: number[] = [];
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async ({ offset = 0 }) => {
          offsets.push(offset);
          return {
            data: Array.from({ length: 500 }, () => at("2026-11-30T12:30:00Z")),
            totalCount: 5000,
          };
        },
      }),
    );

    expect(await seam.invitationsSince("org_1", since, 20)).toHaveLength(20);
    expect(offsets).toEqual([0]);
  });
});

describe("clerkOrganizations' pendingInvitations", () => {
  const invitation = (id: string, publicMetadata: Record<string, unknown> | null = {}) => ({
    id,
    emailAddress: `${id}@acme.test`,
    createdAt: Date.parse("2026-11-30T12:00:00Z"),
    publicMetadata,
  });

  it("asks for that Organization's pending invitations only, every page, and answers each as Clerk holds it", async () => {
    const asked: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async (params) => {
          asked.push(params);
          const data =
            params.offset === 0
              ? Array.from({ length: 500 }, (_, i) => invitation(`inv_${i}`))
              : [invitation("inv_500", { wardenRole: "lead", invitedBy: "user_admin" })];
          return { data, totalCount: 501 };
        },
      }),
    );

    const pending = await seam.pendingInvitations("org_b");

    expect(pending).toHaveLength(501);
    expect(pending.at(-1)).toEqual({
      id: "inv_500",
      emailAddress: "inv_500@acme.test",
      invitedAt: new Date("2026-11-30T12:00:00Z"),
      publicMetadata: { wardenRole: "lead", invitedBy: "user_admin" },
    });
    expect(asked).toEqual([
      { organizationId: "org_b", status: ["pending"], limit: 500, offset: 0 },
      { organizationId: "org_b", status: ["pending"], limit: 500, offset: 500 },
    ]);
  });

  it("answers no metadata for an invitation with none", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async () => ({
          data: [invitation("inv_1", null)],
          totalCount: 1,
        }),
      }),
    );

    expect((await seam.pendingInvitations("org_b"))[0]!.publicMetadata).toEqual({});
  });

  it("throws when Clerk refuses", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationInvitationList: async () => {
          throw refusal(500);
        },
      }),
    );

    await expect(seam.pendingInvitations("org_b")).rejects.toThrow(ClerkAPIResponseError);
  });
});

describe("clerkOrganizations' revokeInvitation", () => {
  const failingWith = (status: number, code?: string) =>
    clerkOrganizations(
      api({
        revokeOrganizationInvitation: async () => {
          throw refusal(status, code);
        },
      }),
    );

  it("asks Clerk to revoke that invitation in that Organization, naming the requesting user, and answers revoked", async () => {
    const sent: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        revokeOrganizationInvitation: async (params) => {
          sent.push(params);
          return {};
        },
      }),
    );

    expect(await seam.revokeInvitation("org_b", "inv_1", "user_admin")).toBe("revoked");
    expect(sent).toEqual([
      { organizationId: "org_b", invitationId: "inv_1", requestingUserId: "user_admin" },
    ]);
  });

  it.each([
    ["an id it doesn't hold in that Organization", 404, "resource_not_found"],
    ["one no longer pending", 404, "organization_invitation_not_pending"],
    ["one accepted", 400, "organization_invitation_already_accepted"],
    ["one revoked", 400, "organization_invitation_revoked_code"],
  ])("answers no_such_invitation for %s", async (_name, status, code) => {
    expect(await failingWith(status, code).revokeInvitation("org_b", "inv_1", "user_admin")).toBe(
      "no_such_invitation",
    );
  });

  it.each([[422, "form_param_missing"]])("throws Clerk's %i", async (status, code) => {
    await expect(
      failingWith(status, code).revokeInvitation("org_b", "inv_1", "user_admin"),
    ).rejects.toThrow(ClerkAPIResponseError);
  });
});

describe("clerkOrganizations' memberIds", () => {
  const membership = (userId: string) => ({ publicMetadata: null, publicUserData: { userId } });

  it("asks for that Organization's whole list, every page, and answers each member's user id", async () => {
    const asked: unknown[] = [];
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async (params) => {
          asked.push(params);
          const data =
            params.offset === 0
              ? Array.from({ length: 500 }, (_, i) => membership(`user_${i}`))
              : [membership("user_500"), membership("user_501")];
          return { data, totalCount: 502 };
        },
      }),
    );

    const ids = await seam.memberIds("org_b");

    expect(ids).toHaveLength(502);
    expect(ids.slice(0, 2)).toEqual(["user_0", "user_1"]);
    expect(ids.slice(-2)).toEqual(["user_500", "user_501"]);
    expect(asked).toEqual([
      { organizationId: "org_b", limit: 500, offset: 0 },
      { organizationId: "org_b", limit: 500, offset: 500 },
    ]);
  });

  it("leaves out a membership with no user data", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async () => ({
          data: [membership("user_1"), { publicMetadata: null, publicUserData: null }],
          totalCount: 2,
        }),
      }),
    );

    expect(await seam.memberIds("org_b")).toEqual(["user_1"]);
  });

  it("throws when Clerk refuses", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async () => {
          throw refusal(500);
        },
      }),
    );

    await expect(seam.memberIds("org_b")).rejects.toThrow(ClerkAPIResponseError);
  });
});

describe("clerkOrganizations' invitedRole", () => {
  it("asks for that person's membership in that Organization only, and answers its publicMetadata", async () => {
    const asked: unknown[] = [];
    const metadata = { wardenRole: "lead", invitedBy: "user_admin" };
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async (params) => {
          asked.push(params);
          return { data: [{ publicMetadata: metadata }], totalCount: 1 };
        },
      }),
    );

    expect(await seam.invitedRole("org_b", "user_1")).toEqual(metadata);
    expect(asked).toEqual([{ organizationId: "org_b", userId: ["user_1"] }]);
  });

  it("answers null when Clerk has no such membership", async () => {
    const seam = clerkOrganizations(
      api({ getOrganizationMembershipList: async () => ({ data: [], totalCount: 0 }) }),
    );

    expect(await seam.invitedRole("org_b", "user_1")).toBeNull();
  });

  it("answers no metadata, not null, for a membership with none, so it still counts as one", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async () => ({
          data: [{ publicMetadata: null }],
          totalCount: 1,
        }),
      }),
    );

    expect(await seam.invitedRole("org_b", "user_1")).toEqual({});
  });

  it("throws when Clerk refuses", async () => {
    const seam = clerkOrganizations(
      api({
        getOrganizationMembershipList: async () => {
          throw refusal(500);
        },
      }),
    );

    await expect(seam.invitedRole("org_b", "user_1")).rejects.toThrow(ClerkAPIResponseError);
  });
});

describe("clerkTeamOrganizations (spec #845)", () => {
  /** A `TeamOrganizationApi` that keeps each call's arguments, and answers or throws as a case sets. */
  function teamApi(calls: Partial<TeamOrganizationApi> = {}) {
    const sent: { create: unknown[] } = { create: [] };
    const api: TeamOrganizationApi = {
      createOrganization: async (params) => {
        sent.create.push(params);
        return calls.createOrganization ? calls.createOrganization(params) : { id: "org_new" };
      },
      deleteOrganization: async (id) => calls.deleteOrganization?.(id),
    };
    return { api, sent };
  }

  it("calls createOrganization with the name and createdBy, and answers its id", async () => {
    const { api, sent } = teamApi();

    expect(await clerkTeamOrganizations(api).create("Acme", "user_1")).toEqual({ id: "org_new" });
    expect(sent.create).toEqual([{ name: "Acme", createdBy: "user_1" }]);
  });

  it.each([400, 422])("throws ClerkRefusedName for Clerk's %i", async (status) => {
    const { api } = teamApi({
      createOrganization: async () => {
        throw refusal(status);
      },
    });

    await expect(clerkTeamOrganizations(api).create("Acme", "user_1")).rejects.toThrow(
      ClerkRefusedName,
    );
  });

  it("carries Clerk's status and error code on ClerkRefusedName, for the route's log line", async () => {
    const { api } = teamApi({
      createOrganization: async () => {
        throw refusal(422, "form_param_format_invalid");
      },
    });

    await expect(clerkTeamOrganizations(api).create("Acme", "user_1")).rejects.toMatchObject({
      status: 422,
      clerkCode: "form_param_format_invalid",
    });
  });

  // A wrong secret key (401), Organizations turned off (403) or Clerk's rate limit (429) isn't the person's name at
  // fault; 500 is the first status past the 4xx a name refusal can be.
  it.each([401, 403, 429, 500])(
    "throws Clerk's %i as it came, for the route to read as Clerk unreachable",
    async (status) => {
      const { api } = teamApi({
        createOrganization: async () => {
          throw refusal(status);
        },
      });

      await expect(clerkTeamOrganizations(api).create("Acme", "user_1")).rejects.toThrow(
        ClerkAPIResponseError,
      );
    },
  );
});

describe("clerkDiscordToken (spec #845, #855)", () => {
  /** A `DiscordTokenApi` answering `data` (or throwing `error`), keeping what each call asked for. */
  function tokenApi(answer: { data: { token: string; scopes?: string[] }[] } | { error: Error }) {
    const asked: [string, string][] = [];
    const api: DiscordTokenApi = {
      getUserOauthAccessToken: async (userId, provider) => {
        asked.push([userId, provider]);
        if ("error" in answer) throw answer.error;
        return answer;
      },
    };
    return { api, asked };
  }

  it("asks for that person's discord token, and answers the first with its scopes", async () => {
    const { api, asked } = tokenApi({
      data: [
        { token: "tok_first", scopes: ["identify", "guilds"] },
        { token: "tok_second", scopes: ["identify"] },
      ],
    });

    expect(await clerkDiscordToken(api).read("user_1")).toEqual({
      kind: "token",
      token: "tok_first",
      scopes: ["identify", "guilds"],
    });
    expect(asked).toEqual([["user_1", "discord"]]);
  });

  it("answers the token with scopes undefined when Clerk lists none", async () => {
    const { api } = tokenApi({ data: [{ token: "tok_first" }] });

    const read = await clerkDiscordToken(api).read("user_1");

    expect(read).toEqual({ kind: "token", token: "tok_first", scopes: undefined });
    expect(read).toHaveProperty("scopes", undefined);
  });

  it("answers the token with scopes undefined when Clerk's scopes aren't a list (null)", async () => {
    const { api } = tokenApi({
      data: [{ token: "tok_first", scopes: null as unknown as string[] }],
    });

    expect(await clerkDiscordToken(api).read("user_1")).toEqual({
      kind: "token",
      token: "tok_first",
      scopes: undefined,
    });
  });

  it("answers none when Clerk holds no Discord token for them", async () => {
    const { api } = tokenApi({ data: [] });

    expect(await clerkDiscordToken(api).read("user_1")).toEqual({ kind: "none" });
  });

  it("answers none for Clerk's 404, a user it doesn't hold", async () => {
    const { api } = tokenApi({ error: refusal(404, "resource_not_found") });

    expect(await clerkDiscordToken(api).read("user_1")).toEqual({ kind: "none" });
  });

  it("throws Clerk's 500 as it came", async () => {
    const error = refusal(500, "internal_clerk_error");
    const { api } = tokenApi({ error });

    await expect(clerkDiscordToken(api).read("user_1")).rejects.toBe(error);
  });
});

describe("clerkSenderEmails (#1712)", () => {
  /** A Clerk user as the list answers it: its email addresses, and which one is primary. */
  const user = (id: string, emails: string[], primary: number | null = 0) => ({
    id,
    primaryEmailAddressId: primary === null ? null : `idn_${id}_${primary}`,
    emailAddresses: emails.map((emailAddress, i) => ({ id: `idn_${id}_${i}`, emailAddress })),
  });

  /** A fake of `users.getUserListWithoutCount`, answering the users `held` names among those asked for. */
  function userApi(held: ReturnType<typeof user>[]) {
    const asked: { userId?: string[]; limit?: number }[] = [];
    const api: SenderEmailApi = {
      getUserListWithoutCount: async (params) => {
        asked.push(params);
        return { data: held.filter((u) => params.userId?.includes(u.id)) };
      },
    };
    return { api, asked };
  }

  it("answers each sender's primary email, asking for exactly those ids", async () => {
    const { api, asked } = userApi([
      user("user_a", ["old@example.com", "a@example.com"], 1),
      user("user_b", ["b@example.com"]),
    ]);

    const emails = await clerkSenderEmails(api).emailsOf(["user_a", "user_b"]);

    expect(emails).toEqual(
      new Map([
        ["user_a", "a@example.com"],
        ["user_b", "b@example.com"],
      ]),
    );
    expect(asked).toEqual([{ userId: ["user_a", "user_b"], limit: 2 }]);
  });

  it("leaves out a sender Clerk no longer holds, or one with no primary email", async () => {
    const { api } = userApi([user("user_b", ["b@example.com"], null)]);

    expect(await clerkSenderEmails(api).emailsOf(["user_a", "user_b"])).toEqual(new Map());
  });

  it("asks at most 100 ids at a time, as Clerk takes", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `user_${i}`);
    const { api, asked } = userApi(ids.map((id) => user(id, [`${id}@example.com`])));

    const emails = await clerkSenderEmails(api).emailsOf(ids);

    expect(asked.map((params) => params.userId?.length)).toEqual([100, 50]);
    expect(emails.size).toBe(150);
  });

  it("asks Clerk nothing for no senders", async () => {
    const { api, asked } = userApi([]);

    expect(await clerkSenderEmails(api).emailsOf([])).toEqual(new Map());
    expect(asked).toEqual([]);
  });

  it("throws Clerk's refusal as it came", async () => {
    const error = refusal(500, "internal_clerk_error");
    const api: SenderEmailApi = {
      getUserListWithoutCount: () => Promise.reject(error),
    };

    await expect(clerkSenderEmails(api).emailsOf(["user_a"])).rejects.toBe(error);
  });
});
