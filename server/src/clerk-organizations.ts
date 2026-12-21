// The production Clerk seam: Clerk's Backend API sets a person's Clerk role in an Organization (ADR 0008), sends,
// lists and revokes its invitations, holds the Role an invitation carried, and lists who is in each Organization. Team
// creation creates an Organization, and deletes one it couldn't write a Team for (spec #845). Deleting a Team deletes its
// Organization, and deleting an account the Clerk user (#1725).
import { isClerkAPIResponseError } from "@clerk/backend/errors";
import type { ClerkDeletion } from "./deletion.ts";
import type { SenderEmails } from "./feedback.ts";
import type {
  ClerkInvitationRequest,
  ClerkInvited,
  ClerkOrganizations,
  ClerkPendingInvitation,
  MembershipRoleChange,
} from "./members.ts";
import { ClerkRefusedName, type ClerkTeamOrganizations } from "./team-creation.ts";

/** The calls Warden makes, as `createClerkClient(...).organizations` has them. */
export type OrganizationApi = {
  updateOrganizationMembership(params: MembershipRoleChange): Promise<unknown>;
  createOrganizationInvitation(params: ClerkInvitationRequest): Promise<{ id: string }>;
  getOrganizationInvitationList(params: {
    organizationId: string;
    status?: "pending"[];
    limit?: number;
    offset?: number;
  }): Promise<{
    data: {
      id: string;
      emailAddress: string;
      createdAt: number;
      publicMetadata: Record<string, unknown> | null;
    }[];
    totalCount: number;
  }>;
  revokeOrganizationInvitation(params: {
    organizationId: string;
    invitationId: string;
    requestingUserId: string;
  }): Promise<unknown>;
  getOrganizationMembershipList(params: {
    organizationId: string;
    userId?: string[];
    limit?: number;
    offset?: number;
  }): Promise<{
    data: {
      publicMetadata: Record<string, unknown> | null;
      publicUserData?: { userId: string } | null;
    }[];
    totalCount: number;
  }>;
};

/**
 * Clerk's codes for an address it won't invite again, by what Warden answers: a pending invitation to it, or a member
 * already (#634). https://clerk.com/docs/guides/development/errors/backend-api
 */
const ALREADY_CODES = new Map<string, Exclude<ClerkInvited, { kind: "invited" }>["kind"]>([
  ["organization_invitation_not_unique", "already_invited"],
  ["already_a_member_in_organization", "already_member"],
]);

/**
 * Clerk's codes for an invitation it won't revoke as it's no longer pending: not pending (its 404), already accepted,
 * or already revoked (its 400s). https://clerk.com/docs/guides/development/errors/backend-api
 */
const NOT_PENDING_CODES = new Set([
  "organization_invitation_not_pending",
  "organization_invitation_already_accepted",
  "organization_invitation_revoked_code",
]);

/** Clerk's invitation and membership lists, a page at a time: the most their `limit` takes, so a Team's whole list is
 * few calls. */
const PAGE_SIZE = 500;

/**
 * Answers `not_a_member` when Clerk has no such membership (its 404: the person left the Organization, or it's gone),
 * `already_invited` or `already_member` when an address can't be invited again, and throws any other refusal.
 */
export function clerkOrganizations(api: OrganizationApi): ClerkOrganizations {
  return {
    setMembershipRole: async (change) => {
      try {
        await api.updateOrganizationMembership(change);
        return "set";
      } catch (error) {
        if (isClerkAPIResponseError(error) && error.status === 404) return "not_a_member";
        throw error;
      }
    },

    invite: async (request) => {
      try {
        const invitation = await api.createOrganizationInvitation(request);
        return { kind: "invited", id: invitation.id };
      } catch (error) {
        if (isClerkAPIResponseError(error)) {
          const kind = error.errors.map((e) => ALREADY_CODES.get(e.code)).find(Boolean);
          if (kind !== undefined) return { kind };
        }
        throw error;
      }
    },

    // Every status counts (pending, accepted, revoked, expired): a revoked invitation was still sent. Clerk's list
    // takes no order and its docs promise none, so every page is read and filtered by time, until `enough` are found.
    invitationsSince: async (organizationId, since, enough) => {
      const found: Date[] = [];
      const pages = everyPage((page) =>
        api.getOrganizationInvitationList({ organizationId, ...page }),
      );
      for await (const invitation of pages) {
        if (invitation.createdAt < since.getTime()) continue;
        found.push(new Date(invitation.createdAt));
        if (found.length >= enough) break;
      }
      return found;
    },

    pendingInvitations: async (organizationId) => {
      const found: ClerkPendingInvitation[] = [];
      const pages = everyPage((page) =>
        api.getOrganizationInvitationList({ organizationId, status: ["pending"], ...page }),
      );
      for await (const invitation of pages) {
        found.push({
          id: invitation.id,
          emailAddress: invitation.emailAddress,
          invitedAt: new Date(invitation.createdAt),
          publicMetadata: invitation.publicMetadata ?? {},
        });
      }
      return found;
    },

    // The call always names the session's Organization, so another Organization's invitation id is Clerk's 404 too.
    revokeInvitation: async (organizationId, invitationId, requestingUserId) => {
      try {
        await api.revokeOrganizationInvitation({ organizationId, invitationId, requestingUserId });
        return "revoked";
      } catch (error) {
        if (
          isClerkAPIResponseError(error) &&
          (error.status === 404 || error.errors.some((e) => NOT_PENDING_CODES.has(e.code)))
        ) {
          return "no_such_invitation";
        }
        throw error;
      }
    },

    // A membership with no user data names nobody, so it's left out.
    memberIds: async (organizationId) => {
      const ids: string[] = [];
      const pages = everyPage((page) =>
        api.getOrganizationMembershipList({ organizationId, ...page }),
      );
      for await (const membership of pages) {
        const userId = membership.publicUserData?.userId;
        if (userId !== undefined) ids.push(userId);
      }
      return ids;
    },

    // An accepted invitation's publicMetadata becomes the membership's, which only the Backend API can set. A
    // membership without any is still one, so it answers `{}`, and null only when there's none.
    invitedRole: async (organizationId, userId) => {
      const memberships = await api.getOrganizationMembershipList({
        organizationId,
        userId: [userId],
      });
      const membership = memberships.data[0];
      return membership === undefined ? null : (membership.publicMetadata ?? {});
    },
  };
}

/** The calls Team creation makes (spec #845), as `createClerkClient(...).organizations` has them. */
export type TeamOrganizationApi = {
  createOrganization(params: { name: string; createdBy: string }): Promise<{ id: string }>;
  deleteOrganization(organizationId: string): Promise<unknown>;
};

/**
 * Clerk's answers to a create that are Warden's setup at fault, not the name: a wrong secret key (401), or Organizations
 * turned off or a creation limit reached (403). With 429, they throw as they came, read as Clerk not answering.
 */
const NOT_THE_NAME = new Set([401, 403, 429]);

/**
 * Creates and deletes the Organization a new Team is. Clerk refusing the name (any other 4xx) throws ClerkRefusedName,
 * with Clerk's status and error code; any other refusal throws as it came, which the route reads as Clerk not answering.
 */
export function clerkTeamOrganizations(api: TeamOrganizationApi): ClerkTeamOrganizations {
  return {
    create: async (name, createdBy) => {
      try {
        const { id } = await api.createOrganization({ name, createdBy });
        return { id };
      } catch (error) {
        if (
          isClerkAPIResponseError(error) &&
          error.status >= 400 &&
          error.status < 500 &&
          !NOT_THE_NAME.has(error.status)
        ) {
          throw new ClerkRefusedName(error.status, error.errors[0]?.code, error);
        }
        throw error;
      }
    },
    delete: async (id) => {
      await api.deleteOrganization(id);
    },
  };
}

/**
 * The call the Discord check makes (spec #845, #855), as `createClerkClient(...).users` has it. The installed SDK adds
 * the `oauth_` prefix to the provider itself (the prefixed form is deprecated), and asks
 * `GET /v1/users/<userId>/oauth_access_tokens/oauth_discord`.
 */
export type DiscordTokenApi = {
  getUserOauthAccessToken(
    userId: string,
    provider: "discord",
  ): Promise<{ data: { token: string; scopes?: string[] | undefined }[] }>;
};

/** The Discord token Clerk keeps for a person's Discord sign-in, with its scopes as Clerk lists them (maybe none). */
export type ClerkDiscordToken =
  { kind: "token"; token: string; scopes: string[] | undefined } | { kind: "none" };

/** Reads a person's Discord token from Clerk. */
export type DiscordTokens = { read(userId: string): Promise<ClerkDiscordToken> };

/**
 * A person's Discord token from Clerk: the first Clerk lists, or `none` when it lists none or holds no such user (its
 * 404). Any other refusal throws as it came. It keeps nothing and logs nothing.
 */
export function clerkDiscordToken(api: DiscordTokenApi): DiscordTokens {
  return {
    read: async (userId) => {
      let tokens;
      try {
        tokens = await api.getUserOauthAccessToken(userId, "discord");
      } catch (error) {
        if (isClerkAPIResponseError(error) && error.status === 404) return { kind: "none" };
        throw error;
      }
      const first = tokens.data[0];
      if (first === undefined) return { kind: "none" };
      // Clerk's JSON may hold `null` where the SDK's type says absent, so anything but a list is "none listed".
      return {
        kind: "token",
        token: first.token,
        scopes: Array.isArray(first.scopes) ? first.scopes : undefined,
      };
    },
  };
}

/**
 * The call the Feedback list makes (#1712), as `createClerkClient(...).users` has it in @clerk/backend 3.32.0: one
 * `GET /users` filtered to these ids (Clerk takes up to 100), with no count request beside it as `getUserList` makes.
 */
export type SenderEmailApi = {
  getUserListWithoutCount(params: { userId?: string[]; limit?: number }): Promise<{
    data: {
      id: string;
      primaryEmailAddressId: string | null;
      emailAddresses: { id: string; emailAddress: string }[];
    }[];
  }>;
};

/** Clerk takes up to 100 user ids in one list call. */
const USER_IDS_PER_CALL = 100;

/**
 * Feedback senders' primary emails from Clerk, as the SDK's `User.primaryEmailAddress` finds it: the address whose id
 * is `primaryEmailAddressId`. A sender Clerk no longer holds, or one with no primary email, is left out. A refusal
 * throws as it came. It keeps nothing and logs nothing.
 */
export function clerkSenderEmails(api: SenderEmailApi): SenderEmails {
  return {
    emailsOf: async (userIds) => {
      const emails = new Map<string, string>();
      for (let start = 0; start < userIds.length; start += USER_IDS_PER_CALL) {
        const userId = userIds.slice(start, start + USER_IDS_PER_CALL);
        const { data } = await api.getUserListWithoutCount({ userId, limit: userId.length });
        for (const user of data) {
          const primary = user.emailAddresses.find(({ id }) => id === user.primaryEmailAddressId);
          if (primary !== undefined) emails.set(user.id, primary.emailAddress);
        }
      }
      return emails;
    },
  };
}

/**
 * The Organization calls deleting a Team makes (#1725), as `createClerkClient(...).organizations` has them in
 * @clerk/backend 3.32.0: `GET /organizations/<id>` for its name, and `DELETE /organizations/<id>`.
 */
export type DeletionOrganizationApi = {
  getOrganization(params: { organizationId: string }): Promise<{ name: string }>;
  deleteOrganization(organizationId: string): Promise<unknown>;
};

/**
 * The user calls deleting an account makes (#1725), as `createClerkClient(...).users` has them in @clerk/backend
 * 3.32.0: `GET /users/<id>/organization_memberships` (paged by limit and offset), and `DELETE /users/<id>`.
 */
export type DeletionUserApi = {
  getOrganizationMembershipList(params: {
    userId: string;
    limit: number;
    offset: number;
  }): Promise<{ data: { organization: { id: string; name: string } }[] }>;
  deleteUser(userId: string): Promise<unknown>;
};

/** Clerk's calls for deleting a Team and an account. A refusal throws as it came, which the routes read as no answer. */
export function clerkDeletion(
  organizations: DeletionOrganizationApi,
  users: DeletionUserApi,
): ClerkDeletion {
  return {
    organizationName: async (organizationId) =>
      (await organizations.getOrganization({ organizationId })).name,
    deleteOrganization: async (organizationId) => {
      await organizations.deleteOrganization(organizationId);
    },
    organizationsOf: async (userId) => {
      const teams: { id: string; name: string }[] = [];
      for await (const { organization } of everyPage((page) =>
        users.getOrganizationMembershipList({ userId, ...page }),
      )) {
        teams.push({ id: organization.id, name: organization.name });
      }
      return teams;
    },
    deleteUser: async (userId) => {
      await users.deleteUser(userId);
    },
  };
}

/**
 * Each item of one of Clerk's lists, a page at a time, until a page comes back short. A caller that stops early reads
 * no more pages.
 */
async function* everyPage<T>(
  read: (page: { limit: number; offset: number }) => Promise<{ data: T[] }>,
): AsyncGenerator<T> {
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await read({ limit: PAGE_SIZE, offset });
    yield* page.data;
    if (page.data.length < PAGE_SIZE) return;
  }
}
