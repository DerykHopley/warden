// Ask Warden's route (spec #1072, slices 2a and 3a; ADR 0012), mounted by the app through `moduleRoutes`: a person in
// the Team asks about one of its Findings, and the answer streams back as NDJSON `ChatEvent`s from Ask Warden's agent
// (`createChatAgent`, #1157), which may read the Finding's Status history and Fix PR with its two tools between calls.
// The Team and the person come from the session only; the Finding, its CVE record and the tools' reads go through the
// Team's own connection. Each question is counted against the person's hourly limit before anything is read. Each call
// is reserved on the spending ledger's `chat` path under the chat's own daily limit, and charged to the person who
// asked under their Total spending limit across every Team (#1710), before it's made, never retried, and settled when
// it ends: the first before the answer begins, so a refused question is still a 429 or a 502; each
// later one inside the answer, so a limit or failure there ends it with a `failed` event, and none once the person has
// left. A ledger that can't reserve is the app's error, never the model's. A failure logs its step and status (or a
// tool's name) only, never the question, the record, a tool's result or the answer. Each question that reaches the
// reservation sends Langfuse one metadata-only trace (#1136, spec Q13) with a generation per call, after the answer's
// end event or before its 429 or 502, so it never delays or changes what the person gets. Each question continues the
// asking person's latest conversation (#1185, story 6): its earlier turns go before the question, and an answer that
// ends done is stored as its newest turn, through a checkpointer bound to that person in that Team.
import { randomUUID } from "node:crypto";
import {
  ChatQuestion,
  type ChatConversation,
  type ChatEvent,
  type ChatLimit,
  type ChatLimitedBody,
} from "@warden/contracts";
import { bodyLimit } from "hono/body-limit";
import type { MountRoutes } from "../../app.ts";
import { createAttemptLimit } from "../../attempt-limit.ts";
import { FindingNotFound, type Findings } from "../../findings/index.ts";
import { TraceNotSent, type ChatTrace, type TracedCall, type Tracer } from "../../langfuse.ts";
import type { Logger } from "../../log.ts";
import { refusedBody } from "../../refused-body.ts";
import {
  answeredCost,
  UNBILLED,
  UNPRICED_CALL_USD,
  type Reservation,
  type Settlement,
  type Spending,
} from "../../spending.ts";
import {
  ModelCallFailed,
  type AgentMessage,
  type ModelStream,
  type StreamedAnswer,
  type StreamingModel,
} from "../guard/judge-model.ts";
import type { FixPrs } from "../guard/fix-prs.ts";
import type { WriteGrants } from "../guard/write-grants.ts";
import type { PatchAssessments } from "../patch/assessment.ts";
import { createChatMessages, QuestionRefused } from "./answers.ts";
import {
  CHAT_TOOLS,
  chatTools,
  ConversationFailed,
  createChatAgent,
  fitHistory,
  readConversation,
  storedTurns,
  ToolFailed,
  type AgentCall,
  type ChatTools,
} from "./chat-agent.ts";
import type { ChatConversations } from "./chat-conversations.ts";
import { CHAT_AGENT_SYSTEM } from "./chat-prompt.ts";

/** The questions one person in a Team may ask in an hour, counted before the Finding is read, so refusals count. */
export const CHAT_QUESTIONS_PER_HOUR = 20;

const HOUR_MS = 60 * 60_000;

/**
 * The largest question body the route reads, in bytes; a bigger one is refused 413 before it's read whole. A question
 * at QUESTION_MAX_LENGTH fits even escaped at worst (12 bytes a character, as a `\u` surrogate pair), with room.
 */
export const CHAT_BODY_MAX_BYTES = 64 * 1024;

/** The 503 on a server with no OpenRouter key. */
export const CHAT_NOT_SET_UP = "Ask Warden isn't set up on this Warden";

/** The words of a call that failed: the `failed` event's after the stream began, the 502's before. */
export const CHAT_FAILED = "Warden's model didn't finish this answer. Try again.";

/** What a trace names a tool the model made up as: never the model's own text. */
export const UNKNOWN_TOOL = "unknown_tool";

/** What goes between one call's text and a later call's, so the person reads them as paragraphs. */
const BETWEEN_CALLS = "\n\n";

const LIMIT_WORDS: Record<ChatLimit, string> = {
  person_hourly: `You can ask at most ${CHAT_QUESTIONS_PER_HOUR} questions an hour. Try again later.`,
  team_daily: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
  // The owner's words (#1710): the panel links the Feedback form after them.
  person_total: "Thank you for trying Warden. If you found this useful let us know.",
};

const limited = (limit: ChatLimit): ChatLimitedBody => ({ error: LIMIT_WORDS[limit], limit });

/** A call that failed and may have run: its reservation stands at UNPRICED_CALL_USD, as the Judge's does. */
const STANDING: Pick<Settlement, "inputTokens" | "outputTokens" | "costUsd"> = {
  inputTokens: null,
  outputTokens: null,
  costUsd: UNPRICED_CALL_USD,
};

/** The question a trace is about: its Team and the focused Finding's module and Rule id, never the Finding's id. */
type Traced = Pick<ChatTrace, "team" | "module" | "rule">;

/** Who a question's calls are charged to (#1710): the Team it's asked in, and the person who asked it. */
type Asker = { team: string; person: string };

/** A call that began: the model it asked, and when. */
type Started = { model: string; at: Date };

/** A call that's been reserved and opened: what the agent's `AgentCall` reads it from. */
type Opened = { reservation: Reservation; stream: ModelStream; started: Started };

/** The person's conversation the question continues: its id, its checkpointer, and the question's turn so far. */
type Continued = {
  conversation: string;
  checkpointer: ReturnType<ChatConversations["checkpointer"]>;
  question: string;
  finding: string;
};

/**
 * The answer ended before the agent did: a later call was limited or failed, and its end event says which; or the
 * person left, so no later call is made, and it ends as an agent cut short does.
 */
class AnswerEnded extends Error {
  override name = "AnswerEnded";
  readonly outcome: "limited" | "failed" | "left";
  /** Which spending limit a limited call reached. */
  readonly limit: SpendingLimit;
  constructor(outcome: "limited" | "failed" | "left", limit: SpendingLimit = "team_daily") {
    super(`Ask Warden's answer ended ${outcome}`);
    this.outcome = outcome;
    this.limit = limit;
  }
}

/** The spending limits a call's reservation can reach: the Team's today, or the asker's Total spending limit. */
type SpendingLimit = Extract<ChatLimit, "team_daily" | "person_total">;

/** A reserved call failed before its stream began: already settled, logged and traced by `open`. */
class CallNotOpened extends Error {
  override name = "CallNotOpened";
  constructor() {
    super("Ask Warden's call failed before its stream began");
  }
}

/** The error's own words when it's a failed model call, which name only the call and its status; else its name. */
const failureOf = (error: unknown) =>
  error instanceof ModelCallFailed
    ? error.message
    : error instanceof Error
      ? error.name
      : "an error";

/** The names of the tools an answer asked for, a made-up one as UNKNOWN_TOOL; none for a refusal. */
const toolNames = (answer: StreamedAnswer, tools: ChatTools) =>
  answer.refusal
    ? []
    : (answer.toolCalls ?? []).map((call) => (tools.has(call.name) ? call.name : UNKNOWN_TOOL));

/** The stored turns of `person`'s latest conversation in `team`, oldest first; none without one. */
async function latestTurns(conversations: ChatConversations, team: string, person: string) {
  const latest = await conversations.latest(team, person);
  return latest === undefined ? [] : storedTurns(conversations.checkpointer(team, person), latest);
}

/**
 * Ask Warden's route. `model` is the chat's streaming model (`chatStreamingModel`), or undefined on a server with no
 * OpenRouter key, where the route answers 503. `now` is the hourly limit's clock. `tracing`, when Langfuse's keys are
 * set, gets each question that reached the reservation. `findings`, `fixPrs` and `writeGrants` are read only.
 * `conversations` (#1185) keeps each person's conversation: each question continues the asking person's latest, its
 * earlier turns sent before it, and an answer that ends done is stored as its newest turn. Undefined, each question
 * stands alone and nothing is kept.
 */
export function chatRoutes(deps: {
  findings: Pick<Findings, "list" | "history" | "byIds" | "coverageSince" | "listByRules">;
  patchAssessments: PatchAssessments;
  fixPrs: Pick<FixPrs, "newest">;
  writeGrants: Pick<WriteGrants, "list">;
  spending: Pick<Spending, "reserve" | "settle">;
  model: StreamingModel | undefined;
  logger: Logger;
  conversations: ChatConversations | undefined;
  now?: () => number;
  tracing?: Pick<Tracer, "sendChatQuestion">;
}): MountRoutes {
  const { spending, model, logger, tracing, conversations } = deps;
  const messagesFor = createChatMessages({ ...deps, system: CHAT_AGENT_SYSTEM });
  const questions = createAttemptLimit({
    max: CHAT_QUESTIONS_PER_HOUR,
    windowMs: HOUR_MS,
    now: deps.now,
  });

  /**
   * Settles the call, and says what the ledger now holds for it: `cost`, or STANDING when the settlement failed, which
   * is logged, and the reservation stands at its assumed cost.
   */
  async function settle(
    team: string,
    reservation: Reservation,
    cost: Settlement,
  ): Promise<Pick<Settlement, "inputTokens" | "outputTokens" | "costUsd">> {
    try {
      await spending.settle(team, reservation, cost);
      return cost;
    } catch (error) {
      logger.error("Ask Warden's call couldn't be settled", {
        step: "settle",
        failure: failureOf(error),
      });
      return STANDING;
    }
  }

  /**
   * Sends the question's trace, when a tracer is set: limited to TRACE_TIMEOUT_MS by the tracer. A trace Langfuse
   * didn't take is logged with its status or error code alone, never thrown, so the answer is unchanged.
   */
  async function sendTrace(trace: ChatTrace): Promise<void> {
    if (tracing === undefined) return;
    try {
      await tracing.sendChatQuestion(trace);
    } catch (error) {
      // The status or the connection's code alone: never Langfuse's answer body.
      const reason = error instanceof TraceNotSent ? error.reason : { code: "unknown" };
      logger.warn("chat trace not sent", reason);
    }
  }

  /** The call as its trace holds it: its model, what the ledger holds for it, its times, how it ended, its tools. */
  const tracedCall = (
    started: Started,
    endedAt: Date,
    cost: Pick<Settlement, "inputTokens" | "outputTokens" | "costUsd">,
    outcome: TracedCall["outcome"],
    tools: readonly string[] = [],
  ): TracedCall => ({
    model: started.model,
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    costUsd: cost.costUsd,
    startedAt: started.at,
    endedAt,
    outcome,
    tools,
  });

  /**
   * Reserves and opens one call, charged to `person`, who asked (#1710). A limited reservation is `{limited}`, naming
   * the limit it reached. A reservation that failed (the ledger down) is
   * thrown as it came, before any call is made. A call that failed before its stream began is settled (to nothing when
   * it never ran), logged, traced into `calls`, and thrown as CallNotOpened, so the caller tells the two apart.
   */
  async function open(
    { team, person }: Asker,
    messages: AgentMessage[],
    options: Parameters<AgentCall>[1],
    calls: TracedCall[],
  ): Promise<Opened | { limited: SpendingLimit }> {
    const m = model!;
    const reservation = await spending.reserve(team, { path: "chat", model: m.model, person });
    if ("limited" in reservation) {
      return { limited: reservation.total === true ? "person_total" : "team_daily" };
    }
    const started: Started = { model: m.model, at: new Date() };
    try {
      return { reservation, started, stream: await m.stream(messages, options) };
    } catch (error) {
      const endedAt = new Date();
      const unbilled = error instanceof ModelCallFailed && !error.billed;
      const held = unbilled ? await settle(team, reservation, UNBILLED) : STANDING;
      logger.warn("Ask Warden's call failed", { step: "call", failure: failureOf(error) });
      calls.push(tracedCall(started, endedAt, held, "failed"));
      throw new CallNotOpened();
    }
  }

  /**
   * The answer's NDJSON body: the agent's run, each call's text as `text` events (a later call's after a blank line),
   * then its one end event. `first` is the first call, already reserved and opened. It reads an open call's stream to
   * its end whether or not the person is still there, so each call settles at its stated cost; once they're gone (the
   * body cancelled), it stops writing and makes no later call. The question's trace is sent after the end event and
   * before the body closes, so the person waits for nothing and the send stays inside the request; the body closes once
   * the send has ended, however it ended. The work is the stream's own start, never a detached promise: anything it didn't expect errors the body
   * rather than going unobserved. With `continued`, the agent runs in the person's conversation, and an answer that
   * ends done while they're still there is stored as its newest turn, with the text they got; one the conversation
   * can't store ends failed.
   */
  function answerBody(
    person: string,
    traced: Traced,
    tools: ChatTools,
    messages: AgentMessage[],
    first: Opened,
    calls: TracedCall[],
    continued: Continued | undefined,
  ) {
    const { team } = traced;
    const encoder = new TextEncoder();
    let writing = true;
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: ChatEvent) => {
          if (!writing) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            writing = false;
          }
        };
        let wrote = false;
        // Whether text was written before the latest call began: a later call's refusal ends done when it was.
        let wroteBefore = false;
        // The text the person got, joined as streamed: the turn's answer.
        let received = "";
        let opened: Opened | undefined = first;

        // Each of the agent's calls: the first is already open; each later one is reserved and opened here, while the
        // person is still there. Once they've left, no later call is reserved or made.
        const call: AgentCall = async (callMessages, options) => {
          let current = opened;
          opened = undefined;
          wroteBefore = wrote;
          if (current === undefined) {
            if (!writing) throw new AnswerEnded("left");
            let next;
            try {
              next = await open({ team, person }, callMessages, options, calls);
            } catch (error) {
              if (!(error instanceof CallNotOpened)) {
                logger.error("Ask Warden's call couldn't be reserved", {
                  step: "reserve",
                  failure: failureOf(error),
                });
              }
              throw new AnswerEnded("failed");
            }
            if ("limited" in next) throw new AnswerEnded("limited", next.limited);
            current = next;
          }
          const { reservation, stream, started } = current;
          let thisCallWrote = false;
          try {
            const answered = await stream.read((text) => {
              if (!thisCallWrote && wrote) {
                send({ type: "text", text: BETWEEN_CALLS });
                received += BETWEEN_CALLS;
              }
              thisCallWrote = wrote = true;
              send({ type: "text", text });
              received += text;
            });
            const endedAt = new Date();
            // An answer cut at its token cap counts as answered.
            const outcome = answered.refusal ? "refused" : "answered";
            const held = await settle(team, reservation, answeredCost(answered.usage));
            calls.push(tracedCall(started, endedAt, held, outcome, toolNames(answered, tools)));
            return answered;
          } catch (error) {
            const endedAt = new Date();
            logger.warn("Ask Warden's answer failed", {
              step: "stream",
              failure: failureOf(error),
            });
            // Settled at the usage the stream stated before it broke off; else it may have run, and its reservation
            // stands, as the Judge's does.
            const usage = error instanceof ModelCallFailed ? error.usage : undefined;
            const held =
              usage === undefined ? STANDING : await settle(team, reservation, answeredCost(usage));
            calls.push(tracedCall(started, endedAt, held, "failed"));
            throw new AnswerEnded("failed");
          }
        };

        let end: ChatEvent;
        let outcome: ChatTrace["outcome"];
        try {
          const agent = createChatAgent({
            call,
            tools,
            ...(continued === undefined
              ? {}
              : { checkpointer: continued.checkpointer, conversation: continued.conversation }),
          });
          const { answer, cutShort } = await agent.run(messages);
          // An agent cut short at its cap answers with what it wrote, and refuses when it wrote nothing. A later call's
          // refusal after earlier calls wrote text ends done, with that text.
          if ((answer.refusal && !wroteBefore) || (cutShort && !wrote)) {
            end = { type: "refused" };
            outcome = "refused";
          } else {
            end =
              answer.truncated && !cutShort ? { type: "done", truncated: true } : { type: "done" };
            outcome = "answered";
            // A person who left got only part of it, so nothing is stored for them.
            if (continued !== undefined && writing) {
              const { question, finding } = continued;
              await agent.remember({ question, finding, answer: received });
            }
          }
        } catch (error) {
          if (error instanceof AnswerEnded && error.outcome === "left") {
            // Nobody reads the end event; the trace says what they had, as an agent cut short would.
            end = wrote ? { type: "done" } : { type: "refused" };
            outcome = wrote ? "answered" : "refused";
          } else if (error instanceof AnswerEnded && error.outcome === "limited") {
            end =
              error.limit === "person_total"
                ? { type: "failed", error: LIMIT_WORDS.person_total, limit: "person_total" }
                : { type: "failed", error: LIMIT_WORDS.team_daily };
            outcome = "limited";
          } else {
            if (error instanceof ToolFailed) {
              logger.warn("Ask Warden's tool failed", { step: "tool", tool: error.tool });
            } else if (error instanceof ConversationFailed) {
              // The cause's name only: its message may hold what the checkpoint held.
              logger.warn("Ask Warden's conversation couldn't be read or stored", {
                step: "conversation",
                failure: error.cause instanceof Error ? error.cause.name : "an error",
              });
            } else if (!(error instanceof AnswerEnded)) {
              logger.warn("Ask Warden's agent failed", {
                step: "agent",
                failure: failureOf(error),
              });
            }
            end = { type: "failed", error: CHAT_FAILED };
            outcome = "failed";
          }
        }
        send(end);
        // It never throws, and the tracer ends it within TRACE_TIMEOUT_MS: the body closes however the send ended.
        await sendTrace({ ...traced, outcome, calls });
        if (writing) {
          writing = false;
          controller.close();
        }
      },
      cancel() {
        writing = false;
      },
    });
  }

  return (app, requireRole) => {
    // Every Role asks (spec #1072, Q11). The body is bounded before it's read: a question too big to be one is refused
    // with the too-long words, so nothing holds it whole.
    const bounded = bodyLimit({
      maxSize: CHAT_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: new QuestionRefused("too_long").message }, 413),
    });
    app.post("/api/chat/answers", requireRole("member"), bounded, async (c) => {
      if (model === undefined) return c.json({ error: CHAT_NOT_SET_UP }, 503);
      const team = c.get("team");
      const person = c.get("session").userId;

      const retryAfter = questions.attempt(`${team}:${person}`);
      if (retryAfter !== undefined) {
        c.header("Retry-After", String(retryAfter));
        return c.json(limited("person_hourly"), 429);
      }

      const parsed = ChatQuestion.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);

      let asked;
      try {
        asked = await messagesFor(team, {
          findingId: parsed.data.finding_id,
          question: parsed.data.question,
        });
      } catch (error) {
        if (error instanceof QuestionRefused) return c.json({ error: error.message }, 400);
        if (error instanceof FindingNotFound) return c.json({ error: "No such Finding" }, 404);
        throw error;
      }
      const traced: Traced = { team, module: asked.focus.module, rule: asked.focus.rule_id };
      const tools = chatTools(deps, team, asked.focus);

      // The person's latest conversation, or their first, and its earlier turns: read once, before the reservation, so
      // one that can't be read goes to the app's error handler with no call made. The agent's run starts from this
      // read, so no read can fail while a call is open. fitHistory keeps earlier turns out of the CHAT_TOOL_ROOM_CHARS
      // held for tool results.
      let continued: Continued | undefined;
      let messages: AgentMessage[] = asked.messages;
      if (conversations !== undefined) {
        const conversation = (await conversations.latest(team, person)) ?? randomUUID();
        const { turns, checkpointer } = await readConversation(
          conversations.checkpointer(team, person),
          conversation,
        );
        messages = fitHistory(asked.messages, turns);
        continued = {
          conversation,
          checkpointer,
          question: parsed.data.question.trim(),
          finding: asked.focus.id,
        };
      }

      // The first call is opened before the answer begins, so a refusal is still a status. It's the agent's first
      // call as the agent would make it: with the tools, and (CHAT_MAX_CALLS being more than one) free to use them.
      const calls: TracedCall[] = [];
      // A failed reservation (the ledger down) isn't the model's failure: it goes to the app's error handler as it came.
      let first;
      try {
        first = await open({ team, person }, messages, { tools: CHAT_TOOLS }, calls);
      } catch (error) {
        if (!(error instanceof CallNotOpened)) throw error;
        await sendTrace({ ...traced, outcome: "failed", calls });
        return c.json({ error: CHAT_FAILED }, 502);
      }
      if ("limited" in first) {
        // No call was made, so the trace has no generation.
        await sendTrace({ ...traced, outcome: "limited", calls: [] });
        return c.json(limited(first.limited), 429);
      }

      return c.body(answerBody(person, traced, tools, messages, first, calls, continued), 200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
      });
    });

    // The person's own conversations (#1188, story 6): each route reads the Team and the person from the session and
    // takes no conversation id, so no request names another person's. None is counted against the hourly limit, and
    // none needs the model.
    app.get("/api/chat/conversation", requireRole("member"), async (c) => {
      const team = c.get("team");
      const person = c.get("session").userId;
      const turns =
        conversations === undefined ? [] : await latestTurns(conversations, team, person);
      const body: ChatConversation = {
        team,
        turns: turns.map(({ question, answer }) => ({ question, answer })),
      };
      c.header("Cache-Control", "no-store");
      return c.json(body);
    });

    // New chat: a latest conversation with no stored turn is already new, so pressing it again adds no row.
    app.post("/api/chat/conversations", requireRole("member"), async (c) => {
      const team = c.get("team");
      const person = c.get("session").userId;
      if (conversations !== undefined) {
        if ((await latestTurns(conversations, team, person)).length > 0) {
          await conversations.start(team, person);
        }
      }
      return c.body(null, 204);
    });

    // Clear chat: every one of the person's conversations in the Team, including those New chat left behind.
    app.delete("/api/chat/conversations", requireRole("member"), async (c) => {
      await conversations?.clear(c.get("team"), c.get("session").userId);
      return c.body(null, 204);
    });
  };
}
