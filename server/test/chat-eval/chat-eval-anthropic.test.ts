// The chat eval's Anthropic model (#1082): one call to Anthropic's Messages API per completion, faked at its HTTP
// boundary (`fakePaid`). A failure throws ModelCallFailed naming the call, never the key.
import { describe, expect, it } from "vitest";
import { CHAT_MODEL_CALL } from "../../src/modules/chat/answers.ts";
import { ModelCallFailed } from "../../src/modules/guard/judge-model.ts";
import { neverAnswers } from "../fake-openrouter.ts";
import {
  ANTHROPIC_MESSAGES_URL,
  anthropicModel,
  AnthropicOutOfCredit,
  BilledCallFailed,
} from "./anthropic-model.ts";
import { anthropicMessage, fakePaid, type Reply } from "./fake-paid.ts";

const KEY = "sk-ant-test-never-shown";
const MESSAGES = [
  { role: "system" as const, content: "You answer about one Finding." },
  {
    role: "user" as const,
    content: "<finding>…</finding>\n<question>How do I fix this?</question>",
  },
];

/** The message Anthropic has answered an out-of-credit key with, in a 400 `invalid_request_error`. */
const CREDIT_TOO_LOW =
  "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

/** The most each test's calls may answer, in tokens. */
const MAX_TOKENS = 1500;

/** The Anthropic model for `slug`, its calls answered by `reply`. */
function model(reply: Reply, slug = "anthropic/claude-haiku-5.5", timeoutMs?: number) {
  const paid = fakePaid({ anthropic: reply });
  return {
    model: anthropicModel({
      apiKey: KEY,
      slug,
      maxTokens: MAX_TOKENS,
      fetch: paid.fetch,
      step: CHAT_MODEL_CALL,
      timeoutMs,
    }),
    calls: paid.calls.anthropic,
  };
}

/** What `promise` threw, checked to be ModelCallFailed holding no key. */
async function failure(promise: Promise<unknown>): Promise<string> {
  const thrown = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(ModelCallFailed);
  expect((thrown as Error).message).not.toContain(KEY);
  return (thrown as Error).message;
}

describe("anthropicModel: Anthropic's Messages API, for an anthropic/ slug in the eval's table", () => {
  it("sends the model's id, the key and the version header, its max_tokens at low effort, the system prompt apart, and answers the text and usage", async () => {
    const { model: claude, calls } = model(() =>
      anthropicMessage("Remove the flag.", { input_tokens: 812, output_tokens: 44 }),
    );

    await expect(claude.complete(MESSAGES)).resolves.toEqual({
      refusal: false,
      content: "Remove the flag.",
      usage: { inputTokens: 812, outputTokens: 44 },
    });
    expect(claude).toMatchObject({ model: "anthropic/claude-haiku-5.5", paid: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ANTHROPIC_MESSAGES_URL);
    expect(Object.fromEntries(calls[0]!.headers)).toEqual({
      "x-api-key": KEY,
      "anthropic-version": "2026-10-21",
      "content-type": "application/json",
    });
    expect(calls[0]!.body).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: MAX_TOKENS,
      system: MESSAGES[0]!.content,
      messages: [{ role: "user", content: MESSAGES[1]!.content }],
      output_config: { effort: "low" },
    });
  });

  it("asks for JSON output in the schema's shape when called with one, still at low effort", async () => {
    const { model: claude, calls } = model(
      () => anthropicMessage('{"supported":"yes"}'),
      "anthropic/claude-sonnet-5.5",
    );
    const schema = { type: "object", properties: {}, additionalProperties: false };

    await claude.complete(MESSAGES, { name: "grader_verdict", schema });

    expect(calls[0]!.body).toMatchObject({
      model: "claude-sonnet-5-5",
      output_config: { effort: "low", format: { type: "json_schema", schema } },
    });
  });

  it("answers a refusal when the model stopped for one", async () => {
    const { model: claude } = model(() => anthropicMessage("", undefined, "refusal"));

    await expect(claude.complete(MESSAGES)).resolves.toMatchObject({ refusal: true });
  });

  it("throws naming an anthropic/ slug the table doesn't hold, before any call", () => {
    const paid = fakePaid({ anthropic: () => anthropicMessage("never") });

    expect(() =>
      anthropicModel({
        apiKey: KEY,
        slug: "anthropic/claude-opus-9",
        maxTokens: MAX_TOKENS,
        fetch: paid.fetch,
        step: CHAT_MODEL_CALL,
      }),
    ).toThrow("anthropic/claude-opus-9 isn't in the chat eval's Anthropic model table");
    expect(paid.calls.anthropic).toEqual([]);
  });

  it("throws ModelCallFailed naming Ask Warden's model call at a 500, never the key", async () => {
    const { model: claude } = model(() => Response.json({ type: "error" }, { status: 500 }));

    expect(await failure(claude.complete(MESSAGES))).toBe("Ask Warden's model call answered 500");
  });

  it("throws AnthropicOutOfCredit, unbilled and not retried, at Anthropic's billing error, never the key", async () => {
    const { model: claude } = model(() =>
      Response.json(
        {
          type: "error",
          error: { type: "billing_error", message: "Your credit balance is too low." },
          request_id: "req_fake",
        },
        { status: 402 },
      ),
    );

    const thrown = await claude.complete(MESSAGES).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(AnthropicOutOfCredit);
    expect(thrown).toBeInstanceOf(ModelCallFailed);
    expect(thrown).toMatchObject({
      message: "Ask Warden's model call answered 402: the key is out of credit",
      billed: false,
      retry: false,
    });
    expect((thrown as Error).message).not.toContain(KEY);
  });

  it("throws AnthropicOutOfCredit, unbilled and not retried, at a 400 saying the credit balance is too low", async () => {
    const { model: claude } = model(() =>
      Response.json(
        {
          type: "error",
          error: { type: "invalid_request_error", message: CREDIT_TOO_LOW },
          request_id: "req_fake",
        },
        { status: 400 },
      ),
    );

    const thrown = await claude.complete(MESSAGES).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeInstanceOf(AnthropicOutOfCredit);
    expect(thrown).toMatchObject({
      message: "Ask Warden's model call answered 400: the key is out of credit",
      billed: false,
      retry: false,
    });
    expect((thrown as Error).message).not.toContain(KEY);
  });

  it.each([
    [400, "invalid_request_error", { retry: false, billed: false }],
    [401, "authentication_error", { retry: false, billed: false }],
    [429, "rate_limit_error", { retry: true, billed: false }],
    [500, "api_error", { retry: true, billed: true }],
  ])(
    "throws the ModelCallFailed it always has at a %i, not AnthropicOutOfCredit",
    async (status, type, flags) => {
      const { model: claude } = model(() =>
        Response.json({ type: "error", error: { type, message: "-" } }, { status }),
      );

      const thrown = await claude.complete(MESSAGES).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(thrown).toBeInstanceOf(ModelCallFailed);
      expect(thrown).not.toBeInstanceOf(AnthropicOutOfCredit);
      expect(thrown).toMatchObject({
        message: `Ask Warden's model call answered ${status}`,
        ...flags,
      });
    },
  );

  it("throws ModelCallFailed naming Ask Warden's model call at a timeout, never the key", async () => {
    const { model: claude } = model(neverAnswers, "anthropic/claude-haiku-5.5", 50);

    expect(await failure(claude.complete(MESSAGES))).toBe(
      "Ask Warden's model call timed out after 50 ms",
    );
  });

  it.each([
    ["no text", () => anthropicMessage("")],
    ["no Messages answer", () => ({ choices: [] })],
  ])("throws ModelCallFailed at an answer with %s", async (_row, reply) => {
    const { model: claude } = model(reply);

    expect(await failure(claude.complete(MESSAGES))).toBe(
      "Ask Warden's model call answered no text",
    );
  });

  it.each([
    [
      "no text",
      () => anthropicMessage("", { input_tokens: 900, output_tokens: 1500 }),
      "Ask Warden's model call answered no text",
    ],
    [
      "its text cut off at max_tokens",
      () =>
        anthropicMessage("Remove the fl", { input_tokens: 900, output_tokens: 1500 }, "max_tokens"),
      `Ask Warden's model call stopped at its ${MAX_TOKENS}-token limit`,
    ],
  ])(
    "throws a billed failure, to retry, carrying the usage it stated, at an answer with %s",
    async (_row, reply, message) => {
      const { model: claude } = model(reply);

      const thrown = await claude.complete(MESSAGES).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(thrown).toBeInstanceOf(BilledCallFailed);
      expect(thrown).toMatchObject({
        message,
        billed: true,
        retry: true,
        usage: { inputTokens: 900, outputTokens: 1500 },
      });
    },
  );
});
