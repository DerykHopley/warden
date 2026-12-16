// Feedback's calls (#1712): `POST /api/feedback` from the Feedback button, for anyone signed in; `GET /api/feedback` and
// `DELETE /api/feedback/:id` for the Operators, which answer 404 to everyone else, as the API does for no route.
import { FeedbackListBody, type FeedbackItem, type SendFeedbackBody } from "@warden/contracts";
import {
  callWarden,
  parsed,
  retryAfterOf,
  sentence,
  serverError,
  SIGN_IN_LIMIT_WORDS,
  tryAgainIn,
  waitWords,
  type GetToken,
  type Refused,
} from "./api.ts";

/** A refused send's line when the server gives no words. */
export const NOT_SENT = "Your Feedback couldn't be sent. Try again.";

/** What a feedback limit's 429 says was done too often when the server gives no words. */
const TOO_OFTEN = "pieces of Feedback this hour";

export type SendResult =
  /** 201: stored. */
  | { kind: "sent" }
  /** 400, the hour's limit (429) or a server failure: nothing stored, and `words` say why and what to do. */
  | { kind: "refused"; words: string }
  /** 401 or no answer; `too-many-attempts` is the sign-in check's 429, before the route answered. */
  | Refused;

/** `POST /api/feedback`: a piece of Feedback, the page it was sent from, and whether its sender may be contacted. */
export async function sendFeedback(
  getToken: GetToken,
  body: SendFeedbackBody,
): Promise<SendResult> {
  const res = await callWarden(getToken, "/api/feedback", { method: "POST", body, ownLimit: true });
  if (!(res instanceof Response)) return res;
  if (res.ok) return { kind: "sent" };
  const error = await serverError(res);
  if (res.status === 429) {
    const retryAfter = retryAfterOf(res);
    if (error === SIGN_IN_LIMIT_WORDS) return { kind: "too-many-attempts", retryAfter };
    return {
      kind: "refused",
      words:
        error === null
          ? tryAgainIn(retryAfter, TOO_OFTEN)
          : `${sentence(error)} Try again in ${waitWords(retryAfter)}.`,
    };
  }
  return { kind: "refused", words: error === null ? NOT_SENT : sentence(error) };
}

export type ListResult =
  | { kind: "listed"; feedback: FeedbackItem[] }
  /** 404: the person isn't an Operator; the page says there's no page here. */
  | { kind: "not-found" }
  /** Any other answer, or a body that doesn't read as the list. */
  | { kind: "failed" }
  | Refused;

/** `GET /api/feedback`: every piece, newest first, as the server orders them. */
export async function listFeedback(getToken: GetToken, signal?: AbortSignal): Promise<ListResult> {
  const res = await callWarden(getToken, "/api/feedback", { signal });
  if (!(res instanceof Response)) return res;
  if (res.status === 404) return { kind: "not-found" };
  if (!res.ok) return { kind: "failed" };
  const body = await parsed(res, FeedbackListBody);
  return body === undefined ? { kind: "failed" } : { kind: "listed", feedback: body.feedback };
}

export type DeleteResult =
  /** 204, or 404: the piece is gone, by this delete or an earlier one. */
  { kind: "deleted" } | { kind: "refused"; words: string } | Refused;

/** A refused delete's line when the server gives no words. */
export const NOT_DELETED = "The Feedback couldn't be deleted. Try again.";

/** `DELETE /api/feedback/:id`: removes the piece for good. */
export async function deleteFeedback(getToken: GetToken, id: string): Promise<DeleteResult> {
  const res = await callWarden(getToken, `/api/feedback/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!(res instanceof Response)) return res;
  if (res.ok || res.status === 404) return { kind: "deleted" };
  const error = await serverError(res);
  return { kind: "refused", words: error === null ? NOT_DELETED : sentence(error) };
}
