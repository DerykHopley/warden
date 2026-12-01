// A refused change, read from the answer and put in words the same way for each: an Admin's setting on Setup, the agent
// hook's (`hook.ts`, `HookSection.tsx`) and the Judge's model's (`judge-model.ts`, `JudgeModelSection.tsx`); and a
// person's own write, on Me and the device approval page (`sayRefused`).
import {
  CHOOSE_A_TEAM,
  NOT_ANSWERING,
  serverError,
  TEAM_NOT_OPENED,
  tryAgainIn,
  type Refused,
  type TeamRefusal,
} from "./api.ts";
import type { TeamCheckRefused } from "./products.ts";

/** The answers every write of a person's own can get, which each acts on alike (`sayRefused`). */
export type WriteRefused = TeamCheckRefused | TeamRefusal | Refused;

/**
 * Acts on a refused write and answers the words to say for it: a session that ended ends, with none; a 429 says when
 * to try again; no Team asks /api/me again, as People does for a Role; no answer says `notAnswering`.
 */
export function sayRefused(
  result: WriteRefused,
  page: { onSessionEnded: () => void; refreshMe: () => void },
  notAnswering: string,
): string | null {
  switch (result.kind) {
    case "session-ended":
      page.onSessionEnded();
      return null;
    case "too-many-attempts":
    case "too-many-sign-ins":
      return tryAgainIn(result.retryAfter);
    case "no-team":
      page.refreshMe();
      return CHOOSE_A_TEAM;
    case "team-not-opened":
      return TEAM_NOT_OPENED;
    case "not-answering":
      return notAnswering;
  }
}

/** A change's refusals: nothing was changed. */
export type ChangeRefused =
  /** 403: only an Admin changes the setting. */
  | { kind: "forbidden" }
  /** Any other refusal, in the server's words when it gave some. */
  | { kind: "refused"; words: string }
  | { kind: "team-not-opened" }
  | Refused
  | TeamCheckRefused;

/** The refusal `res` is, or undefined when it answered 2xx; `unchanged` says so when the server gave no words. */
export async function refusalOf(
  res: Response,
  unchanged: string,
): Promise<ChangeRefused | undefined> {
  if (res.ok) return undefined;
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 409) return { kind: "team-not-opened" };
  return { kind: "refused", words: (await serverError(res)) ?? unchanged };
}

/** A refused change in words (`onlyAdmin` for a 403), or null for a session that ended (the shell signs out). */
export function refusalWords(result: ChangeRefused, onlyAdmin: string): string | null {
  switch (result.kind) {
    case "forbidden":
      return onlyAdmin;
    case "refused":
      return result.words;
    case "team-not-opened":
      return TEAM_NOT_OPENED;
    case "too-many-attempts":
    case "too-many-sign-ins":
      return tryAgainIn(result.retryAfter);
    case "not-answering":
      return NOT_ANSWERING;
    case "session-ended":
      return null;
  }
}
