// The chat eval's paid calls (#1082): the most each may answer, what it may cost at most, and what a failed one that
// was billed is charged. Anthropic and OpenRouter are `fakePaid`, so no call leaves the machine.
import { describe, expect, it } from "vitest";
import { CHAT_MODEL_CALL } from "../../src/modules/chat/answers.ts";
import { ModelCallFailed } from "../../src/modules/guard/judge-model.ts";
import { completion } from "../fake-openrouter.ts";
import { BilledCallFailed } from "./anthropic-model.ts";
import { anthropicMessage, fakePaid } from "./fake-paid.ts";
import { callCostUsd, callWorstUsd, chatEvalModel } from "./paid.ts";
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

describe("callWorstUsd: the most a call may cost", () => {
  it("is the estimate's input tokens and the call's max_tokens of output, at the price", () => {
    // 4,000 tokens at $1 per million, and 1,000 at $5.
    expect(callWorstUsd(PRICE, 1000)).toBeCloseTo(0.009, 10);
  });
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
