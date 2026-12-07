// The chat eval's paid calls (#1082): the most each may answer, what it may cost at most, and what a failed one that
// was billed is charged. Anthropic and OpenRouter are `fakePaid`, so no call leaves the machine.
import { fingerprint, Finding } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import { describe, expect, it } from "vitest";
import { CHAT_MODEL_CALL } from "../../src/modules/chat/answers.ts";
import {
  CHAT_CALL_MAX_CHARS,
  CHAT_MAX_CALLS,
  CHAT_TOOLS,
} from "../../src/modules/chat/chat-agent.ts";
import {
  CHAT_AGENT_SYSTEM,
  CHAT_USER_MESSAGE_MAX_CHARS,
  chatPrompt,
} from "../../src/modules/chat/chat-prompt.ts";
import { ModelCallFailed } from "../../src/modules/guard/judge-model.ts";
import { completion } from "../fake-openrouter.ts";
import { BilledCallFailed } from "./anthropic-model.ts";
import { anthropicMessage, fakePaid } from "./fake-paid.ts";
import { graderPrompt } from "./grader.ts";
import {
  AGENT_RECORD_MAX_CHARS,
  agentAnswerWorstUsd,
  agentCallInputTokens,
  agentGradeInputTokens,
  agentGradeWorstUsd,
  callCostUsd,
  callWorstUsd,
  CHAT_EVAL_MAX_TOKENS,
  chatEvalAgentCall,
  chatEvalModel,
  oneCallAnswerInputTokens,
  oneCallAnswerWorstUsd,
  oneCallGradeInputTokens,
  oneCallGradeWorstUsd,
} from "./paid.ts";
import type { ChatEvalModel } from "./settings.ts";

/** $1 in and $5 out per million tokens. */
const PRICE = { inputUsd: 0.000001, outputUsd: 0.000005 };
const MESSAGES = [{ role: "user" as const, content: "How do I fix this?" }];
const HAIKU: ChatEvalModel = {
  provider: "anthropic",
  model: "anthropic/claude-haiku-5.5",
  apiKey: "sk-ant-test-never-shown",
  key: "first",
};
const OSS: ChatEvalModel = {
  provider: "openrouter",
  model: "openai/gpt-oss-120b",
  apiKey: "sk-or-v1-test-never-shown",
};

describe("chatEvalModel: each paid call asks for at most the max_tokens it's built with", () => {
  it.each([
    ["OpenRouter", OSS, "openRouter"],
    ["Anthropic", HAIKU, "anthropic"],
  ] as const)("on %s", async (_row, setting, route) => {
    const paid = fakePaid({
      anthropic: () => anthropicMessage("Remove the flag."),
      openRouter: () => completion("Remove the flag."),
    });

    await chatEvalModel(setting, CHAT_MODEL_CALL, paid.fetch, 700).complete(MESSAGES);

    expect(paid.calls[route]).toHaveLength(1);
    expect(paid.calls[route][0]!.body).toMatchObject({ max_tokens: 700 });
  });
});

// Not the cap's bound on a call: the cap counts each call at the most it may send (the worst cases below). It stays as
// the 4,000-token figure those are checked against.
describe("callWorstUsd: a call at the estimate's 4,000 input tokens and all of its max_tokens", () => {
  it("is the estimate's input tokens and the call's max_tokens of output, at the price", () => {
    // 4,000 tokens at $1 per million, and 1,000 at $5.
    expect(callWorstUsd(PRICE, 1000)).toBeCloseTo(0.009, 10);
  });
});

describe("an agent case's worst case: its answer calls and its grade, at their most (#1170)", () => {
  /** Characters as the worst case counts them: 3 a token, rounded up. */
  const tokens = (chars: number) => Math.ceil(chars / 3);

  /** The tool list as an agent call sends it, read from its request. */
  async function sentTools(): Promise<number> {
    const paid = fakePaid({ anthropic: () => anthropicMessage("Remove the flag.") });
    const state = {
      on: "first" as const,
      apiKey: "sk-ant-test-never-shown",
      backup: undefined,
      outOfCredit: undefined,
      onSwitch: () => {},
    };
    await chatEvalAgentCall(
      HAIKU,
      paid.fetch,
      state,
    )([{ role: "user", content: "How do I fix this?" }], { tools: CHAT_TOOLS });
    return JSON.stringify(paid.calls.anthropic[0]!.body!.tools).length;
  }

  it("takes each answer call's input as its messages at their most, the tool list as sent, Anthropic's tool use prompt, and each earlier call's whole output", async () => {
    const tools = await sentTools();
    // Anthropic's tool use system prompt: 286 tokens for Haiku and Sonnet 5.5 (its tool use docs).
    const added = 286;

    for (const messages of [
      CHAT_CALL_MAX_CHARS,
      CHAT_AGENT_SYSTEM.length + CHAT_USER_MESSAGE_MAX_CHARS,
    ])
      expect(agentCallInputTokens(0)).toBeGreaterThanOrEqual(tokens(messages + tools) + added);
    for (const call of [1, 2, 3])
      expect(agentCallInputTokens(call) - agentCallInputTokens(0)).toBe(
        call * CHAT_EVAL_MAX_TOKENS.answer,
      );
  });

  it("costs CHAT_MAX_CALLS answer calls, each at its most input and all of its max_tokens as output", () => {
    expect(CHAT_MAX_CALLS).toBe(4);
    const input = [0, 1, 2, 3].reduce((sum, call) => sum + agentCallInputTokens(call), 0);

    expect(agentAnswerWorstUsd(PRICE)).toBeCloseTo(
      input * 0.000001 + 4 * CHAT_EVAL_MAX_TOKENS.answer * 0.000005,
      12,
    );
  });

  it("takes the grader's input as its prompt around a record at its most and an answer of every answer call's max_tokens", () => {
    const prompt = graderPrompt("x".repeat(AGENT_RECORD_MAX_CHARS), "");
    const chars = prompt.reduce((sum, { content }) => sum + content.length, 0);

    expect(AGENT_RECORD_MAX_CHARS).toBe(CHAT_CALL_MAX_CHARS);
    expect(agentGradeInputTokens()).toBeGreaterThanOrEqual(
      tokens(chars) + CHAT_MAX_CALLS * CHAT_EVAL_MAX_TOKENS.answer,
    );
    expect(agentGradeWorstUsd(PRICE)).toBeCloseTo(
      agentGradeInputTokens() * 0.000001 + CHAT_EVAL_MAX_TOKENS.grader * 0.000005,
      12,
    );
  });
});

describe("a one-call case's worst case: its answer call and its grade, each sending its most (#1174)", () => {
  /** Characters as the worst case counts them: 3 a token, rounded up. */
  const tokens = (chars: number) => Math.ceil(chars / 3);

  /** The system prompt a one-call answer sends, for a demo Finding. */
  const oneCallSystem = () => {
    const observation = DEMO_OBSERVATIONS.envSettings;
    const finding = Finding.parse({
      id: "finding-1",
      team: "org_a",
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
    return chatPrompt({ finding, assessment: null }, "How do I fix this?").system;
  };

  it.each([
    [
      "the answer call: its system prompt and a user message of CHAT_USER_MESSAGE_MAX_CHARS",
      oneCallAnswerInputTokens,
      () => tokens(oneCallSystem().length + CHAT_USER_MESSAGE_MAX_CHARS),
    ],
    [
      "the grade: the grader's prompt around a record of CHAT_USER_MESSAGE_MAX_CHARS and an answer of all its max_tokens",
      oneCallGradeInputTokens,
      () =>
        tokens(
          graderPrompt("x".repeat(CHAT_USER_MESSAGE_MAX_CHARS), "").reduce(
            (sum, { content }) => sum + content.length,
            0,
          ),
        ) + CHAT_EVAL_MAX_TOKENS.answer,
    ],
  ])("takes %s, above the 4,000 tokens callWorstUsd takes", (_row, inputTokens, sends) => {
    expect(inputTokens()).toBeGreaterThanOrEqual(sends() + 500);
    expect(inputTokens()).toBeGreaterThan(4000);
  });

  it("costs each call at its most input and all of its max_tokens as output, over callWorstUsd's", () => {
    const answer = oneCallAnswerWorstUsd(PRICE);
    const grade = oneCallGradeWorstUsd(PRICE);

    expect(answer).toBeCloseTo(
      oneCallAnswerInputTokens() * 0.000001 + CHAT_EVAL_MAX_TOKENS.answer * 0.000005,
      12,
    );
    expect(grade).toBeCloseTo(
      oneCallGradeInputTokens() * 0.000001 + CHAT_EVAL_MAX_TOKENS.grader * 0.000005,
      12,
    );
    expect(answer).toBeGreaterThan(callWorstUsd(PRICE, CHAT_EVAL_MAX_TOKENS.answer));
    expect(grade).toBeGreaterThan(callWorstUsd(PRICE, CHAT_EVAL_MAX_TOKENS.grader));
    // At $1 in and $5 out per million: about $0.019 and $0.016, $0.036 a case (before #1174, $0.023).
    expect((answer + grade).toFixed(3)).toBe("0.036");
  });
});

describe("a grade's worst case once its answer is known: the answer's own text, not its max_tokens (#1174 review)", () => {
  it.each([
    ["a one-call case", oneCallGradeInputTokens, oneCallGradeWorstUsd, 1],
    ["an agent case", agentGradeInputTokens, agentGradeWorstUsd, CHAT_MAX_CALLS],
  ] as const)(
    "counts %s's answer at 3 characters a token, and with no answer given, an answer of every answer call's max_tokens",
    (_row, inputTokens, worstUsd, calls) => {
      // A local model's answer has no max_tokens, so it may be far longer than a paid one's.
      expect(inputTokens(30_000) - inputTokens(0)).toBe(10_000);
      expect(inputTokens()).toBe(inputTokens(3 * calls * CHAT_EVAL_MAX_TOKENS.answer));
      expect(worstUsd(PRICE, 30_000)).toBeCloseTo(
        inputTokens(30_000) * 0.000001 + CHAT_EVAL_MAX_TOKENS.grader * 0.000005,
        12,
      );
      expect(worstUsd(PRICE)).toBe(worstUsd(PRICE, 3 * calls * CHAT_EVAL_MAX_TOKENS.answer));
    },
  );
});

describe("callCostUsd: what a failed call that may have been billed is charged", () => {
  it.each([
    [
      "the tokens an Anthropic answer stated, at the price",
      new BilledCallFailed("Ask Warden's model call answered no text", {
        inputTokens: 900,
        outputTokens: 1500,
      }),
      0.0084,
    ],
    [
      "the estimate, for an answer that stated no tokens",
      new BilledCallFailed("Ask Warden's model call answered no text", undefined),
      0.0065,
    ],
    ["nothing, for a call refused before it ran", new ModelCallFailed("400", { billed: false }), 0],
  ])("charges %s", (_row, error, usd) => {
    expect(callCostUsd(HAIKU, PRICE, { error })).toBeCloseTo(usd, 10);
  });
});
