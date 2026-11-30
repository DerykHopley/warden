// The production Clerk seam: Clerk's Backend API sets a person's Clerk role in an Organization (ADR 0008), sends its
// invitations, holds the Role an invitation carried, and lists who is in each Organization.
import { isClerkAPIResponseError } from "@clerk/backend/errors";
import type {
  ClerkInvitationRequest,
  ClerkOrganizations,
  MembershipRoleChange,
} from "./members.ts";

/** The calls Warden makes, as `createClerkClient(...).organizations` has them. */
export type OrganizationApi = {
  updateOrganizationMembership(params: MembershipRoleChange): Promise<unknown>;
  createOrganizationInvitation(params: ClerkInvitationRequest): Promise<{ id: string }>;
  getOrganizationInvitationList(params: {
    organizationId: string;
    limit?: number;
    offset?: number;
  }): Promise<{ data: { createdAt: number }[]; totalCount: number }>;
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

/** Clerk's codes for an address it won't invite again: a pending invitation to it, or a member already. */
const ALREADY_CODES = new Set([
  "organization_invitation_not_unique",
  "already_a_member_in_organization",
]);

/** Clerk's invitation and membership lists, a page at a time: the most their `limit` takes, so a Team's whole list is
 * few calls. */
const PAGE_SIZE = 500;

/**
 * Answers `not_a_member` when Clerk has no such membership (its 404: the person left the Organization, or it's gone),
 * `already` when an address can't be invited again, and throws any other refusal.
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
        if (isClerkAPIResponseError(error) && error.errors.some((e) => ALREADY_CODES.has(e.code))) {
          return { kind: "already" };
        }
        throw error;
      }
    },

    // Every status counts (pending, accepted, revoked, expired): a revoked invitation was still sent. Clerk's list
    // takes no order and its docs promise none, so every page is read and filtered by time, until `enough` are found.
    invitationsSince: async (organizationId, since, enough) => {
      const found: Date[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await api.getOrganizationInvitationList({
          organizationId,
          limit: PAGE_SIZE,
          offset,
        });
        for (const invitation of page.data) {
          if (invitation.createdAt < since.getTime()) continue;
          found.push(new Date(invitation.createdAt));
          if (found.length >= enough) return found;
        }
        if (page.data.length < PAGE_SIZE) return found;
      }
    },

    // Every page, until one comes back short. A membership with no user data names nobody, so it's left out: the
    // members module distrusts a list that doesn't hold the person asking.
    memberIds: async (organizationId) => {
      const ids: string[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await api.getOrganizationMembershipList({
          organizationId,
          limit: PAGE_SIZE,
          offset,
        });
        for (const membership of page.data) {
          const userId = membership.publicUserData?.userId;
          if (userId !== undefined) ids.push(userId);
        }
        if (page.data.length < PAGE_SIZE) return ids;
      }
    },

    // An accepted invitation's publicMetadata becomes the membership's, which only the Backend API can set.
    invitedRole: async (organizationId, userId) => {
      const memberships = await api.getOrganizationMembershipList({
        organizationId,
        userId: [userId],
      });
      return memberships.data[0]?.publicMetadata ?? null;
    },
  };
}
