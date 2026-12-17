// WARDEN_E2E_CLERK_STAND_IN: the browser tests' stand-in for @clerk/react. Vite's `e2e` mode (vite.config.ts) puts it
// in place of the package, and only that mode: a production build holds none of it, which a dashboard test checks by
// searching the build for the marker on this file's first line.
//
// A test signs a person in by setting `window.__WARDEN_E2E_SESSION__` before the page loads (Playwright's
// addInitScript): their user id, their active Organization (or none, for someone in no Team), and a session token the
// test signed with a key the server trusts through CLERK_JWT_KEY. Without it, the person is signed out. A switch of the
// active Organization (`useClerk().setActive`, spec #845) asks the test for the new session through
// `window.__WARDEN_E2E_SWITCH__`, a function the test exposes (Playwright's exposeFunction), and every hook renders it.
// The switched session outlives a page load in the tab's sessionStorage, as Clerk's active Organization does, so it
// wins over the one the test set; signing out clears it. A session can wait on Clerk's choose-organization task (#937),
// as Clerk's does for someone in no Team while the instance requires one: `useAuth` treats it as Clerk does, and a
// switch finishes the task by loading the ClerkProvider's `taskUrls` address for it, as Clerk's `setActive` does.
// Clerk counts as loaded once its script has (`CLERK_SCRIPT`, a file of the e2e build alone), as @clerk/react waits
// for clerk-js (#1520): a test that aborts or holds back its request blocks or delays Clerk, and its load sets
// `window.__WARDEN_E2E_CLERK_LOADED__`. Nothing here calls Clerk.
import { useSyncExternalStore, type ReactNode } from "react";
// The landing page's module reaches this stand-in again (as @clerk/react, through SignedOutOverview): the cookie's name
// is read only as someone signs out, never as the modules load.
import { CLERK_CLIENT_COOKIE } from "../src/SignedOutLanding.tsx";
import { SWITCHED_SESSION_KEY, type SessionTask } from "./session-task.ts";

export type StandInSession = {
  token: string;
  userId: string;
  /** The active Organization, or null for someone in no Team (spec #845). */
  orgId: string | null;
  orgName: string | null;
  /** The task the session waits on, which makes it a pending session (#937); none for an active one. */
  task?: SessionTask;
  /**
   * The person's own Organizations, as Clerk lists their memberships (`useOrganizationList`'s `userMemberships`, #1725's
   * Choose a Team); none when the test names none.
   */
  teams?: { id: string; name: string }[];
  /** The Organization's people as Clerk would list them, for the People page's names. */
  memberships: {
    userId: string;
    firstName: string | null;
    lastName: string | null;
    identifier: string;
  }[];
};

declare global {
  interface Window {
    __WARDEN_E2E_SESSION__?: StandInSession;
    /** The test's answer to a switch to Organization `orgId`: the session in it, its token signed as the test's are. */
    __WARDEN_E2E_SWITCH__?: (orgId: string) => Promise<StandInSession>;
    /** Each `useSignIn().signIn.sso` call's params, in order, for a test to read (spec #845, story 2). */
    __WARDEN_E2E_SSO_CALLS__?: Record<string, unknown>[];
    /** The ClerkProvider's `taskUrls`, for a test to read where Clerk sends a session with a task (#937). */
    __WARDEN_E2E_TASK_URLS__?: Partial<Record<SessionTask, string>>;
    /** Set once Clerk's script has loaded and every hook has rendered Clerk loaded (#1520). */
    __WARDEN_E2E_CLERK_LOADED__?: true;
  }
}

/** Marks the page as running the stand-in, so a test can tell it isn't talking to Clerk by mistake. */
export const WARDEN_E2E_CLERK_STAND_IN = "WARDEN_E2E_CLERK_STAND_IN";
document.documentElement.dataset.clerk = WARDEN_E2E_CLERK_STAND_IN;

/** Where a switched session is kept across page loads in this tab. */
const SWITCHED = SWITCHED_SESSION_KEY;
const switched = sessionStorage.getItem(SWITCHED);
if (switched !== null) window.__WARDEN_E2E_SESSION__ = JSON.parse(switched) as StandInSession;

const session = () => window.__WARDEN_E2E_SESSION__;

// Who renders the session, so a switch renders them all again, as Clerk's hooks do.
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const useSession = () => useSyncExternalStore(subscribe, session);

/** The stand-in's Clerk script, served with the e2e build (vite.config.ts's `publicDir`). */
const CLERK_SCRIPT = "/clerk-stand-in/clerk.browser.js";

// Clerk's script, loaded as @clerk/react loads clerk-js: until it loads, every hook says Clerk isn't loaded. One that
// fails to load (aborted) leaves it so, with nothing reported: Clerk's own loader reports only after 15 seconds, past
// Warden's own limit.
let loaded = false;
const useLoaded = () => useSyncExternalStore(subscribe, () => loaded);
const script = document.createElement("script");
script.src = CLERK_SCRIPT;
script.async = true;
script.addEventListener("load", () => {
  loaded = true;
  for (const listener of listeners) listener();
  window.__WARDEN_E2E_CLERK_LOADED__ = true;
});
document.head.append(script);

/** Where `setActive` and a test read the ClerkProvider's `taskUrls`. */
function keepTaskUrls(taskUrls: Partial<Record<SessionTask, string>> | undefined) {
  window.__WARDEN_E2E_TASK_URLS__ = taskUrls;
}

/** Keeps its `taskUrls` as it renders, before anything reads them; nothing else it's given matters here. */
export function ClerkProvider({
  children,
  taskUrls,
}: {
  children?: ReactNode;
  taskUrls?: Partial<Record<SessionTask, string>>;
}) {
  keepTaskUrls(taskUrls);
  return <>{children}</>;
}

/**
 * As Clerk's: a session waiting on a task counts as signed out, unless the caller says otherwise
 * (`treatPendingAsSignedOut: false`); then it's signed in, with no active Organization.
 */
export function useAuth(options?: { treatPendingAsSignedOut?: boolean }) {
  const current = useSession();
  const isLoaded = useLoaded();
  // Before Clerk's script loads, as Clerk's: nothing known yet.
  if (!isLoaded) {
    return {
      isLoaded: false,
      isSignedIn: undefined,
      sessionId: undefined,
      orgId: undefined,
      getToken: getTokenOf,
      signOut: signOutOf,
    };
  }
  const signedIn =
    current?.task !== undefined && options?.treatPendingAsSignedOut !== false ? undefined : current;
  return {
    isLoaded: true,
    isSignedIn: signedIn !== undefined,
    sessionId: signedIn === undefined ? null : `sess_${signedIn.userId}`,
    orgId: signedIn?.orgId ?? null,
    getToken: getTokenOf,
    signOut: signOutOf,
  };
}

// Stable functions, as Clerk's are: the pages ask again when getToken changes.
async function getTokenOf(): Promise<string | null> {
  return session()?.token ?? null;
}

async function signOutOf(): Promise<void> {
  delete window.__WARDEN_E2E_SESSION__;
  sessionStorage.removeItem(SWITCHED);
  // Clerk's client cookie, as clerk-js writes it once signed out (#1520).
  document.cookie = `${CLERK_CLIENT_COOKIE}=0; path=/`;
  location.reload();
}

/**
 * Clerk's switch of the active Organization, by its id: the session the test answers with, rendered by every hook. A
 * session waiting on a task with an address in `taskUrls` finishes it as Clerk's (clerk-js 6.50.0's `setActive`): the
 * page loads that address, and nothing renders the new session before it goes.
 */
async function setActiveOf({ organization }: { organization?: string | null }): Promise<void> {
  const ask = window.__WARDEN_E2E_SWITCH__;
  if (ask === undefined || typeof organization !== "string") {
    throw new Error("The test gave the stand-in no switch to this Organization");
  }
  const task = session()?.task;
  const taskUrl = task === undefined ? undefined : window.__WARDEN_E2E_TASK_URLS__?.[task];
  const next = await ask(organization);
  sessionStorage.setItem(SWITCHED, JSON.stringify(next));
  if (taskUrl !== undefined) {
    location.assign(taskUrl);
    return;
  }
  window.__WARDEN_E2E_SESSION__ = next;
  for (const listener of listeners) listener();
}

/** Clerk's own object: its switch, and the session's status, `pending` while it waits on its current task. */
export function useClerk() {
  return {
    setActive: setActiveOf,
    get session() {
      const current = session();
      if (current === undefined) return null;
      return current.task === undefined
        ? { status: "active" as const }
        : { status: "pending" as const, currentTask: { key: current.task } };
    },
  };
}

export function useOrganization() {
  const signedIn = useSession();
  return {
    isLoaded: true,
    organization:
      signedIn?.orgId == null ? null : { id: signedIn.orgId, name: signedIn.orgName ?? "" },
    memberships: {
      data: (signedIn?.memberships ?? []).map((publicUserData) => ({ publicUserData })),
    },
  };
}

/**
 * Clerk's `useOrganizationList`, with only `userMemberships`: the session's `teams`, all on one page, once Clerk's
 * script has loaded; its `setActive` is the stand-in's switch.
 */
export function useOrganizationList() {
  const signedIn = useSession();
  const isLoaded = useLoaded();
  const data = isLoaded
    ? (signedIn?.teams ?? []).map((organization) => ({
        id: `orgmem_${organization.id}`,
        organization,
      }))
    : undefined;
  return {
    isLoaded,
    setActive: isLoaded ? setActiveOf : undefined,
    userMemberships: {
      data,
      isLoading: !isLoaded,
      isFetching: !isLoaded,
      isError: false,
      hasNextPage: false,
      fetchNext: () => {},
    },
  };
}

/** The signed-in person as Clerk's `useUser` gives them, named from their entry in the Organization's people. */
export function useUser() {
  const signedIn = useSession();
  if (signedIn === undefined) return { isLoaded: true, isSignedIn: false, user: null };
  const own = signedIn.memberships.find((m) => m.userId === signedIn.userId);
  return {
    isLoaded: true,
    isSignedIn: true,
    user: {
      id: signedIn.userId,
      firstName: own?.firstName ?? null,
      lastName: own?.lastName ?? null,
      primaryEmailAddress: own ? { emailAddress: own.identifier } : null,
    },
  };
}

/**
 * Says whether it was given Clerk's sign-in-or-up flow (`withSignUp`), and where it was told to go once done
 * (`forceRedirectUrl`, `signUpForceRedirectUrl`, #892), so a test can read them.
 */
export function SignIn({
  withSignUp = false,
  forceRedirectUrl,
  signUpForceRedirectUrl,
}: {
  withSignUp?: boolean;
  forceRedirectUrl?: string;
  signUpForceRedirectUrl?: string;
}) {
  return (
    <>
      <p>
        Signed out (the browser tests' stand-in for Clerk's
        {withSignUp ? " sign-in, with sign-up)" : " sign-in)"}
      </p>
      {forceRedirectUrl !== undefined && <p>Back to {forceRedirectUrl} after sign-in</p>}
      {signUpForceRedirectUrl !== undefined && (
        <p>Back to {signUpForceRedirectUrl} after sign-up</p>
      )}
    </>
  );
}

/**
 * Clerk's signal-based sign-in: only `sso`, which records its params on `window.__WARDEN_E2E_SSO_CALLS__` and answers
 * with no error. It never leaves for the provider: a real Discord round trip is a live-only preview step.
 */
async function ssoOf(params: Record<string, unknown>): Promise<{ error: null }> {
  (window.__WARDEN_E2E_SSO_CALLS__ ??= []).push(params);
  return { error: null };
}

export function useSignIn() {
  return { signIn: { sso: ssoOf } };
}

/** Clerk's SSO callback: words a test can find. It finishes nothing, as no SSO ever starts here. */
export function HandleSSOCallback() {
  return <p>Finishing sign-in (the browser tests' stand-in for Clerk's SSO callback)</p>;
}

/** The active Organization's name; with none, words a test can find where Clerk would list the Invitations. */
export function OrganizationSwitcher() {
  const signedIn = useSession();
  return <span>{signedIn?.orgName ?? "Invitations (the stand-in's switcher)"}</span>;
}

/** Clerk never reports a failed load here: a blocked script leaves it loading (`CLERK_SCRIPT`). */
export function ClerkFailed() {
  return null;
}
