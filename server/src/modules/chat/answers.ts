// Ask Warden's answer path (spec #1072, slice 1a; ADR 0012): one question about the Finding in focus, answered in one
// plain model call with that Finding's record in the prompt. The question and the Finding's id come from the caller;
// the Finding, and a Patch Finding's CVE record, are read here through the Team's own connection, never taken from the
// caller. It reads and never writes. Slice 2's route and the eval call it.
import type { Finding } from "@warden/contracts";
import type { Findings } from "../../findings/index.ts";
import { findingOf } from "../../findings/index.ts";
import {
  openRouterModel,
  openRouterStreamingModel,
  type ChatMessage,
  type JudgeModel,
  type ModelUsage,
  type StreamingModel,
} from "../guard/judge-model.ts";
import type { PatchAssessments } from "../patch/assessment.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../patch/errors.ts";
import { chatPrompt, type ChatRecord } from "./chat-prompt.ts";

/**
 * The longest question Ask Warden takes, in characters (Unicode code points, so an emoji counts as one), once the
 * spaces around it are trimmed.
 */
export const QUESTION_MAX_LENGTH = 2_000;

/** What Ask Warden's model failures name the call as, so they never read as the Judge's. */
export const CHAT_MODEL_CALL = "Ask Warden's model call";

/** Ask Warden's model: the Judge's OpenRouter call and routing, its failures named as Ask Warden's. */
export function chatModel(
  options: Omit<Parameters<typeof openRouterModel>[0], "step">,
): JudgeModel {
  return openRouterModel({ ...options, step: CHAT_MODEL_CALL });
}

/** The model Ask Warden's route calls (spec #1072, Q8), named in its call and its spending ledger rows. */
export const CHAT_MODEL = "anthropic/claude-haiku-5.5";

/** The most tokens one answer may take, which caps one question's cost (spec #1072, Q12). */
export const CHAT_MAX_TOKENS = 1_500;

/**
 * Ask Warden's route's model: CHAT_MODEL over OpenRouter, streamed, capped at CHAT_MAX_TOKENS, with the Judge's
 * Anthropic-only routing (#1731); its failures named as Ask Warden's.
 */
export function chatStreamingModel(
  options: Pick<Parameters<typeof openRouterStreamingModel>[0], "apiKey" | "fetch" | "timeoutMs">,
): StreamingModel {
  return openRouterStreamingModel({
    ...options,
    model: CHAT_MODEL,
    maxTokens: CHAT_MAX_TOKENS,
    step: CHAT_MODEL_CALL,
  });
}

/** The model's answer to a question: its text, or its refusal; with the usage the call stated, when it stated one. */
export type ChatAnswer = ({ refusal: true } | { refusal: false; text: string }) & {
  usage?: ModelUsage;
};

/** A question refused before anything is read or any model call: empty, or over `QUESTION_MAX_LENGTH`. */
export class QuestionRefused extends Error {
  readonly reason: "empty" | "too_long";

  constructor(reason: "empty" | "too_long") {
    super(
      reason === "empty"
        ? "Type a question first"
        : `A question can be at most ${QUESTION_MAX_LENGTH} characters`,
    );
    this.name = "QuestionRefused";
    this.reason = reason;
  }
}

/**
 * The messages for one question: Team `team`'s Finding `findingId`'s record and the trimmed question, in Ask Warden's
 * prompt, with that Finding as it was read (`focus`): the route's trace names its module and Rule id (#1136), and its
 * agent's tools are bound to it (#1157). Throws QuestionRefused for an
 * empty or too long question and FindingNotFound for an id the Team doesn't have (another Team's counts the same),
 * each before any model call.
 */
export type ChatMessages = (
  team: string,
  ask: { findingId: string; question: string },
) => Promise<{ messages: ChatMessage[]; focus: Finding }>;

export interface ChatAnswers {
  /**
   * `question` about Team `team`'s Finding `findingId`, in one model call. Throws QuestionRefused for an empty or too
   * long question and FindingNotFound for an id the Team doesn't have (another Team's counts the same), each before
   * any model call; ModelCallFailed, as the model throws it, for a call that fails.
   */
  answer(team: string, ask: { findingId: string; question: string }): Promise<ChatAnswer>;
}

/**
 * The answer path: the Finding read through `findings` (the Team's own connection), a Patch Finding's CVE record
 * through `patchAssessments`, and the call made on `model` with no response format.
 */
export function createChatAnswers({
  findings,
  patchAssessments,
  model,
}: {
  findings: Pick<Findings, "list">;
  patchAssessments: PatchAssessments;
  model: JudgeModel;
}): ChatAnswers {
  const messagesFor = createChatMessages({ findings, patchAssessments });
  return {
    async answer(team, ask) {
      const { messages } = await messagesFor(team, ask);
      const answer = await model.complete(messages);
      const stated = answer.usage === undefined ? {} : { usage: answer.usage };
      if (answer.refusal) return { refusal: true, ...stated };
      return { refusal: false, text: answer.content, ...stated };
    },
  };
}

/**
 * A question's messages, as `ChatMessages` says: the Finding read through `findings` (the Team's own connection), a
 * Patch Finding's CVE record through `patchAssessments`. The answer path and the route (slice 2a) share it; `system`,
 * when given, replaces the instructions (the route's agent sends CHAT_AGENT_SYSTEM, #1157).
 */
export function createChatMessages({
  findings,
  patchAssessments,
  system: instructions,
}: {
  findings: Pick<Findings, "list">;
  patchAssessments: PatchAssessments;
  system?: string;
}): ChatMessages {
  /**
   * The Patch Finding's assessment; "not_in_snapshot" when the snapshot doesn't hold the CVE it names; null when it
   * names no CVE (PatchFindingNotFound: Patch assesses only a Product's CVE Findings), so the record claims no CVE.
   */
  const assessmentOf = async (
    team: string,
    findingId: string,
  ): Promise<ChatRecord["assessment"]> => {
    try {
      return await patchAssessments.read(team, findingId);
    } catch (error) {
      if (error instanceof CveNotInSnapshot) return "not_in_snapshot";
      if (error instanceof PatchFindingNotFound) return null;
      throw error;
    }
  };

  return async (team, { findingId, question }) => {
    const asked = question.trim();
    if (asked === "") throw new QuestionRefused("empty");
    // A code point is at most two UTF-16 code units, so a question this long is too long whatever it holds: refused
    // before it's spread into code points.
    if (asked.length > QUESTION_MAX_LENGTH * 2) throw new QuestionRefused("too_long");
    // Code points, not `length`'s UTF-16 code units, so an emoji counts as one character.
    if ([...asked].length > QUESTION_MAX_LENGTH) throw new QuestionRefused("too_long");

    const finding = await findingOf(findings, team, findingId);
    // A Patch Finding is listed twice: once by `findingOf` here and once inside `PatchAssessments.read`, whose
    // interface takes only an id. Accepted for now: it is one more read of the Team's own Findings per question,
    // and changing `read`'s interface would reach Patch's other callers (#1080 review).
    const assessment = finding.module === "patch" ? await assessmentOf(team, finding.id) : null;
    const { system, user } = chatPrompt({ finding, assessment }, asked);
    return {
      messages: [
        { role: "system", content: instructions ?? system },
        { role: "user", content: user },
      ],
      focus: finding,
    };
  };
}
