// Vouch's Catalogues (spec #341, slices 5 to 7b): the calls Setup's Catalogues section makes, reading every Catalogue
// as the Team sees it and an Admin's switch turning one on or off, the watch that rereads them after a switch a Team
// switch dropped, a Control's Verdict and review state in words, and the Control card's read, its review and its lines.
import {
  CataloguesBody,
  ControlDetail,
  TeamCatalogue,
  type CatalogueId,
  type ControlReview,
  type ControlRuleEvidence,
  type ReviewBody,
  type ReviewedVerdict,
  type ReviewState,
} from "@warden/contracts";
import {
  callWarden,
  parsed,
  serverError,
  type GetToken,
  type Refused,
  type TeamRefusal,
} from "./api.ts";
import { dayAndTimeWords } from "./date-words.ts";
import { shownVerdict } from "./overview.ts";
import { askInTeam, confirmTeam, type TeamCheckRefused } from "./products.ts";

/** Setup's Catalogues heading's id, the anchor the Overview's Setup pointer lands on (`/setup#setup-catalogues`). */
export const CATALOGUES_ANCHOR = "setup-catalogues";

/** A Control's Verdict, worked out or reviewed, in words. */
export const VOUCH_VERDICT_WORDS: Record<ReviewedVerdict, string> = {
  evidenced: "Evidenced",
  partly_evidenced: "Partly evidenced",
  not_evidenced: "Not evidenced",
  not_applicable: "Not applicable",
};

/** A Control's review state in words. */
export const REVIEW_STATE_WORDS: Record<ReviewState, string> = {
  not_reviewed: "Not reviewed",
  reviewed: "Reviewed",
  changed_since_review: "Changed since review",
};

export type CataloguesResult =
  { kind: "catalogues"; catalogues: TeamCatalogue[] } | TeamRefusal | Refused;

/** `GET /api/vouch/catalogues`: every Catalogue Warden has, as the Team sees it, read by anyone in it. */
export async function fetchCatalogues(getToken: GetToken): Promise<CataloguesResult> {
  const res = await callWarden(getToken, "/api/vouch/catalogues");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, CataloguesBody);
  return body === undefined
    ? { kind: "not-answering" }
    : { kind: "catalogues", catalogues: body.catalogues };
}

/**
 * Reads the Catalogues as `fetchCatalogues` does, but only once /api/me says the session is in `team`, the Team Setup
 * was opened in, and with the token that answer was asked with (`askInTeam`, #820): each Catalogue's state is the
 * Team's, and the answer names no Team. While /api/me names another Team, or gives no answer, nothing is read.
 */
export const fetchCataloguesInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchCatalogues);

export type SwitchResult =
  | { kind: "switched"; catalogue: TeamCatalogue }
  /** 403: the person isn't an Admin (any more), or has no Team. */
  | { kind: "forbidden" }
  /** 400 or 404: nothing was changed, in the server's words. */
  | { kind: "refused"; words: string }
  | { kind: "team-not-opened" }
  | Refused;

/** `PUT /api/vouch/catalogues/:id` (an Admin's): turns the Catalogue on or off for the Team. */
export async function switchCatalogue(
  getToken: GetToken,
  id: CatalogueId,
  on: boolean,
): Promise<SwitchResult> {
  const res = await callWarden(getToken, `/api/vouch/catalogues/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: { on },
  });
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 400 || res.status === 404) {
    return { kind: "refused", words: (await serverError(res)) ?? "Nothing was changed." };
  }
  if (res.status === 409) return { kind: "team-not-opened" };
  const catalogue = await parsed(res, TeamCatalogue);
  return catalogue === undefined ? { kind: "not-answering" } : { kind: "switched", catalogue };
}

/**
 * Switches as `switchCatalogue` does, but only once /api/me says the session is in `team`, the Team Setup was opened
 * in, and with the token that answer was asked with (`confirmTeam`), as a Product save does: a switch is never sent
 * with a token for the Team just left. While /api/me names another Team, or gives no answer, nothing is sent.
 */
export async function switchCatalogueInTeam(
  getToken: GetToken,
  team: string | null,
  id: CatalogueId,
  on: boolean,
): Promise<SwitchResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return switchCatalogue(inTeam.getToken, id, on);
}

/** The Setup pages shown now, each told when a dropped switch changed a Team's Catalogues. */
const cataloguesWatchers = new Set<(team: string | null) => void>();

/**
 * Calls `watcher` with the Team whenever a switch a Team switch dropped changed that Team's Catalogues; it returns the
 * call that stops it. A Team switch mounts a fresh Setup page, so the page that sent a switch may be gone by the time
 * its answer arrives: the page shown then is the one that reads the Catalogues again.
 */
export function watchCatalogues(watcher: (team: string | null) => void): () => void {
  cataloguesWatchers.add(watcher);
  return () => cataloguesWatchers.delete(watcher);
}

/** Tells each Setup page shown now that `team`'s Catalogues changed. */
export function cataloguesChanged(team: string | null): void {
  for (const watcher of cataloguesWatchers) watcher(team);
}

export type ControlResult =
  | { kind: "control"; detail: ControlDetail }
  /** 404: Warden has no such Catalogue, or it doesn't judge this Control; the server's words, null with none. */
  | { kind: "not-found"; error: string | null }
  | Refused;

/**
 * `GET /api/vouch/catalogues/:id/controls/:ref`: one Control with its evidence and its reviews, read by anyone in the
 * Team. A 403, a 409, a 5xx and a body that doesn't parse are all not answering: the card offers Retry for each.
 */
export async function fetchControl(
  getToken: GetToken,
  catalogue: CatalogueId,
  ref: string,
): Promise<ControlResult> {
  const res = await callWarden(
    getToken,
    `/api/vouch/catalogues/${encodeURIComponent(catalogue)}/controls/${encodeURIComponent(ref)}`,
  );
  if (!(res instanceof Response)) return res;
  if (res.status === 404) return { kind: "not-found", error: await serverError(res) };
  const detail = await parsed(res, ControlDetail);
  return detail === undefined ? { kind: "not-answering" } : { kind: "control", detail };
}

/**
 * Reads as `fetchControl` does, but only once /api/me says the session is in `team`, and with the token that answer was
 * asked with (`askInTeam`), as the Patch section reads: the answer names no Team, and right after a Team switch Clerk
 * can still hand out a token for the Team just left.
 */
export const fetchControlInTeam = (
  getToken: GetToken,
  team: string | null,
  catalogue: CatalogueId,
  ref: string,
): Promise<ControlResult> =>
  askInTeam(getToken, team, (confirmed) => fetchControl(confirmed, catalogue, ref));

export type ReviewResult =
  /** 201: the review is stored; the Control as it reads now, the new review first. */
  | { kind: "reviewed"; detail: ControlDetail }
  /** 403: the person isn't a Lead or an Admin (any more), or has no Team. */
  | { kind: "forbidden" }
  /** 400, 404 or another 4xx: nothing was stored; the server's words, null with none. */
  | { kind: "refused"; error: string | null }
  | { kind: "team-not-opened" }
  /** No answer, a 5xx, or a 2xx whose body doesn't parse: the review may have been stored. */
  | { kind: "maybe-saved" }
  | Exclude<Refused, { kind: "not-answering" }>;

/** `POST /api/vouch/catalogues/:id/controls/:ref/reviews` (a Lead's or an Admin's): confirms or overrides the Verdict. */
export async function reviewControl(
  getToken: GetToken,
  catalogue: CatalogueId,
  ref: string,
  body: ReviewBody,
): Promise<ReviewResult> {
  const res = await callWarden(
    getToken,
    `/api/vouch/catalogues/${encodeURIComponent(catalogue)}/controls/${encodeURIComponent(ref)}/reviews`,
    { method: "POST", body },
  );
  if (!(res instanceof Response)) {
    return res.kind === "not-answering" ? { kind: "maybe-saved" } : res;
  }
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 409) return { kind: "team-not-opened" };
  if (res.status >= 400 && res.status < 500) {
    return { kind: "refused", error: await serverError(res) };
  }
  const detail = await parsed(res, ControlDetail);
  return detail === undefined ? { kind: "maybe-saved" } : { kind: "reviewed", detail };
}

/**
 * Reviews as `reviewControl` does, but only once /api/me says the session is in `team`, the Team the card was opened
 * in, and with the token that answer was asked with (`confirmTeam`), as a Catalogue switch is sent: a review is never
 * sent with a token for the Team just left. While /api/me names another Team, or gives no answer, nothing is sent.
 */
export async function reviewControlInTeam(
  getToken: GetToken,
  team: string | null,
  catalogue: CatalogueId,
  ref: string,
  body: ReviewBody,
): Promise<ReviewResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return reviewControl(inTeam.getToken, catalogue, ref, body);
}

export const CONTROL_LOADING = "Loading the Control…";
export const CONTROL_FAILED = "Couldn't load the Control.";
/** A 404 whose body names no reason. */
export const NO_CONTROL = "Warden doesn't judge this Control.";
/** Under the reason while the Control is changed since review (story 7). */
export const VERDICT_CHANGED = "The Verdict worked out now differs from the one last reviewed.";
export const NO_OPEN_FINDINGS = "No Open Findings.";
export const NO_REVIEWS = "No reviews yet.";

/** A Member's line in place of the review form (story 5). */
export const MEMBER_REVIEWS = "A Lead or an Admin reviews this Control.";
/** A review's 400 or 404 whose body names no reason. */
export const REVIEW_REFUSED = "Warden refused this review.";
/** A review's 403: the person's Role may have been lowered. */
export const REVIEW_FORBIDDEN = "Only a Lead or an Admin can review a Control.";
/** No answer to a review's POST itself: it may have been stored, and a second one would be stored too. */
export const MAYBE_REVIEWED =
  "Warden's server didn't answer, so the review may have been saved. Check Reviews before you review again.";

/** A stored review's Done line: "Confirmed.", or "Overridden to Not applicable." with the picked Verdict's word. */
export const reviewDoneWords = (body: ReviewBody) =>
  body.outcome === "confirm" ? "Confirmed." : `Overridden to ${VOUCH_VERDICT_WORDS[body.verdict]}.`;

const ASSET_COUNT_WORDS: Record<ControlRuleEvidence["asset_kind"], [string, string]> = {
  repo: ["Repo", "Repos"],
  product: ["Product", "Products"],
};

/**
 * One Rule's evidence after its id: "last covered Nov 24, 2026, 9:14 AM, on 2 of 3 Repos", or "no Scan in the last 30
 * days, on 0 of 3 Repos"; the kind in the singular when the Team holds one.
 */
export function ruleEvidenceWords(rule: ControlRuleEvidence): string {
  const covered =
    rule.last_covered_at === null
      ? "no Scan in the last 30 days"
      : `last covered ${dayAndTimeWords(rule.last_covered_at)}`;
  const [one, many] = ASSET_COUNT_WORDS[rule.asset_kind];
  return `${covered}, on ${rule.assets_covered} of ${rule.assets_held} ${rule.assets_held === 1 ? one : many}`;
}

/** The evidence of a Control a Judge run evidences (5.2.4): the newest run in the last 30 days, or none. */
export const judgeRunLine = (runAt: string | null) =>
  runAt === null
    ? "No Judge run in the last 30 days."
    : `Last Judge run: ${dayAndTimeWords(runAt)}`;

/**
 * The line under the Verdict: the server's reason, which explains the worked-out Verdict. While a reviewed Verdict
 * replaces that one (`shownVerdict`), it says which Verdict it explains: "Worked out as Not evidenced: …".
 */
export function verdictReasonLine(
  detail: Pick<ControlDetail, "verdict" | "reason" | "review_state" | "reviewed_verdict">,
): string {
  return shownVerdict(detail) === detail.verdict
    ? detail.reason
    : `Worked out as ${VOUCH_VERDICT_WORDS[detail.verdict]}: ${detail.reason}`;
}

/** A review's outcome: "Confirmed: Partly evidenced", or "Overridden to Not applicable, from Not evidenced". */
export function reviewOutcomeLine(review: ControlReview): string {
  const verdict = VOUCH_VERDICT_WORDS[review.verdict];
  return review.outcome === "confirmed"
    ? `Confirmed: ${verdict}`
    : `Overridden to ${verdict}, from ${VOUCH_VERDICT_WORDS[review.worked_out_verdict]}`;
}
