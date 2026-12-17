// A stand-in for @clerk/react's hooks and components, so the dashboard's tests drive sign-in, the active
// Organization and its memberships without Clerk. A test file mocks the package with this module and changes `clerk`.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { vi } from "vitest";

type Membership = {
  publicUserData: {
    userId: string;
    firstName: string | null;
    lastName: string | null;
    identifier: string;
  };
};

/** The fields of Clerk's `UserResource` the dashboard reads. */
type SignedInUser = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  primaryEmailAddress: { emailAddress: string } | null;
};

/** Clerk's session task keys (@clerk/shared 4.48.3's `SessionTask["key"]`). */
type SessionTaskKey = "choose-organization" | "reset-password" | "setup-mfa";

export const clerk = {
  /** Clerk's load status, as `<ClerkFailed>` reads it: `error` when Clerk reported that it failed to load. */
  status: "ready" as "loading" | "error" | "ready",
  auth: {
    isLoaded: true,
    isSignedIn: false as boolean,
    sessionId: null as string | null,
    orgId: null as string | null,
    getToken: async () => "session-token" as string | null,
    signOut: async () => {},
  },
  /** The signed-in person, as `useUser` gives them; `null` when Clerk has no user. */
  user: null as SignedInUser | null,
  /** Each Organization's name, by id; the active one is `auth.orgId`. */
  orgNames: {} as Record<string, string>,
  /** The active Organization's memberships as Clerk holds them; a page reads them as they are when it's asked for. */
  memberships: [] as Membership[],
  /** The memberships pages (from 1) whose read fails. */
  failingMembershipPages: new Set<number>(),
  /**
   * Set, the first memberships page isn't read until it resolves: until then the memberships are still loading
   * (`isLoading`, no `data`), as Clerk's are before its first answer. Null, the first page is read at once.
   */
  firstMembershipsRead: null as Promise<void> | null,
  /** Each memberships page read, by number, in the order asked. */
  membershipPagesAsked: [] as number[],
  /**
   * The signed-in person's Organizations, as `useOrganizationList`'s `userMemberships` reads them, page by page
   * (#1725's Choose a Team); the active one is `auth.orgId`.
   */
  userOrganizations: [] as { id: string; name: string }[],
  /** Set, the person's Organizations aren't read until it resolves: still loading, as Clerk's are before it answers. */
  firstUserOrganizationsRead: null as Promise<void> | null,
  /** The props each OrganizationSwitcher was last given. */
  switcherProps: [] as Record<string, unknown>[],
  /** The props each SignIn was given. */
  signInProps: [] as Record<string, unknown>[],
  /** Each `setActive` call's params, in order: how a test sees the active Organization switched. */
  setActiveCalls: [] as Record<string, unknown>[],
  /**
   * The session task the signed-in session waits on, which makes it pending (#937), as `useClerk().session.currentTask`
   * gives it; null for an active session.
   */
  sessionTask: null as SessionTaskKey | null,
  /**
   * The sessions Clerk's client holds, as `useClerk().client.signedInSessions` gives them: one Warden may count as
   * signed out (a pending one) still makes Clerk refuse a new sign-in with `session_exists` (#937).
   */
  clientSessions: [] as { id: string; currentTask?: { key: SessionTaskKey } }[],
  /** `useClerk().setActive`'s answer once the call is recorded: resolving unless a test makes it reject. */
  setActive: (async () => {}) as (params: Record<string, unknown>) => Promise<void>,
  /** Each `useSignIn().signIn.sso` call's params, in order: how a test sees a Discord sign-in started. */
  ssoCalls: [] as Record<string, unknown>[],
  /** `sso`'s answer once the call is recorded: `{ error: null }` (Clerk then leaves for the provider) unless a test changes it. */
  sso: (async () => ({ error: null })) as (
    params: Record<string, unknown>,
  ) => Promise<{ error: unknown }>,
  /** The props each HandleSSOCallback was given. */
  ssoCallbackProps: [] as SSOCallbackProps[],
};

/** The props of Clerk's `<HandleSSOCallback>` that Warden gives it. */
export type SSOCallbackProps = {
  navigateToApp: (params: { session: unknown; decorateUrl: (url: string) => string }) => void;
  navigateToSignIn: () => void;
  navigateToSignUp: () => void;
};

export function resetClerk() {
  clerk.status = "ready";
  clerk.auth.isLoaded = true;
  clerk.auth.isSignedIn = false;
  clerk.auth.sessionId = null;
  clerk.auth.orgId = null;
  clerk.auth.getToken = async () => "session-token";
  clerk.auth.signOut = vi.fn(async () => {});
  clerk.user = null;
  clerk.orgNames = {};
  clerk.memberships = [];
  clerk.failingMembershipPages = new Set();
  clerk.firstMembershipsRead = null;
  clerk.membershipPagesAsked = [];
  clerk.userOrganizations = [];
  clerk.firstUserOrganizationsRead = null;
  clerk.switcherProps = [];
  clerk.signInProps = [];
  clerk.setActiveCalls = [];
  clerk.sessionTask = null;
  clerk.clientSessions = [];
  clerk.setActive = async () => {};
  clerk.ssoCalls = [];
  clerk.sso = async () => ({ error: null });
  clerk.ssoCallbackProps = [];
}

/** Clerk's signal-based sign-in, as `useSignIn` gives it: only `sso`, which records each call and then answers. */
export const useSignIn = () => ({
  signIn: {
    sso: (params: Record<string, unknown>) => {
      clerk.ssoCalls.push(params);
      return clerk.sso(params);
    },
  },
});

/** Records its props, so a test can call each navigation Clerk would. */
export const HandleSSOCallback = (props: SSOCallbackProps) => {
  clerk.ssoCallbackProps.push(props);
  return <div>Clerk SSO callback</div>;
};

/**
 * As Clerk's (@clerk/shared 4.48.3's `resolveAuthState`): a session waiting on a task counts as signed out, with no
 * session or Team, unless the caller says otherwise (`treatPendingAsSignedOut: false`).
 */
export const useAuth = (options?: { treatPendingAsSignedOut?: boolean }) =>
  clerk.sessionTask !== null && options?.treatPendingAsSignedOut !== false
    ? { ...clerk.auth, isSignedIn: false, sessionId: null, orgId: null }
    : clerk.auth;

/**
 * Clerk's own object, as `useClerk` gives it: `setActive`, which records each call and then answers, the signed-in
 * session's status and current task, and the client's sessions, each as they are when read.
 */
export const useClerk = () => ({
  setActive: (params: Record<string, unknown>) => {
    clerk.setActiveCalls.push(params);
    return clerk.setActive(params);
  },
  get client() {
    return { signedInSessions: clerk.clientSessions };
  },
  get session() {
    if (!clerk.auth.isSignedIn) return null;
    return clerk.sessionTask === null
      ? { status: "active" as const }
      : { status: "pending" as const, currentTask: { key: clerk.sessionTask } };
  },
});

export const useUser = () => ({
  isLoaded: clerk.auth.isLoaded,
  isSignedIn: clerk.user !== null,
  user: clerk.user,
});

/** How `useClerkUsers` asks for the memberships: every page read, in `data`. */
type MembershipsConfig = { pageSize: number; infinite: true };

export const useOrganization = (params?: { memberships?: MembershipsConfig }) => {
  const id = clerk.auth.orgId;
  return {
    isLoaded: true,
    organization: id === null ? null : { id, name: clerk.orgNames[id] ?? id },
    memberships: useMemberships(params?.memberships),
  };
};

/**
 * Clerk's infinite memberships as `useOrganization` gives them, every page read in `data`: the first page is read at once (Clerk's own read is
 * already in when the page's first answer lands), `fetchNext` reads the next one later, and `revalidate` reads every
 * page read so far again. A page holds the memberships as they were when it was read, so someone added since shows
 * only after a read again. A failed read keeps the pages read before it. Not asked for, it reads none.
 */
function useMemberships(config: MembershipsConfig | undefined) {
  const pageSize = config?.pageSize ?? 0;
  const readPage = (page: number) => {
    clerk.membershipPagesAsked.push(page);
    if (clerk.failingMembershipPages.has(page)) throw new Error(`page ${page} failed`);
    return clerk.memberships.slice((page - 1) * pageSize, page * pageSize);
  };
  // The first page held back (`clerk.firstMembershipsRead`), as the hook first rendered.
  const [held] = useState(() => (config === undefined ? null : clerk.firstMembershipsRead));
  const [state, setState] = useState<{ pages: Membership[][]; total: number; failed: boolean }>(
    () => {
      if (config === undefined || held !== null) return { pages: [], total: 0, failed: false };
      try {
        return { pages: [readPage(1)], total: clerk.memberships.length, failed: false };
      } catch {
        return { pages: [], total: 0, failed: true };
      }
    },
  );
  const [fetching, setFetching] = useState(held !== null);
  const [loading, setLoading] = useState(held !== null);
  // A read under way, for a second ask before the page renders again.
  const reading = useRef(held !== null);

  // The held first page is read once it's let go.
  useEffect(() => {
    if (held === null) return;
    let live = true;
    void held.then(() => {
      if (!live) return;
      try {
        setState({ pages: [readPage(1)], total: clerk.memberships.length, failed: false });
      } catch {
        setState((old) => ({ ...old, failed: true }));
      }
      reading.current = false;
      setFetching(false);
      setLoading(false);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readPage reads `clerk` as it is when the page is let go.
  }, [held]);

  /** Reads pages `from`..`to` later, as Clerk's calls answer later, after the pages in `keep`. */
  const read = (from: number, to: number, keep: Membership[][]) => {
    reading.current = true;
    setFetching(true);
    void Promise.resolve().then(() => {
      try {
        const pages = [...keep];
        for (let page = from; page <= to; page++) pages.push(readPage(page));
        setState({ pages, total: clerk.memberships.length, failed: false });
      } catch {
        setState((old) => ({ ...old, failed: true }));
      }
      reading.current = false;
      setFetching(false);
    });
  };

  return {
    data: state.pages.flat(),
    isLoading: loading,
    isFetching: fetching,
    isError: state.failed,
    hasNextPage: state.pages.length * pageSize < state.total,
    fetchNext: () => {
      // As Clerk's: a page already being read isn't asked for again.
      if (!reading.current) read(state.pages.length + 1, state.pages.length + 1, state.pages);
    },
    revalidate: async () => read(1, Math.max(state.pages.length, 1), []),
  };
}

/** How Choose a Team asks for the person's Organizations: pages read one after another, every one in `data`. */
type UserMembershipsConfig = { pageSize: number; infinite: true };

/**
 * Clerk's `useOrganizationList`, with only `userMemberships`: the person's Organizations (`clerk.userOrganizations`)
 * as Clerk's infinite pages, the first read at once (or once `clerk.firstUserOrganizationsRead` resolves), each
 * further page read later on `fetchNext`. Its `setActive` is `useClerk`'s, recorded alike.
 */
export const useOrganizationList = (params?: { userMemberships?: UserMembershipsConfig }) => {
  const pageSize = params?.userMemberships?.pageSize ?? 10;
  const [held] = useState(() => clerk.firstUserOrganizationsRead);
  const [pages, setPages] = useState(held === null ? 1 : 0);
  const [fetching, setFetching] = useState(held !== null);
  useEffect(() => {
    if (held === null) return;
    let live = true;
    void held.then(() => {
      if (!live) return;
      setPages(1);
      setFetching(false);
    });
    return () => {
      live = false;
    };
  }, [held]);
  const data = clerk.userOrganizations
    .slice(0, pages * pageSize)
    .map((organization) => ({ id: `orgmem_${organization.id}`, organization }));
  return {
    isLoaded: clerk.auth.isLoaded,
    setActive: useClerk().setActive,
    userMemberships: {
      data,
      isLoading: pages === 0,
      isFetching: fetching,
      isError: false,
      hasNextPage: pages > 0 && pages * pageSize < clerk.userOrganizations.length,
      fetchNext: () => {
        if (fetching) return;
        setFetching(true);
        void Promise.resolve().then(() => {
          setPages((read) => read + 1);
          setFetching(false);
        });
      },
    },
  };
};

export const SignIn = (props: Record<string, unknown>) => {
  clerk.signInProps.push(props);
  return <div>Clerk sign-in</div>;
};

/** As Clerk's: its children only once Clerk reports that it failed to load. */
export const ClerkFailed = ({ children }: { children?: ReactNode }) =>
  clerk.status === "error" ? children : null;

export const OrganizationSwitcher = (props: Record<string, unknown>) => {
  clerk.switcherProps.push(props);
  return <div>Clerk organization switcher</div>;
};
