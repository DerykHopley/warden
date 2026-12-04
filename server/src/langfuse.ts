// Langfuse traces, metadata only (spec #225, slice 7b, threat J7; spec #1072, Q13): what the Judge's runs and Ask
// Warden's questions cost and how they went, for the owner to watch spending and failures.
//
// One POST to Langfuse's OpenTelemetry endpoint as OTLP/HTTP JSON, with Basic auth: no SDK and no exporter (Langfuse's
// older ingestion API is sunset on Langfuse Cloud). Each body is built field by field from `JudgeTrace` or
// `ChatTrace`, which hold only the Team id, the outcome (and for a question, the focused Finding's module and Rule id),
// and each call's model, tokens, cost, times and (for a question's agent) the names of the tools it asked for: never a
// tool's arguments or results, a prompt, an event, a question, an answer, a summary, a session
// id, a Finding's record or id, a developer or a person, so nothing else handed to it can be sent.
import { randomBytes } from "node:crypto";
import { callJson, CallFailed, failureCode, type Fetch } from "./http-call.ts";

/** How long one trace may take to send: a run or a question never waits longer on Langfuse. */
export const TRACE_TIMEOUT_MS = 5_000;

/** Langfuse's EU region, the default base URL. */
export const DEFAULT_LANGFUSE_BASE_URL = "https://cloud.langfuse.com";

/**
 * The keys and base URL `judgeSettings` and `loadConfig` read from LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and
 * LANGFUSE_BASE_URL.
 */
export type LangfuseSettings = { publicKey: string; secretKey: string; baseUrl: string };

/** One model call of a run: its model, tokens (null when unstated), cost in dollars, times and how it ended. */
export type TracedCall = {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  startedAt: Date;
  endedAt: Date;
  outcome: "answered" | "refused" | "failed";
  /**
   * An Ask Warden agent call's tools (#1157): the names of the tools it asked for, empty when none, sent as the
   * generation's metadata; never their arguments or results. The Judge's calls have none, and send none.
   */
  tools?: readonly string[];
};

/** One Judge run that made at least one call: its Team, its outcome and its calls, in order. */
export type JudgeTrace = {
  team: string;
  outcome: "flagged" | "clean" | "needs_human_review" | "limited" | "failed";
  calls: readonly TracedCall[];
};

/**
 * One Ask Warden question that reached the spending reservation: its Team, the focused Finding's module and Rule id,
 * its outcome, and its calls (none when the Team's daily limit refused it), each with the tool names it asked for (#1157).
 */
export type ChatTrace = {
  team: string;
  module: string;
  rule: string;
  outcome: "answered" | "refused" | "limited" | "failed";
  calls: readonly TracedCall[];
};

/** Why a trace wasn't sent: Langfuse's answer's status, or the connection's error code (`timeout` for a timeout). */
export type NotSentReason = { status: number } | { code: string };

/** A trace Langfuse didn't take; its `reason` is safe to log as is, never holding Langfuse's answer body. */
export class TraceNotSent extends Error {
  override name = "TraceNotSent";
  readonly reason: NotSentReason;
  constructor(reason: NotSentReason) {
    super(
      "status" in reason
        ? `Langfuse answered ${reason.status}`
        : `the trace wasn't sent: ${reason.code}`,
    );
    this.reason = reason;
  }
}

export interface Tracer {
  /** Sends the run's trace; throws TraceNotSent when Langfuse didn't take it. */
  sendJudgeRun(trace: JudgeTrace): Promise<void>;
  /** Sends the question's trace; throws TraceNotSent when Langfuse didn't take it. */
  sendChatQuestion(trace: ChatTrace): Promise<void>;
}

type Attribute = { key: string; value: { stringValue: string } };
const attribute = (key: string, value: string): Attribute => ({
  key,
  value: { stringValue: value },
});

const nanos = (at: Date) => (BigInt(at.getTime()) * 1_000_000n).toString();
const hexId = (bytes: number) => randomBytes(bytes).toString("hex");

/**
 * The OTLP/HTTP JSON body: a root span `root` holding the trace's `metadata`, and a generation span `call` per call
 * under it, all under the scope `scope`.
 */
function otlpBody({
  root: rootName,
  call: callName,
  scope,
  metadata,
  calls: traced,
}: {
  root: string;
  call: string;
  scope: string;
  metadata: Attribute[];
  calls: readonly TracedCall[];
}) {
  const traceId = hexId(16);
  const rootId = hexId(8);
  const calls = traced.map((call) => ({
    traceId,
    spanId: hexId(8),
    parentSpanId: rootId,
    name: callName,
    kind: 1,
    startTimeUnixNano: nanos(call.startedAt),
    endTimeUnixNano: nanos(call.endedAt),
    attributes: [
      attribute("langfuse.observation.type", "generation"),
      attribute("langfuse.observation.model.name", call.model),
      attribute(
        "langfuse.observation.usage_details",
        JSON.stringify({
          ...(call.inputTokens === null ? {} : { input: call.inputTokens }),
          ...(call.outputTokens === null ? {} : { output: call.outputTokens }),
        }),
      ),
      attribute("langfuse.observation.cost_details", JSON.stringify({ total: call.costUsd })),
      attribute("langfuse.observation.metadata.outcome", call.outcome),
      ...(call.tools === undefined
        ? []
        : [attribute("langfuse.observation.metadata.tools", JSON.stringify([...call.tools]))]),
    ],
  }));
  const root = {
    traceId,
    spanId: rootId,
    name: rootName,
    kind: 1,
    startTimeUnixNano: calls[0]?.startTimeUnixNano ?? nanos(new Date()),
    endTimeUnixNano: calls.at(-1)?.endTimeUnixNano ?? nanos(new Date()),
    attributes: [attribute("langfuse.trace.name", rootName), ...metadata],
  };
  return {
    resourceSpans: [
      {
        resource: { attributes: [attribute("service.name", "warden")] },
        scopeSpans: [{ scope: { name: scope }, spans: [root, ...calls] }],
      },
    ],
  };
}

/** The Judge run's body: `judge-run`, holding the Team and the run's outcome, with a `judge-call` per call. */
const judgeBody = (trace: JudgeTrace) =>
  otlpBody({
    root: "judge-run",
    call: "judge-call",
    scope: "warden-judge",
    metadata: [
      attribute("langfuse.trace.metadata.team", trace.team),
      attribute("langfuse.trace.metadata.outcome", trace.outcome),
    ],
    calls: trace.calls,
  });

/**
 * The question's body: `ask-warden-question`, holding the Team, the outcome and the Finding's module and Rule id, with
 * an `ask-warden-call` per call.
 */
const chatBody = (trace: ChatTrace) =>
  otlpBody({
    root: "ask-warden-question",
    call: "ask-warden-call",
    scope: "warden-chat",
    metadata: [
      attribute("langfuse.trace.metadata.team", trace.team),
      attribute("langfuse.trace.metadata.outcome", trace.outcome),
      attribute("langfuse.trace.metadata.module", trace.module),
      attribute("langfuse.trace.metadata.rule", trace.rule),
    ],
    calls: trace.calls,
  });

/** Langfuse's OTLP trace endpoint under `baseUrl`, keeping any path it has (a self-hosted Langfuse under `/langfuse`). */
const tracesUrl = (baseUrl: string) =>
  new URL("api/public/otel/v1/traces", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();

/** The tracer for Langfuse at `baseUrl`; tests hand it a fake `fetch` and a short timeout. */
export function createTracer({
  publicKey,
  secretKey,
  baseUrl,
  fetch = globalThis.fetch,
  timeoutMs = TRACE_TIMEOUT_MS,
}: LangfuseSettings & { fetch?: Fetch; timeoutMs?: number }): Tracer {
  const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`;
  const url = tracesUrl(baseUrl);

  /** Posts one trace's body; throws TraceNotSent when Langfuse didn't take it. */
  async function send(step: string, body: unknown): Promise<void> {
    let answer;
    try {
      answer = await callJson(fetch, {
        step,
        url,
        init: {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
            // Without it, Langfuse may take up to 10 minutes to show the trace.
            "x-langfuse-ingestion-version": "4",
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
      });
    } catch (error) {
      // An answer came before its body was lost: a 2xx means Langfuse took the trace.
      if (error instanceof CallFailed && error.status !== undefined) {
        if (error.status >= 200 && error.status < 300) return;
        throw new TraceNotSent({ status: error.status });
      }
      throw new TraceNotSent({ code: failureCode(error) ?? "unknown" });
    }
    if (!answer.ok) throw new TraceNotSent({ status: answer.status });
  }

  return {
    sendJudgeRun: (trace) => send("send the Judge's trace", judgeBody(trace)),
    sendChatQuestion: (trace) => send("send Ask Warden's trace", chatBody(trace)),
  };
}
