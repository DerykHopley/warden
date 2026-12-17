// Deleting a Team and deleting an account (#1725): `DELETE /api/team` for an Admin who typed the Team's name, and
// `DELETE /api/me` for anyone who typed DELETE_ACCOUNT_PHRASE. Each answer is kept in sessionStorage for the page that
// shows it next: the shell's "Team deleted" in place of the page, which the Team's Clerk session may leave at any time,
// and the signed-out overview's "Your account is deleted", after a sign-out that may load the page afresh.
import {
  DeletedTeamBody,
  TEAM_DELETED_CLEAN_UP_UNFINISHED,
  type DeleteAccountBody,
  type DeleteTeamBody,
} from "@warden/contracts";
import { useSyncExternalStore } from "react";
import { callWarden, parsed, sentence, serverError, type GetToken, type Refused } from "./api.ts";
import { goTo } from "./navigate.ts";
import { SIGN_IN_CHOICE } from "./SignedOutLanding.tsx";

/** A refused Team delete's line when the server gives no words. */
export const TEAM_NOT_DELETED = "The Team couldn't be deleted. Try again.";

/** A refused account delete's line when the server gives no words. */
export const ACCOUNT_NOT_DELETED = "Your account couldn't be deleted. Try again.";

export type DeleteTeamResult =
  /** 200: the Team's data is gone; `body` says whether Clerk's Organization went too. */
  | { kind: "deleted"; body: DeletedTeamBody }
  /** 403: the person isn't the Team's Admin (any more). */
  | { kind: "forbidden" }
  /** A wrong name (400), Clerk not answering (503) or any other refusal: nothing deleted, and `words` say why. */
  | { kind: "refused"; words: string }
  | Refused;

/** `DELETE /api/team`: deletes the active Team, when `name` is its name exactly as Clerk holds it. */
export async function deleteTeam(getToken: GetToken, name: string): Promise<DeleteTeamResult> {
  const body: DeleteTeamBody = { name };
  const res = await callWarden(getToken, "/api/team", { method: "DELETE", body });
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "forbidden" };
  if (res.ok) {
    const deleted = await parsed(res, DeletedTeamBody);
    // The Team is gone whatever the body says: a body that doesn't read is the clean-up's line, which promises least.
    return {
      kind: "deleted",
      body: deleted ?? { cleanUpFinished: false, message: TEAM_DELETED_CLEAN_UP_UNFINISHED },
    };
  }
  const error = await serverError(res);
  return { kind: "refused", words: error === null ? TEAM_NOT_DELETED : sentence(error) };
}

export type DeleteAccountResult =
  /** 204: the account is gone. */
  | { kind: "deleted" }
  /** The only Admin of a Team (409), a wrong phrase (400), Clerk not answering (503): nothing deleted. */
  | { kind: "refused"; words: string }
  | Refused;

/** `DELETE /api/me`: deletes the signed-in person's account, when `confirm` is DELETE_ACCOUNT_PHRASE as typed. */
export async function deleteAccount(
  getToken: GetToken,
  confirm: string,
): Promise<DeleteAccountResult> {
  const body: DeleteAccountBody = { confirm };
  const res = await callWarden(getToken, "/api/me", { method: "DELETE", body });
  if (!(res instanceof Response)) return res;
  if (res.ok) return { kind: "deleted" };
  const error = await serverError(res);
  return { kind: "refused", words: error === null ? ACCOUNT_NOT_DELETED : sentence(error) };
}

const TEAM_DELETED_KEY = "warden-team-deleted";
const ACCOUNT_DELETED_KEY = "warden-account-deleted";

/** Who's told when the kept Team deletion changes in this tab. */
const listeners = new Set<() => void>();

function teamDeletedChanged() {
  for (const listener of listeners) listener();
}

/** Keeps a deleted Team's answer, which the shell shows in place of the page until Done. */
export function keepTeamDeleted(body: DeletedTeamBody): void {
  sessionStorage.setItem(TEAM_DELETED_KEY, JSON.stringify(body));
  teamDeletedChanged();
}

/** Forgets it, as Done does. */
export function forgetTeamDeleted(): void {
  sessionStorage.removeItem(TEAM_DELETED_KEY);
  teamDeletedChanged();
}

/** The kept answer, or null when none is kept or it doesn't read. */
export function keptTeamDeleted(): DeletedTeamBody | null {
  return readTeamDeleted(sessionStorage.getItem(TEAM_DELETED_KEY));
}

function readTeamDeleted(kept: string | null): DeletedTeamBody | null {
  if (kept === null) return null;
  try {
    const body = DeletedTeamBody.safeParse(JSON.parse(kept));
    return body.success ? body.data : null;
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The kept answer, as the shell reads it: a render follows each keep and forget. */
export function useTeamDeleted(): DeletedTeamBody | null {
  const kept = useSyncExternalStore(subscribe, () => sessionStorage.getItem(TEAM_DELETED_KEY));
  return readTeamDeleted(kept);
}

/** Keeps that the account was just deleted, for the signed-out overview the sign-out lands on. */
export function keepAccountDeleted(): void {
  sessionStorage.setItem(ACCOUNT_DELETED_KEY, "1");
}

/**
 * Once the account is deleted: signs out to the sign-in choice, where the signed-out overview says the account is
 * deleted, whether Clerk's sign-out loads the page afresh there or not. A sign-out that fails leaves a session Clerk
 * no longer holds: a fresh load there ends it.
 */
export function signOutOfDeletedAccount(
  signOut: (options: { redirectUrl: string }) => Promise<unknown>,
): void {
  keepAccountDeleted();
  history.replaceState(null, "", SIGN_IN_CHOICE);
  signOut({ redirectUrl: SIGN_IN_CHOICE }).catch(() => goTo(SIGN_IN_CHOICE));
}

/** Whether an account deletion is kept: read as the signed-out pages open. */
export function keptAccountDeleted(): boolean {
  return sessionStorage.getItem(ACCOUNT_DELETED_KEY) !== null;
}

/**
 * Forgets it, as a sign-in in this tab does. Not as the overview shows it: Clerk's sign-out may load the page afresh
 * after the overview first renders, and the fresh load shows it too.
 */
export function forgetAccountDeleted(): void {
  sessionStorage.removeItem(ACCOUNT_DELETED_KEY);
}
