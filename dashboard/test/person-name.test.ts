// How the dashboard names a person, on People and as who asked for a Proposal: their name in Clerk's memberships,
// else their email, else their user id. Who did something in the Team's history is "a former member" once Clerk's
// people, read in full, no longer hold them (#1725).
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORMER_MEMBER,
  historyName,
  personName,
  signedInPersonName,
  useClerkUsers,
} from "../src/person-name.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

const clerkUser = (firstName: string | null, lastName: string | null) => ({
  firstName,
  lastName,
  identifier: "grace@acme.test",
});

describe("personName", () => {
  it("is their name in Clerk", () => {
    expect(personName("user_1", clerkUser("Grace", "Hopper"))).toBe("Grace Hopper");
    expect(personName("user_1", clerkUser("Grace", null))).toBe("Grace");
    expect(personName("user_1", clerkUser(null, "Hopper"))).toBe("Hopper");
  });

  it("is their email when Clerk has no name for them", () => {
    expect(personName("user_1", clerkUser(null, null))).toBe("grace@acme.test");
    expect(personName("user_1", clerkUser("  ", ""))).toBe("grace@acme.test");
  });

  it("is their user id when Clerk's memberships don't have them", () => {
    expect(personName("user_1", undefined)).toBe("user_1");
  });
});

describe("historyName", () => {
  const people = new Map([["user_grace", clerkUser("Grace", "Hopper")]]);

  it("is the person's name while Clerk's people hold them", () => {
    expect(historyName("user_grace", { byId: people, complete: true })).toBe("Grace Hopper");
  });

  it("is a former member once Clerk's people, read in full, don't hold them", () => {
    expect(historyName("user_gone", { byId: people, complete: true })).toBe(FORMER_MEMBER);
    expect(FORMER_MEMBER).toBe("a former member");
  });

  it("is their user id while Clerk's people aren't read in full: they may still be coming", () => {
    expect(historyName("user_gone", { byId: people, complete: false })).toBe("user_gone");
  });
});

describe("useClerkUsers's complete", () => {
  beforeEach(() => {
    resetClerk();
    clerk.auth.orgId = "org_a";
  });

  it("is true once every page is read", async () => {
    const { result } = renderHook(() => useClerkUsers());
    await waitFor(() => expect(result.current.complete).toBe(true));
  });

  it("is false while the first page is still coming", () => {
    clerk.firstMembershipsRead = new Promise(() => {});
    const { result } = renderHook(() => useClerkUsers());
    expect(result.current.complete).toBe(false);
  });

  it("is false after a page fails, so no one is taken for gone", async () => {
    clerk.failingMembershipPages = new Set([1]);
    const { result } = renderHook(() => useClerkUsers());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.complete).toBe(false);
  });
});

describe("signedInPersonName", () => {
  // Their name, else their email, shows in the header: AppShell's tests prove those.
  it("is their user id when Clerk has neither a name nor an email for them", () => {
    expect(
      signedInPersonName({
        id: "user_1",
        firstName: null,
        lastName: null,
        primaryEmailAddress: null,
      }),
    ).toBe("user_1");
  });

  it("is nothing while Clerk has no signed-in user", () => {
    expect(signedInPersonName(null)).toBeNull();
    expect(signedInPersonName(undefined)).toBeNull();
  });
});
