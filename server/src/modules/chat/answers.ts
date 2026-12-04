// Ask Warden's answer path (spec #1072, slice 1a; ADR 0012): one question about the Finding in focus, answered in one
// plain model call with that Finding's record in the prompt. The question and the Finding's id come from the caller;
// the Finding, and a Patch Finding's CVE record, are read here through the Team's own connection, never taken from the
// caller. It reads and never writes. Slice 2's route and the eval call it.
import type { Findings } from "../../findings/index.ts";
import { findingOf } from "../../findings/index.ts";
import type { JudgeModel, ModelUsage } from "../guard/judge-model.ts";
import type { PatchAssessments } from "../patch/assessment.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../patch/errors.ts";
import { chatPrompt } from "./chat-prompt.ts";

/** The longest question Ask Warden takes, in characters, once the spaces around it are trimmed. */
export const QUESTION_MAX_LENGTH = 2_000;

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
  /** The Patch Finding's assessment; null when the snapshot doesn't hold its CVE, or it names none. */
  const assessmentOf = async (team: string, findingId: string) => {
    try {
      return await patchAssessments.read(team, findingId);
    } catch (error) {
      if (error instanceof CveNotInSnapshot || error instanceof PatchFindingNotFound) return null;
      throw error;
    }
  };

  return {
    async answer(team, { findingId, question }) {
      const asked = question.trim();
      if (asked === "") throw new QuestionRefused("empty");
      if (asked.length > QUESTION_MAX_LENGTH) throw new QuestionRefused("too_long");

      const finding = await findingOf(findings, team, findingId);
      const assessment = finding.module === "patch" ? await assessmentOf(team, finding.id) : null;
      const { system, user } = chatPrompt({ finding, assessment }, asked);

      const answer = await model.complete([
        { role: "system", content: system },
        { role: "user", content: user },
      ]);
      const stated = answer.usage === undefined ? {} : { usage: answer.usage };
      if (answer.refusal) return { refusal: true, ...stated };
      return { refusal: false, text: answer.content, ...stated };
    },
  };
}
