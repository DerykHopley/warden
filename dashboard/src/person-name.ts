// How the dashboard names a person: one rule for People and for who asked for a Proposal. Names live in Clerk, not
// Warden.
import { useOrganization } from "@clerk/react";
import { useEffect } from "react";

/** A person as Clerk's Organization memberships list them; `identifier` is their email, when they have one. */
export type ClerkUser = {
  firstName: string | null;
  lastName: string | null;
  identifier: string | undefined;
};

/** The fields of Clerk's signed-in user (`useUser`'s `UserResource`) that name them. */
export type SignedInUser = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  primaryEmailAddress: { emailAddress: string } | null;
};

// Clerk's memberships 100 to a page, with every page read in `data` (#648).
const MEMBERSHIPS = { pageSize: 100, infinite: true } as const;

export type ClerkUsers = {
  /** The active Organization's people as Clerk lists them, by user id. */
  byId: Map<string, ClerkUser>;
  /**
   * The memberships are still coming: Clerk hasn't loaded, its first page isn't in, or a next page is still to read.
   * A person `byId` lacks may only be on its way; once a read has finished (or failed), one it lacks isn't coming.
   */
  loading: boolean;
  /**
   * Every page is read, with none failed: a person `byId` lacks is no longer in the Team, as they left it or deleted
   * their account (#1725).
   */
  complete: boolean;
  /** Read every page of the memberships again, so someone who joined since shows by name. */
  readAgain: () => void;
};

/**
 * The active Organization's people as Clerk lists them, every page of them: the next page is asked for while Clerk
 * says there is one. After a page fails no more are: the people read so far keep their names, the rest show by email
 * or user id, and a read again tries once more.
 */
export function useClerkUsers(): ClerkUsers {
  const { memberships } = useOrganization({ memberships: MEMBERSHIPS });
  const askNext =
    memberships?.hasNextPage && !memberships.isFetching && !memberships.isError
      ? memberships.fetchNext
      : undefined;
  useEffect(() => askNext?.(), [askNext]);
  // Null: no active Organization, so no memberships to wait for. Before Clerk loads, `data` is undefined.
  const loading =
    memberships != null &&
    !memberships.isError &&
    (memberships.data === undefined || memberships.isLoading || memberships.hasNextPage);
  return {
    byId: new Map(
      (memberships?.data ?? []).flatMap((m) =>
        m.publicUserData?.userId ? [[m.publicUserData.userId, m.publicUserData] as const] : [],
      ),
    ),
    loading,
    complete: memberships != null && !memberships.isError && !loading,
    readAgain: () => void memberships?.revalidate?.(),
  };
}

/** Clerk's people, as the places that show the Team's history name who did something in it. */
export type TeamPeople = Pick<ClerkUsers, "byId" | "complete">;

/** Who did something in the Team's history and is no longer in its people: they left, or deleted their account. */
export const FORMER_MEMBER = "a former member";

/**
 * Who did something in the Team's history: as `personName`, or `FORMER_MEMBER` once Clerk's people, read in full,
 * lack them (#1725). While the read is out or failed, one it lacks may still be in the Team, so shows by user id.
 */
export function historyName(userId: string, people: TeamPeople): string {
  const clerkUser = people.byId.get(userId);
  if (clerkUser === undefined && people.complete) return FORMER_MEMBER;
  return personName(userId, clerkUser);
}

/** Their name in Clerk, else their email, else (no Clerk membership found) their user id. */
export function personName(userId: string, clerkUser: ClerkUser | undefined): string {
  const fullName = [clerkUser?.firstName, clerkUser?.lastName]
    .filter((part) => part?.trim())
    .join(" ");
  return fullName || clerkUser?.identifier || userId;
}

/** Whose account this is (#633), by the same rule as `personName`; null while Clerk has no signed-in user. */
export function signedInPersonName(user: SignedInUser | null | undefined): string | null {
  if (user == null) return null;
  return personName(user.id, {
    firstName: user.firstName,
    lastName: user.lastName,
    identifier: user.primaryEmailAddress?.emailAddress,
  });
}
