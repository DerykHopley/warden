// Ask Warden's answer path (spec #1072, slice 1a), below the database: a question is checked before anything is read,
// the focused Finding comes from the Team's own Findings, the call goes to OpenRouter on the Judge's terms with no
// response format, and its answer, refusal or failure comes back as the model gave it. The Findings and Patch's
// assessments are fakes here; the test database's cases are in `test/chat-answers.test.ts`.
import { fingerprint, Finding, type Observation } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import { describe, expect, it } from "vitest";
import { completion, fakeOpenRouter, withUsage } from "../../../test/fake-openrouter.ts";
import { ModelCallFailed, openRouterModel } from "../guard/judge-model.ts";
import { CveNotInSnapshot } from "../patch/errors.ts";
import type { PatchAssessments } from "../patch/assessment.ts";
import { createChatAnswers, QUESTION_MAX_LENGTH, QuestionRefused } from "./answers.ts";

const TEAM = "org_a";

const findingFrom = (id: string, observation: Observation): Finding =>
  Finding.parse({
    id,
    team: TEAM,
    module: observation.rule_id.split("/")[0],
    fingerprint: fingerprint(observation.rule_id, observation.location),
    status: "open",
    unconfirmed_fix: null,
    accepted_reason: null,
    accepted_until: null,
    first_seen_scan: "scan-1",
    last_seen_scan: "scan-1",
    moved_to: null,
    ...observation,
  });

const ENV = findingFrom("finding-env", DEMO_OBSERVATIONS.envSettings);
const LODASH = findingFrom("finding-lodash", DEMO_OBSERVATIONS.lodash);

/** Team org_a's Findings; every other Team has none. */
const findings = { list: async (team: string) => (team === TEAM ? [ENV, LODASH] : []) };

/** An assessment read that must not happen: these cases ask about no Patch Finding with a CVE record. */
const noAssessments: PatchAssessments = {
  read: () => Promise.reject(new Error("no assessment expected")),
};

/** The answer path over the fakes, its model OpenRouter's (faked) with `answer` replying. */
function answersWith(
  answer: Parameters<typeof fakeOpenRouter>[0],
  patchAssessments: PatchAssessments = noAssessments,
) {
  const fake = fakeOpenRouter(answer);
  const model = openRouterModel({
    apiKey: "sk-or-v1-test",
    model: "test/chat-model",
    fetch: fake.fetch,
    timeoutMs: 1_000,
  });
  return { answers: createChatAnswers({ findings, patchAssessments, model }), calls: fake.calls };
}

const ANSWER = "Add Read(./.env) to permissions.deny (guard/agent-can-read-env).";

describe("ChatAnswers.answer's question", () => {
  it.each([
    ["an empty question", ""],
    ["a whitespace-only question", "  \n\t "],
    [`a question over ${QUESTION_MAX_LENGTH} characters`, "x".repeat(QUESTION_MAX_LENGTH + 1)],
  ])("refuses %s with no model call", async (_case, question) => {
    const { answers, calls } = answersWith(() => completion(ANSWER));

    await expect(answers.answer(TEAM, { findingId: ENV.id, question })).rejects.toThrow(
      QuestionRefused,
    );
    expect(calls).toEqual([]);
  });

  it(`answers a question of exactly ${QUESTION_MAX_LENGTH} characters`, async () => {
    const { answers, calls } = answersWith(() => completion(ANSWER));

    await answers.answer(TEAM, { findingId: ENV.id, question: "x".repeat(QUESTION_MAX_LENGTH) });

    expect(calls).toHaveLength(1);
  });
});

describe("ChatAnswers.answer's model call", () => {
  it("sends the system and user messages on the Judge's OpenRouter terms, with no response format", async () => {
    const { answers, calls } = answersWith(() => completion(ANSWER));

    await answers.answer(TEAM, { findingId: ENV.id, question: "How do I fix this?" });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(call!.body).not.toHaveProperty("response_format");
    expect(call!.body.provider).toEqual({
      zdr: true,
      data_collection: "deny",
      require_parameters: true,
    });
    expect(call!.body.model).toBe("test/chat-model");
    const messages = call!.body.messages as { role: string; content: string }[];
    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(messages[1]!.content).toContain("<question>How do I fix this?</question>");
  });

  it("returns the answer's text and the usage it stated", async () => {
    const { answers } = answersWith(() =>
      withUsage(completion(ANSWER), { prompt_tokens: 900, completion_tokens: 60, cost: 0.0011 }),
    );

    const answer = await answers.answer(TEAM, { findingId: ENV.id, question: "How do I fix it?" });

    expect(answer).toEqual({
      refusal: false,
      text: ANSWER,
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0011 },
    });
  });

  it("returns a model's refusal as a refusal", async () => {
    const { answers } = answersWith(() => completion(null, "I can't help with that."));

    const answer = await answers.answer(TEAM, { findingId: ENV.id, question: "How do I fix it?" });

    expect(answer).toEqual({ refusal: true });
  });

  it("throws ModelCallFailed when the call fails", async () => {
    const { answers } = answersWith(() => new Response("upstream down", { status: 500 }));

    await expect(
      answers.answer(TEAM, { findingId: ENV.id, question: "How do I fix it?" }),
    ).rejects.toThrow(ModelCallFailed);
  });
});

describe("ChatAnswers.answer on a Patch Finding whose CVE the snapshot doesn't hold", () => {
  it("answers from the Finding alone, with no CVE record in the prompt", async () => {
    const reads: string[] = [];
    const patchAssessments: PatchAssessments = {
      read: (team, findingId) => {
        reads.push(`${team}/${findingId}`);
        return Promise.reject(new CveNotInSnapshot("CVE-2021-23337"));
      },
    };
    const { answers, calls } = answersWith(() => completion("Upgrade lodash."), patchAssessments);

    const answer = await answers.answer(TEAM, {
      findingId: LODASH.id,
      question: "What should I upgrade to?",
    });

    expect(answer).toEqual({ refusal: false, text: "Upgrade lodash." });
    expect(reads).toEqual([`${TEAM}/${LODASH.id}`]);
    const user = (calls[0]!.body.messages as { content: string }[])[1]!.content;
    expect(user).toContain("Location: dependency lodash 4.17.20, CVE-2021-23337");
    expect(user).toContain("The CVE record: not in Warden's CVE snapshot");
    expect(user).not.toMatch(/NVD page|EPSS|KEV|Fixed version/);
  });
});
