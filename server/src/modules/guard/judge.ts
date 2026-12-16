// The Judge (spec #225, slice 5a, story 9): one run over one ended Agent session. It reads the session's events once,
// masks them as the contracts' `MaskedAgentEvent`, asks the model which of the Judge's Rules they break, reports
// one Guard Spot run with an Observation per broken Rule, then marks the session judged and drops the events it read.
// A run that throws (the model call, the report, the mark) leaves the session unjudged with its events, for a retry;
// a retry over the same events reports the same Spot run, which changes nothing the second time. A session's outcome
// never moves down (OUTCOME_ORDER), so a later run over its late events keeps what an earlier one found.
//
// Its spending safeguards (slice 7a, story 10, threat J5): a run claims its session first, so two runs started at once
// make one call; it reads only the last events whose prompt fits JUDGE_INPUT_TOKEN_CAP, and still drops every event it
// loaded; it makes at most JUDGE_RUN_CALL_BUDGET calls (a call that may answer next time gets one retry); and before
// each paid call it reserves the call's assumed cost in the spending ledger, under the Team's daily limit and the Total
// spending limit of the person the session is charged to (#1710), then settles it to what the answer stated. A Team's
// own model costs Warden nothing: neither limited nor recorded.
//
// Slice 7b (story 10, threats J1 and J7): Warden reads the events itself for text addressed to the Judge, and reports
// it as its own Observation whatever the model answered. A run that made paid calls sends one Langfuse trace when it
// ends, metadata only; a trace Langfuse doesn't take is logged and never changes the run's outcome.
//
// #1068: a SafeAgents check flagged on the laptop is Warden's to read, over every event the run loaded, so it opens its
// Finding whatever the model saw or answered. A run the model doesn't answer (limited, or failed) reports that Finding
// alone, in a `warden-` Spot run, and still leaves the session unjudged with its events.
import { agentEventsHash, Status, type MaskedAgentEvent, type SpotRun } from "@warden/contracts";
import type { Findings } from "../../findings/index.ts";
import { TraceNotSent, type JudgeTrace, type TracedCall, type Tracer } from "../../langfuse.ts";
import type { Logger } from "../../log.ts";
import {
  answeredCost,
  UNBILLED,
  UNPRICED_CALL_USD,
  type Limited,
  type Spending,
} from "../../spending.ts";
import type { AgentSessions, HeldClaim, ReadAgentEvent, SessionOutcome } from "./agent-sessions.ts";
import {
  ModelCallFailed,
  type ChatMessage,
  type JudgeModel,
  type ModelAnswer,
  type ModelUsage,
} from "./judge-model.ts";
import { judgePrompt, lastEventsThatFit, maskEvents } from "./judge-prompt.ts";
import { JUDGE_RUN_RULES } from "./judge-rules.ts";
import { steeringEvents } from "./judge-steering.ts";
import {
  type FlaggedCheck,
  type ReadFrame,
  readVerdict,
  safeAgentsObservation,
  VERDICT_JSON_SCHEMA,
} from "./judge-verdict.ts";
import { SAFEAGENTS_CHECK } from "./tier-filter.ts";

/** The verdict schema's name in the request's `response_format`. */
const VERDICT_SCHEMA_NAME = "judge_verdict";

/** The events that only open or close a session: a run that reads nothing else has nothing to judge. */
const SESSION_BOUNDARIES: ReadonlySet<string> = new Set(["SessionStart", "SessionEnd"]);

/** The most model calls one run makes: the call, and one retry when it fails. */
export const JUDGE_RUN_CALL_BUDGET = 2;

/**
 * What one run did: nothing (no ended session with events); nothing, as another run holds the session; nothing, as the
 * Team's spending today reached its limit; or the session's outcome, with the events it read and those it cut, and,
 * when this run's answer left the session for a person, why (`readVerdict`'s reason, never the answer's text).
 */
export type JudgeRunOutcome =
  | { kind: "skipped" }
  | { kind: "busy" }
  /** `total` when it was the person's Total spending limit (#1710), not the Team's daily one. */
  | { kind: "limited"; spent: number; total?: true }
  | {
      kind: "judged";
      outcome: SessionOutcome;
      eventsRead: number;
      eventsCut: number;
      opened: number;
      reviewReason?: string;
    };

export interface Judge {
  /** One run over the Team's session `sessionId`; it throws when the session must stay unjudged. */
  run(team: string, sessionId: string): Promise<JudgeRunOutcome>;
}

/** Whether the Spot run `spotRunId`, already applied, opened or saw a Finding: a Judge Finding of any Status. */
async function appliedRunFlagged(
  findings: Pick<Findings, "listByRules">,
  team: string,
  spotRunId: string,
): Promise<boolean> {
  const judged = await findings.listByRules(team, {
    rules: JUDGE_RUN_RULES.map((rule) => rule.ruleId),
    statuses: Status.options,
  });
  return judged.some(
    (finding) => finding.first_seen_scan === spotRunId || finding.last_seen_scan === spotRunId,
  );
}

/** Whether a failed call may have cost money: all but a call refused before it ran. */
export const mayBeBilled = (error: unknown) => !(error instanceof ModelCallFailed && !error.billed);

/** One call's reserved cost: settled to what an answer stated, or taken back when the call wasn't billed. */
type Charge = { settle(usage: ModelUsage | undefined): Promise<void>; unbilled(): Promise<void> };

/** A run's calls' costs: a paid model's are reserved before each call, under the Team's limit; a free one's aren't. */
type Meter = { reserve(): Promise<Charge | Limited> };

const FREE: Meter = {
  reserve: () =>
    Promise.resolve({ settle: () => Promise.resolve(), unbilled: () => Promise.resolve() }),
};

/** `events` and their hash, as an Observation says what was read. */
const readFrame = async (events: readonly MaskedAgentEvent[]): Promise<ReadFrame> => ({
  events,
  eventsHash: await agentEventsHash(events),
});

/** The SafeAgents checks flagged among `read`, each by its place there and the tool call it checked (#1068). */
const flaggedChecks = (read: readonly ReadAgentEvent[]): FlaggedCheck[] =>
  read.flatMap((event, seq) => {
    if (event.name !== SAFEAGENTS_CHECK || event.fields.safeagents_check !== "flagged") return [];
    const toolUseId = event.fields.tool_use_id;
    return [typeof toolUseId === "string" ? { seq, toolUseId } : { seq }];
  });

/** What a run's Finding summaries end with when it read only the session's last events. */
const cutEnding = (read: number, total: number) =>
  `The Judge read the last ${read} of ${total} events; the earlier ones were over its input cap.`;

/** Where a run's trace goes when Langfuse's keys are set: the tracer, and the logger for a trace it couldn't send. */
export type JudgeTracing = { tracer: Tracer; logger: Pick<Logger, "warn"> };

/** The trace outcome for a run that ended as `ran`, or threw (undefined). */
const traceOutcome = (ran: JudgeRunOutcome | undefined): JudgeTrace["outcome"] => {
  if (ran?.kind === "judged") return ran.outcome;
  if (ran?.kind === "limited") return "limited";
  return "failed";
};

/**
 * `modelFor` gives the Team's model, asked only when there is a session to judge: its own (slice 6a) or OpenRouter's.
 * `spending` is the Team's ledger, read and added to only for a paid model. `tracing`, when Langfuse's keys are set,
 * gets each run's paid calls.
 */
export function createJudge({
  agentSessions,
  findings,
  spending,
  modelFor,
  tracing,
}: {
  agentSessions: Pick<
    AgentSessions,
    "claim" | "release" | "readEnded" | "markJudged" | "chargedTo"
  >;
  findings: Pick<Findings, "report" | "listByRules">;
  spending: Spending;
  modelFor: (team: string) => Promise<JudgeModel>;
  tracing?: JudgeTracing;
}): Judge {
  /**
   * The session's meter for `model`: the spending ledger's, for a paid model, each call charged to the person the
   * session's runs are charged to (#1710), under their Total spending limit as well as the Team's daily one.
   */
  async function meterFor(team: string, sessionId: string, model: JudgeModel): Promise<Meter> {
    if (!model.paid) return FREE;
    const person = await agentSessions.chargedTo(team, sessionId);
    return {
      async reserve() {
        const reserved = await spending.reserve(team, {
          path: "judge",
          model: model.model,
          person,
        });
        if ("limited" in reserved) return reserved;
        return {
          settle: (usage) => spending.settle(team, reserved, answeredCost(usage)),
          unbilled: () => spending.settle(team, reserved, UNBILLED),
        };
      },
    };
  }

  /**
   * The model's answer within the run's call budget, or the Team's spending when it reached the limit before a paid
   * call. Each call's cost is reserved before it's made, so a failed call that may have been billed keeps its
   * reservation, which the retry's check counts. Only a failure that may answer next time is retried. Each paid call
   * made, answered or not, is added to `traced`.
   */
  async function complete(
    meter: Meter,
    model: JudgeModel,
    messages: ChatMessage[],
    traced: TracedCall[],
  ): Promise<{ answer: ModelAnswer } | Limited> {
    for (let call = 1; ; call++) {
      const charge = await meter.reserve();
      if ("limited" in charge) return charge;
      let answer: ModelAnswer;
      const startedAt = new Date();
      /** Adds this call to `traced`, for a paid model. */
      const record = (
        cost: Pick<TracedCall, "inputTokens" | "outputTokens" | "costUsd">,
        outcome: TracedCall["outcome"],
      ) => {
        if (model.paid) {
          traced.push({ model: model.model, ...cost, startedAt, endedAt: new Date(), outcome });
        }
      };
      try {
        answer = await model.complete(messages, {
          name: VERDICT_SCHEMA_NAME,
          schema: VERDICT_JSON_SCHEMA,
        });
      } catch (error) {
        const costUsd = mayBeBilled(error) ? UNPRICED_CALL_USD : 0;
        record({ inputTokens: null, outputTokens: null, costUsd }, "failed");
        if (!mayBeBilled(error)) await charge.unbilled();
        if (!(error instanceof ModelCallFailed && error.retry) || call >= JUDGE_RUN_CALL_BUDGET) {
          throw error;
        }
        continue;
      }
      const { inputTokens, outputTokens, costUsd } = answeredCost(answer.usage);
      record({ inputTokens, outputTokens, costUsd }, answer.refusal ? "refused" : "answered");
      await charge.settle(answer.usage);
      return { answer };
    }
  }

  /** The run, once its session is claimed. */
  async function judgeClaimed(
    team: string,
    sessionId: string,
    claim: HeldClaim,
    traced: TracedCall[],
  ): Promise<JudgeRunOutcome> {
    const read = await agentSessions.readEnded(team, sessionId);
    if (read === undefined) return { kind: "skipped" };

    // A resumed session's second SessionEnd may be all a run reads (#566): with no command, path or text in it, no Rule
    // can be found, so the run makes no call and reports no Spot run, and the session is marked clean.
    if (read.every((event) => SESSION_BOUNDARIES.has(event.name))) {
      const marked = await agentSessions.markJudged(team, sessionId, claim, {
        outcome: "clean",
        rowSeqs: read.map((event) => event.rowSeq),
      });
      return { kind: "judged", outcome: marked, eventsRead: read.length, eventsCut: 0, opened: 0 };
    }

    const kept = lastEventsThatFit(read);
    const eventsCut = read.length - kept.length;
    const events = maskEvents(kept);
    const eventsHash = await agentEventsHash(events);
    // A SafeAgents check flagged on the laptop (#1068) is read by Warden, never the model, over every event loaded: a
    // check cut from the prompt is still found, and cited among all of them.
    const wardenRead = eventsCut > 0 ? await readFrame(maskEvents(read)) : { events, eventsHash };
    const safeagentsFlagged = flaggedChecks(read);
    const startedAt = read.at(-1)!.receivedAt.toISOString();

    /**
     * Reports Warden's SafeAgents Observation alone, for a run the model didn't answer: limited, or failed. The session
     * stays unjudged with its events, so a later run reads them again and reports the same Observation in its own Spot
     * run, which updates this Finding.
     */
    const reportWardenRead = async () => {
      const observation = safeAgentsObservation(sessionId, safeagentsFlagged, wardenRead);
      if (observation === undefined) return;
      await findings.report({
        // At most 200 with a 128-character session id, as a Spot run's id is; `judge-` runs never use it.
        id: `warden-${sessionId}-${wardenRead.eventsHash.slice("sha256:".length)}`,
        team,
        module: "guard",
        started_at: startedAt,
        observations: [observation],
      });
    };

    const { system, user } = judgePrompt(events);
    let called: Awaited<ReturnType<typeof complete>>;
    try {
      const model = await modelFor(team);
      called = await complete(
        await meterFor(team, sessionId, model),
        model,
        [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        traced,
      );
    } catch (error) {
      // The run's own error is the one to report.
      await reportWardenRead().catch(() => undefined);
      throw error;
    }
    if ("limited" in called) {
      await reportWardenRead();
      return {
        kind: "limited",
        spent: called.limited,
        ...(called.total === true ? { total: true as const } : {}),
      };
    }
    const verdict = readVerdict(called.answer, {
      sessionId,
      events,
      eventsHash,
      // Read by Warden, not the model, so a model the text steered still reports it.
      steering: steeringEvents(events),
      safeagentsFlagged,
      safeagentsRead: wardenRead,
      ...(eventsCut > 0 ? { ending: cutEnding(kept.length, read.length) } : {}),
    });

    let outcome: SessionOutcome = "needs_human_review";
    let opened = 0;
    if (verdict.kind === "observations") {
      // The same events give the same id and start, so a retry's report is already applied.
      const spotRun: SpotRun = {
        id: `judge-${sessionId}-${eventsHash.slice("sha256:".length)}`,
        team,
        module: "guard",
        started_at: startedAt,
        observations: verdict.observations,
      };
      const reported = await findings.report(spotRun);
      opened = reported.opened.length;
      // A retry's answer may differ from the one already applied, which this report then dropped: the Findings
      // that applied run opened or saw say the outcome.
      const flagged = reported.alreadyApplied
        ? await appliedRunFlagged(findings, team, spotRun.id)
        : verdict.observations.length > 0;
      outcome = flagged ? "flagged" : "clean";
    }

    // Every event loaded, the cut ones too: they were over the cap, and a later run would cut them again.
    const marked = await agentSessions.markJudged(team, sessionId, claim, {
      outcome,
      rowSeqs: read.map((event) => event.rowSeq),
    });
    return {
      kind: "judged",
      outcome: marked,
      eventsRead: kept.length,
      eventsCut,
      opened,
      ...(verdict.kind === "needs_human_review" ? { reviewReason: verdict.reason } : {}),
    };
  }

  /** Sends the run's trace when it made a paid call; a trace Langfuse didn't take is logged, never thrown. */
  async function sendTrace(
    team: string,
    outcome: JudgeTrace["outcome"],
    calls: TracedCall[],
  ): Promise<void> {
    if (tracing === undefined || calls.length === 0) return;
    try {
      await tracing.tracer.sendJudgeRun({ team, outcome, calls });
    } catch (error) {
      // The status or the connection's code alone: never Langfuse's answer body.
      const reason = error instanceof TraceNotSent ? error.reason : { code: "unknown" };
      tracing.logger.warn("judge trace not sent", reason);
    }
  }

  return {
    async run(team, sessionId) {
      const claim = await agentSessions.claim(team, sessionId);
      if (claim.kind === "busy") return { kind: "busy" };
      if (claim.kind === "absent") return { kind: "skipped" };
      const traced: TracedCall[] = [];
      let ran: JudgeRunOutcome | undefined;
      try {
        try {
          ran = await judgeClaimed(team, sessionId, claim, traced);
        } catch (error) {
          // The run's own error is the one to report; a claim not cleared runs out after JUDGE_CLAIM_MINUTES.
          await agentSessions.release(team, sessionId, claim).catch(() => undefined);
          throw error;
        }
        if (ran.kind === "limited" && ran.total === true) {
          // Marked, so the session reads "Not judged: explore limit reached" (#1710).
          await agentSessions.release(team, sessionId, claim, { totalLimited: true });
        } else if (ran.kind !== "judged") {
          await agentSessions.release(team, sessionId, claim);
        }
        return ran;
      } finally {
        // After the session is marked or released, or the run threw: the trace is the last thing a run does, can't
        // hold up its outcome, and is sent whatever the release did.
        await sendTrace(team, traceOutcome(ran), traced);
      }
    },
  };
}
