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
// wins over the one the test set; signing out clears it. Nothing here calls Clerk.
import { useSyncExternalStore, type ReactNode } from "react";

export type StandInSession = {
  token: string;
  userId: string;
  /** The active Organization, or null for someone in no Team (spec #845). */
  orgId: string | null;
  orgName: string | null;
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
  }
}

/** Marks the page as running the stand-in, so a test can tell it isn't talking to Clerk by mistake. */
export const WARDEN_E2E_CLERK_STAND_IN = "WARDEN_E2E_CLERK_STAND_IN";
document.documentElement.dataset.clerk = WARDEN_E2E_CLERK_STAND_IN;

/** Where a switched session is kept across page loads in this tab. */
const SWITCHED = "warden-e2e-switched-session";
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

export function ClerkProvider({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

export function useAuth() {
  const signedIn = useSession();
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
  location.reload();
}

/** Clerk's switch of the active Organization, by its id: the session the test answers with, rendered by every hook. */
async function setActiveOf({ organization }: { organization?: string | null }): Promise<void> {
  const ask = window.__WARDEN_E2E_SWITCH__;
  if (ask === undefined || typeof organization !== "string") {
    throw new Error("The test gave the stand-in no switch to this Organization");
  }
  const next = await ask(organization);
  sessionStorage.setItem(SWITCHED, JSON.stringify(next));
  window.__WARDEN_E2E_SESSION__ = next;
  for (const listener of listeners) listener();
}

export function useClerk() {
  return { setActive: setActiveOf };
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

/** Clerk never fails to load here. */
export function ClerkFailed() {
  return null;
}
