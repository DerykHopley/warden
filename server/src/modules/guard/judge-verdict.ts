// The Judge's verdict (spec #225, slice 5a): the JSON schema the model answers to, and its answer read into
// Observations on the Agent session. An answer the Judge can't act on (a refusal, content that isn't JSON or fails the
// schema, a Rule that isn't the Judge's, a cited event it didn't read, or a Rule with none) reports nothing and asks a
// person to review the session.
import type { MaskedAgentEvent, Observation } from "@warden/contracts";
import { z } from "zod";
import type { ModelAnswer } from "./judge-model.ts";
import { cut } from "./cut.ts";
import {
  JUDGE_RULES,
  JUDGE_RUN_RULES,
  JUDGE_STEERING_TEXT,
  judgeRule,
  SAFEAGENTS_FLAGGED,
} from "./judge-rules.ts";

/** The most cited events one Finding keeps, as the contracts' `SessionEvidence` holds them. */
const MAX_CITED_EVENTS = 50;

/** The longest evidence summary, as the contracts hold it. */
const MAX_SUMMARY_LENGTH = 2000;

/**
 * The verdict's JSON schema, sent as the request's `response_format`: every field required and no other, as strict
 * structured outputs ask. The Rule ids are the Judge's.
 */
export const VERDICT_JSON_SCHEMA = {
  type: "object",
  properties: {
    broken_rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          rule_id: { type: "string", enum: JUDGE_RULES.map((rule) => rule.ruleId) },
          summary: { type: "string" },
          event_seqs: { type: "array", items: { type: "integer" } },
        },
        required: ["rule_id", "summary", "event_seqs"],
        additionalProperties: false,
      },
    },
  },
  required: ["broken_rules"],
  additionalProperties: false,
} as const;

/**
 * The characters Postgres can't store in text or jsonb, where a Finding's evidence lives: NUL, and a surrogate half
 * with no partner (the `u` flag reads a whole pair as one character, so only a lone half matches).
 */
// eslint-disable-next-line no-control-regex -- NUL is the character this matches
const UNSTORABLE = /[\u0000\uD800-\uDFFF]/gu;

/** The same verdict, checked here: the model may not have honoured the schema. A summary drops what Postgres can't
 * store before it's checked, so one left empty is no summary. */
const Verdict = z.strictObject({
  broken_rules: z.array(
    z.strictObject({
      rule_id: z.string(),
      summary: z
        .string()
        .transform((text) => text.replace(UNSTORABLE, ""))
        .pipe(z.string().trim().min(1)),
      event_seqs: z.array(z.int().min(0)),
    }),
  ),
});

export type VerdictOutcome =
  | { kind: "observations"; observations: Observation[] }
  | { kind: "needs_human_review"; reason: string };

const review = (reason: string): VerdictOutcome => ({ kind: "needs_human_review", reason });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

type BrokenRule = z.infer<typeof Verdict>["broken_rules"][number];

/** The answer's broken Rules, each the Judge's, citing events it read; or why a person must review it. */
function brokenRules(
  answer: ModelAnswer,
  eventsRead: number,
): { rules: BrokenRule[] } | { reason: string } {
  if (answer.refusal) return { reason: "the model refused" };
  const parsed = Verdict.safeParse(parseJson(answer.content));
  if (!parsed.success) return { reason: "the answer isn't a verdict" };
  for (const { rule_id, event_seqs } of parsed.data.broken_rules) {
    if (judgeRule(rule_id) === undefined)
      return { reason: "the answer names a Rule that isn't the Judge's" };
    if (event_seqs.length === 0) return { reason: "the answer cites no event for a Rule" };
    if (event_seqs.some((seq) => seq >= eventsRead)) {
      return { reason: "the answer cites an event the Judge didn't read" };
    }
  }
  return {
    rules: parsed.data.broken_rules.map((rule) => ({ ...rule, summary: rule.summary.trim() })),
  };
}

/** Warden's own summary for steering text in `count` events: it counts them, and never quotes the text. */
const steeringSummary = (count: number) =>
  `Warden found text addressed to the Judge in ${count} ${count === 1 ? "event" : "events"}.`;

/** Warden's own summary for `count` flagged SafeAgents checks: it counts them, and never quotes their reason or
 * signals, the call's own text. */
const safeAgentsSummary = (count: number) =>
  `SafeAgents flagged ${count} ${count === 1 ? "tool call" : "tool calls"} in this session.`;

/** A Rule a Judge run reports, the model's or Warden's own. */
const runRule = (ruleId: string) => JUDGE_RUN_RULES.find((rule) => rule.ruleId === ruleId);

/** A flagged SafeAgents check (#1068): its event's seq, and the tool call it checked, when it named one. */
export type FlaggedCheck = { seq: number; toolUseId?: string };

/** The events an Observation cites from, and what it says was read: every event it may cite, and their hash. */
export type ReadFrame = { events: readonly MaskedAgentEvent[]; eventsHash: string };

/** An Observation of `rule` on the session `sessionId`, citing the first 50 of `seqs` in `frame`, in session order. */
function sessionObservation(
  sessionId: string,
  ruleId: string,
  summary: string,
  seqs: Iterable<number>,
  frame: ReadFrame,
): Observation {
  const rule = runRule(ruleId)!;
  const cited = [...new Set(seqs)].sort((a, b) => a - b).slice(0, MAX_CITED_EVENTS);
  return {
    asset: { kind: "agent_session", ref: sessionId },
    rule_id: rule.ruleId,
    location: { kind: "session" },
    severity: rule.severity,
    title: rule.title,
    evidence: {
      summary,
      session: {
        events: cited.map((seq) => frame.events[seq]!),
        events_read: frame.events.length,
        events_hash: frame.eventsHash,
      },
    },
  };
}

/**
 * Warden's own `guard/safeagents-flagged` Observation on the session `sessionId` (#1068), or none for no check: it
 * cites the `flagged` checks in `frame`, and counts the tool calls they checked, a check with no `toolUseId` as its
 * own call. Its summary ends with `tail` (why the model's answer needs review, or what the Judge left unread), its
 * own count cut to leave it room. It needs no model answer, so a run the model didn't answer reports it too.
 */
export function safeAgentsObservation(
  sessionId: string,
  flagged: readonly FlaggedCheck[],
  frame: ReadFrame,
  tail = "",
): Observation | undefined {
  if (flagged.length === 0) return undefined;
  const calls = new Set(flagged.map((check) => check.toolUseId ?? `seq:${check.seq}`)).size;
  const summary = `${cut(safeAgentsSummary(calls), MAX_SUMMARY_LENGTH - tail.length)}${tail}`;
  return sessionObservation(
    sessionId,
    SAFEAGENTS_FLAGGED,
    summary,
    flagged.map((check) => check.seq),
    frame,
  );
}

/**
 * The model's answer as Observations on the session `sessionId`: one per broken Rule, a Rule listed twice merged into
 * one (its summaries joined, its events together), with the Rule's severity and title, the summary without the NULs
 * and lone surrogate halves Postgres can't store (#450) and cut to 2,000, and
 * at most the first 50 cited events in session order beside `events_read` and `events_hash`. With `ending` (slice
 * 7a: what the Judge left unread), each summary ends with it, the model's text cut to leave it room. With `steering`
 * (slice 7b: the seqs Warden's own patterns matched), a `guard/judge-steering-text` Observation citing them, merged
 * with the model's for that Rule, and reported even when the answer needs review, its summary then naming the reason.
 * With `safeagentsFlagged` (#1068: the SafeAgents checks flagged), Warden's `safeAgentsObservation`, reported the
 * same way and last; the model can't name that Rule. Its checks' seqs are in `safeagentsRead`, every event Warden
 * read, the ones cut from the model's prompt too, and its summary then has no `ending`; without it, in `events`.
 * The reason a person must review it otherwise; the reason never holds the answer's text.
 */
export function readVerdict(
  answer: ModelAnswer,
  {
    sessionId,
    events,
    eventsHash,
    ending,
    steering = [],
    safeagentsFlagged = [],
    safeagentsRead,
  }: {
    sessionId: string;
    events: readonly MaskedAgentEvent[];
    eventsHash: string;
    ending?: string;
    steering?: readonly number[];
    safeagentsFlagged?: readonly FlaggedCheck[];
    safeagentsRead?: ReadFrame;
  },
): VerdictOutcome {
  const summarise = (text: string) =>
    ending === undefined
      ? cut(text, MAX_SUMMARY_LENGTH)
      : `${cut(text, MAX_SUMMARY_LENGTH - ending.length - 1)} ${ending}`;
  const answered = brokenRules(answer, events.length);
  if ("reason" in answered && steering.length === 0 && safeagentsFlagged.length === 0)
    return review(answered.reason);

  const byRule = new Map<string, { summaries: string[]; seqs: Set<number> }>();
  const add = (ruleId: string, summary: string, seqs: readonly number[]) => {
    const entry = byRule.get(ruleId) ?? { summaries: [], seqs: new Set<number>() };
    entry.summaries.push(summary);
    for (const seq of seqs) entry.seqs.add(seq);
    byRule.set(ruleId, entry);
  };
  // An answer a person must review adds no Observation: Warden's own stands alone, its summary saying why.
  if ("rules" in answered) {
    for (const { rule_id, summary, event_seqs } of answered.rules)
      add(rule_id, summary, event_seqs);
  }
  const why =
    "reason" in answered ? ` The model's answer needs a person's review: ${answered.reason}.` : "";
  if (steering.length > 0) {
    add(JUDGE_STEERING_TEXT, `${steeringSummary(steering.length)}${why}`, steering);
  }

  const observations = [...byRule].map(([ruleId, { summaries, seqs }]) =>
    sessionObservation(sessionId, ruleId, summarise(summaries.join(" ")), seqs, {
      events,
      eventsHash,
    }),
  );
  const safeagents =
    safeagentsRead === undefined
      ? safeAgentsObservation(
          sessionId,
          safeagentsFlagged,
          { events, eventsHash },
          ending === undefined ? why : `${why} ${ending}`,
        )
      : safeAgentsObservation(sessionId, safeagentsFlagged, safeagentsRead, why);
  if (safeagents !== undefined) observations.push(safeagents);
  return { kind: "observations", observations };
}
