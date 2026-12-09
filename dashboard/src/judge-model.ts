// The Judge's model calls (spec #225, slice 6b, story 10): an Admin reads the Team's own Judge model, sets it, or clears
// it to put the Team back on OpenRouter. Both routes are Admin-only, so a 403 means the Role changed since /api/me
// answered. A change's refusals read as the agent hook's do (`change-refused.ts`).
import { JudgeModelBody, type JudgeModelChange } from "@warden/contracts";
import { callWarden, parsed, serverError, type GetToken, type Refused } from "./api.ts";
import { refusalOf, type ChangeRefused } from "./change-refused.ts";
import { readRefusal } from "./field-refusal.ts";
import { confirmTeam } from "./products.ts";

/** Setup's anchor for the Judge's model section. */
export const JUDGE_MODEL_ANCHOR = "setup-judge-model";

const JUDGE_MODEL_PATH = "/api/judge/model";

export type JudgeModelResult =
  | { kind: "model"; body: JudgeModelBody }
  /** 403: only an Admin reads the Judge's model. */
  | { kind: "not-admin" }
  | { kind: "team-not-opened" }
  | Refused;

/** `GET /api/judge/model`: the Team's own model, or null while it's judged on OpenRouter. */
export async function fetchJudgeModel(getToken: GetToken): Promise<JudgeModelResult> {
  const res = await callWarden(getToken, JUDGE_MODEL_PATH);
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, JudgeModelBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "model", body };
}

export type JudgeModelChangeResult =
  | { kind: "set"; body: JudgeModelBody }
  /** 400: the server's `<path>: <words>`, which the form reads into a sentence by each field (#1232). */
  | { kind: "invalid"; words: string }
  | ChangeRefused;

/** A field of the Judge's model form a sentence can sit by, in the form's order. */
export type JudgeModelField = "url" | "model";
export const JUDGE_MODEL_FIELDS: readonly JudgeModelField[] = ["url", "model"];

/** The line under Save for a 400 part that names no field on screen: the server's own words never show. */
export const REFUSED_MODEL = "Warden refused this model. Check each field and try again.";

/** The longest model name the contract takes. */
const MODEL_NAME_MAX = 200;

/** A model name's sentence, by the words the server's check gives. */
function modelNameSentence(said: string): string {
  if (said === "is empty") return "Add a model name.";
  if (said === "is only spaces") return "A model name can't be only spaces.";
  if (said.startsWith("is over ")) {
    return `A model name can be at most ${MODEL_NAME_MAX} characters.`;
  }
  if (said === "holds a control character") {
    return "A model name can't hold a control character, such as a tab or a line break.";
  }
  return "Warden doesn't take this model name. Check it and try again.";
}

/**
 * The server's 400 for a save (`refusedBody`'s `<path>: <words>` parts, joined by `; `), read into a sentence by URL or
 * Model name. The URL rule's reason ("its scheme isn't https") is already a plain sentence about the URL, so it shows as
 * it comes, without its code name. A part that names no field on screen is `general`'s line under Save instead.
 */
export const judgeModelRefusal = (words: string) =>
  readRefusal<JudgeModelField>(
    words,
    (path, said) => {
      if (path === "local_model.url") return [["url", said]];
      if (path === "local_model.model") return [["model", modelNameSentence(said)]];
      return [];
    },
    REFUSED_MODEL,
  );

/**
 * `PUT /api/judge/model` with `local_model` (null clears it), once /api/me says the session is in `team` and with the
 * token that answer was asked with (`confirmTeam`), as the hook's changes are: a change is never sent for the Team
 * just left. The answer is the Team's setting after it.
 */
export async function setJudgeModel(
  getToken: GetToken,
  team: string | null,
  localModel: JudgeModelChange["local_model"],
): Promise<JudgeModelChangeResult> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  const res = await callWarden(inTeam.getToken, JUDGE_MODEL_PATH, {
    method: "PUT",
    body: { local_model: localModel },
  });
  if (!(res instanceof Response)) return res;
  if (res.status === 400) return { kind: "invalid", words: (await serverError(res)) ?? "" };
  const refusal = await refusalOf(res, "The Judge's model wasn't changed.");
  if (refusal !== undefined) return refusal;
  const body = await parsed(res, JudgeModelBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "set", body };
}
