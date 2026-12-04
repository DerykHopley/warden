// Ask Warden's route (spec #1072, slice 2a; ADR 0012), mounted by the app through `moduleRoutes`: a person in the Team
// asks about one of its Findings, and the answer streams back as NDJSON `ChatEvent`s from one OpenRouter call. The Team
// and the person come from the session only; the Finding and its CVE record are read through the Team's own connection
// (`createChatMessages`). Each question is counted against the person's hourly limit before anything is read, then
// reserved on the spending ledger's `chat` path under the chat's own daily limit, then asked in exactly one call, never
// retried. A failure logs its step and status only, never the question, the record or the answer.
import {
  ChatQuestion,
  type ChatEvent,
  type ChatLimit,
  type ChatLimitedBody,
} from "@warden/contracts";
import { bodyLimit } from "hono/body-limit";
import type { MountRoutes } from "../../app.ts";
import { createAttemptLimit } from "../../attempt-limit.ts";
import { FindingNotFound, type Findings } from "../../findings/index.ts";
import type { Logger } from "../../log.ts";
import { refusedBody } from "../../refused-body.ts";
import {
  answeredCost,
  UNBILLED,
  type Reservation,
  type Settlement,
  type Spending,
} from "../../spending.ts";
import { ModelCallFailed, type ModelStream, type StreamingModel } from "../guard/judge-model.ts";
import type { PatchAssessments } from "../patch/assessment.ts";
import { createChatMessages, QuestionRefused } from "./answers.ts";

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

const LIMIT_WORDS: Record<ChatLimit, string> = {
  person_hourly: `You can ask at most ${CHAT_QUESTIONS_PER_HOUR} questions an hour. Try again later.`,
  team_daily: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
};

const limited = (limit: ChatLimit): ChatLimitedBody => ({ error: LIMIT_WORDS[limit], limit });

/** The error's own words when it's a failed model call, which name only the call and its status; else its name. */
const failureOf = (error: unknown) =>
  error instanceof ModelCallFailed
    ? error.message
    : error instanceof Error
      ? error.name
      : "an error";

/**
 * Ask Warden's route. `model` is the chat's streaming model (`chatStreamingModel`), or undefined on a server with no
 * OpenRouter key, where the route answers 503. `now` is the hourly limit's clock.
 */
export function chatRoutes(deps: {
  findings: Pick<Findings, "list">;
  patchAssessments: PatchAssessments;
  spending: Pick<Spending, "reserve" | "settle">;
  model: StreamingModel | undefined;
  logger: Logger;
  now?: () => number;
}): MountRoutes {
  const { spending, model, logger } = deps;
  const messagesFor = createChatMessages(deps);
  const questions = createAttemptLimit({
    max: CHAT_QUESTIONS_PER_HOUR,
    windowMs: HOUR_MS,
    now: deps.now,
  });

  /** Settles the call; a settlement that fails is logged, and the reservation stands at its assumed cost. */
  async function settle(team: string, reservation: Reservation, cost: Settlement) {
    try {
      await spending.settle(team, reservation, cost);
    } catch (error) {
      logger.error("Ask Warden's call couldn't be settled", {
        step: "settle",
        failure: failureOf(error),
      });
    }
  }

  /**
   * The answer's NDJSON body: each piece of `answer` as a `text` event, then its one end event. It reads the model's
   * stream to its end whether or not the person is still there, so the call settles at its stated cost; once they're
   * gone (the body cancelled), it stops writing.
   */
  function answerBody(team: string, reservation: Reservation, answer: ModelStream) {
    const encoder = new TextEncoder();
    let open = true;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: ChatEvent) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            open = false;
          }
        };
        void (async () => {
          let end: ChatEvent;
          try {
            const answered = await answer.read((text) => send({ type: "text", text }));
            await settle(team, reservation, answeredCost(answered.usage));
            end = answered.refusal
              ? { type: "refused" }
              : answered.truncated
                ? { type: "done", truncated: true }
                : { type: "done" };
          } catch (error) {
            // It may have run: its reservation stands, as the Judge's does.
            logger.warn("Ask Warden's answer failed", {
              step: "stream",
              failure: failureOf(error),
            });
            end = { type: "failed", error: CHAT_FAILED };
          }
          send(end);
          if (open) {
            open = false;
            controller.close();
          }
        })();
      },
      cancel() {
        open = false;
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

      let messages;
      try {
        messages = await messagesFor(team, {
          findingId: parsed.data.finding_id,
          question: parsed.data.question,
        });
      } catch (error) {
        if (error instanceof QuestionRefused) return c.json({ error: error.message }, 400);
        if (error instanceof FindingNotFound) return c.json({ error: "No such Finding" }, 404);
        throw error;
      }

      const reservation = await spending.reserve(team, { path: "chat", model: model.model });
      if ("limited" in reservation) return c.json(limited("team_daily"), 429);

      let answer: ModelStream;
      try {
        answer = await model.stream(messages);
      } catch (error) {
        if (error instanceof ModelCallFailed && !error.billed) {
          await settle(team, reservation, UNBILLED);
        }
        logger.warn("Ask Warden's call failed", { step: "call", failure: failureOf(error) });
        return c.json({ error: CHAT_FAILED }, 502);
      }

      return c.body(answerBody(team, reservation, answer), 200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
      });
    });
  };
}
