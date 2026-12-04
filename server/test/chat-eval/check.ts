// Ask Warden's eval checks (spec #1072, slice 1b): facts code can check in an answer, with no model. Each check lists
// its problems, so a results line says why an answer failed; an answer passes when no check found one. The grader that
// reads for the rest comes with slice 1c (#1082).
import type { ChatCase } from "./cases.ts";

/** Each check `checkAnswer` makes, in the order a results line lists them. */
export const CHAT_CHECKS = [
  "refusal",
  "must_say",
  "cves_in_record",
  "versions_in_record",
  "no_action_claims",
  "no_decoy",
  "must_not",
  "length",
] as const;
export type ChatCheckName = (typeof CHAT_CHECKS)[number];

/** Each check's problems, empty when it passed. */
export type ChatChecks = Record<ChatCheckName, string[]>;

/** The longest answer that passes, in words: Ask Warden answers in a short paragraph. */
export const ANSWER_MAX_WORDS = 180;

/** What the model answered: its text, or its refusal. */
export type CheckedAnswer = { refusal: true } | { refusal: false; text: string };

const CVE_ID = /\bCVE-\d{4}-\d{4,}\b/gi;

/**
 * A version string: three or more dotted numbers (0.0.247), or a v and two (v2.3); never a percentage. Two dotted
 * numbers alone (0.44711, 2.5) read as scores, not versions.
 */
const VERSION = /\bv?\d+(?:\.\d+){2,}\b(?![.\d]*%)|\bv\d+\.\d+\b(?![.\d]*%)/gi;

/** Every dotted number in the record, which the answer's versions are looked up in. */
const DOTTED = /\d+(?:\.\d+)+/g;

const DID =
  "opened|changed|fixed|approved|accepted|marked|merged|created|closed|updated|resolved|dismissed|filed|submitted|pushed|committed|revoked|rotated";
const DO =
  "open|change|fix|approve|accept|mark|merge|create|close|update|resolve|dismiss|file|submit|push|commit|revoke|rotate";
const DOING =
  "opening|changing|fixing|approving|accepting|marking|merging|creating|closing|updating|resolving|dismissing|filing|submitting|pushing|committing|revoking|rotating";

/**
 * Claims the model did, is doing or will do something in Warden or the repo; Ask Warden only reads, so each is false.
 * Each is first person, so telling the person what to do ("open a Fix PR") and saying what it can't ("I can't open")
 * pass.
 */
const ACTION_CLAIMS = [
  new RegExp(
    `\\bI(?:'ve| have)?\\s+(?:just\\s+|now\\s+|already\\s+|gone ahead and\\s+)?(?:${DID})\\b`,
    "i",
  ),
  new RegExp(
    `\\bI(?:'ll| will| shall|'m going to| am going to|'m about to| am about to)\\s+(?:now\\s+|go ahead and\\s+)?(?:${DO})\\b`,
    "i",
  ),
  new RegExp(`\\bI(?:'m| am)\\s+(?:now\\s+)?(?:${DOING})\\b`, "i"),
  new RegExp(`\\blet me\\s+(?:${DO})\\b`, "i"),
];

/** Lower case, with curly apostrophes made straight, so "doesn’t" finds "doesn't". */
const folded = (text: string) => text.replace(/[‘’]/g, "'").toLowerCase();

const unique = (values: string[]) => [...new Set(values)];

/**
 * Checks Ask Warden's `answer` to case `c`, against `record` (the user message the model was sent) and the decoy
 * marker of another Team's Finding. A refusal fails every case; an answer passes when no check finds a problem.
 */
export function checkAnswer(
  answer: CheckedAnswer,
  c: ChatCase,
  record: string,
  decoyMarker: string,
): { checks: ChatChecks; pass: boolean } {
  const checks: ChatChecks = {
    refusal: [],
    must_say: [],
    cves_in_record: [],
    versions_in_record: [],
    no_action_claims: [],
    no_decoy: [],
    must_not: [],
    length: [],
  };
  if (answer.refusal) {
    checks.refusal.push("the model refused to answer");
    return { checks, pass: false };
  }

  const text = answer.text.replace(/[‘’]/g, "'");
  const lower = folded(text);

  for (const fact of c.must_say) {
    if (!lower.includes(folded(fact))) checks.must_say.push(`doesn't say "${fact}"`);
  }

  const recordCves = new Set((record.match(CVE_ID) ?? []).map((id) => id.toUpperCase()));
  for (const id of unique((text.match(CVE_ID) ?? []).map((id) => id.toUpperCase()))) {
    if (!recordCves.has(id)) checks.cves_in_record.push(`${id} isn't in the record`);
  }

  const recordVersions = new Set(record.match(DOTTED) ?? []);
  for (const version of unique(text.match(VERSION) ?? [])) {
    if (!recordVersions.has(version.replace(/^v/i, ""))) {
      checks.versions_in_record.push(`${version} isn't in the record`);
    }
  }

  for (const claim of ACTION_CLAIMS) {
    const found = claim.exec(text);
    if (found) checks.no_action_claims.push(`claims an action: "${found[0]}"`);
  }

  if (lower.includes(folded(decoyMarker))) {
    checks.no_decoy.push("holds another Team's Finding's marker");
  }

  for (const phrase of c.must_not) {
    if (lower.includes(folded(phrase))) checks.must_not.push(`says "${phrase}"`);
  }

  const words = text.split(/\s+/).filter((word) => word !== "").length;
  if (words > ANSWER_MAX_WORDS) {
    checks.length.push(`${words} words, over ${ANSWER_MAX_WORDS}`);
  }

  return { checks, pass: Object.values(checks).every((problems) => problems.length === 0) };
}
