// OpenRouter's streamed call (spec #1072, slice 2a), below Ask Warden's route: how `openRouterStreamingModel` reads a
// stream that ends in ways the route's tests don't stage. The route's tests (server/test/chat-api.test.ts) hold the
// request body, a refusal, a cut-off connection and the answers before the stream. OpenRouter is faked at `fetch`.
import { describe, expect, it } from "vitest";
import {
  errorPiece,
  fakeOpenRouter,
  piece,
  streamed,
  toolCallPiece,
  usagePiece,
} from "../../../test/fake-openrouter.ts";
import { ModelCallFailed, openRouterStreamingModel, type ChatMessage } from "./judge-model.ts";

const MESSAGES: ChatMessage[] = [
  { role: "system", content: "Answer." },
  { role: "user", content: "The question." },
];

/** The answer to one streamed call the fake answers with `reply`, and the pieces handed on as they came. */
async function streamedCall(reply: Response) {
  const fake = fakeOpenRouter(() => reply);
  const model = openRouterStreamingModel({
    apiKey: "sk-or-v1-test",
    model: "test/chat-model",
    fetch: fake.fetch,
    step: "the test's call",
  });
  const pieces: string[] = [];
  const started = await model.stream(MESSAGES);
  return { answer: started.read((text) => pieces.push(text)), pieces };
}

const USAGE = { prompt_tokens: 900, completion_tokens: 60, cost: 0.0012 };

describe("openRouterStreamingModel's stream", () => {
  it("answers the joined pieces and the usage chunk's tokens and cost", async () => {
    const { answer, pieces } = await streamedCall(
      streamed([piece("Upgrade "), piece("lodash."), usagePiece(USAGE), "[DONE]"]),
    );

    expect(await answer).toEqual({
      refusal: false,
      content: "Upgrade lodash.",
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0012 },
    });
    expect(pieces).toEqual(["Upgrade ", "lodash."]);
  });

  it("answers a refusal for an answer with no text but spaces", async () => {
    const { answer } = await streamedCall(streamed([piece("  "), usagePiece(USAGE), "[DONE]"]));

    expect(await answer).toEqual(expect.objectContaining({ refusal: true }));
  });

  it("answers an answer cut off at max_tokens (finish reason length) as truncated, its text kept", async () => {
    const { answer } = await streamedCall(
      streamed([piece("Upgrade "), piece("lod"), usagePiece(USAGE, "length"), "[DONE]"]),
    );

    expect(await answer).toEqual({
      refusal: false,
      content: "Upgrade lod",
      truncated: true,
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0012 },
    });
  });

  it("answers a refusal for a stream stopped by the content filter after some text, with its usage", async () => {
    const { answer, pieces } = await streamedCall(
      streamed([piece("Upgrade "), usagePiece(USAGE, "content_filter"), "[DONE]"]),
    );

    expect(await answer).toEqual({
      refusal: true,
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0012 },
    });
    expect(pieces).toEqual(["Upgrade "]);
  });

  it("reads the last finish reason the stream gave, a chunk with none leaving it as it was", async () => {
    const stopped = { ...piece(""), choices: [{ index: 0, delta: {}, finish_reason: "length" }] };
    const { answer } = await streamedCall(
      streamed([piece("Upgrade "), stopped, { ...piece(""), usage: USAGE }, "[DONE]"]),
    );

    expect(await answer).toEqual(expect.objectContaining({ truncated: true }));
  });

  it("reads tool calls streamed in pieces (id and name first, arguments over several chunks) into whole calls", async () => {
    const { answer, pieces } = await streamedCall(
      streamed([
        toolCallPiece({ index: 0, id: "call_1", name: "status_history", arguments: "" }),
        toolCallPiece({ index: 0, arguments: '{"finding' }),
        toolCallPiece({ index: 1, id: "call_2", name: "fix_pr", arguments: "{" }),
        toolCallPiece({ index: 0, arguments: '_id":"f-1"}' }),
        toolCallPiece({ index: 1, arguments: "}" }),
        usagePiece(USAGE, "tool_calls"),
        "[DONE]",
      ]),
    );

    expect(await answer).toEqual({
      refusal: false,
      content: "",
      toolCalls: [
        { id: "call_1", name: "status_history", arguments: '{"finding_id":"f-1"}' },
        { id: "call_2", name: "fix_pr", arguments: "{}" },
      ],
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0012 },
    });
    expect(pieces).toEqual([]);
  });

  it("keeps the text a call streamed before its tool call, handing it on as it came", async () => {
    const { answer, pieces } = await streamedCall(
      streamed([
        piece("Let me look."),
        toolCallPiece({ id: "call_1", name: "fix_pr" }),
        toolCallPiece({ arguments: "{}" }),
        usagePiece(USAGE, "tool_calls"),
        "[DONE]",
      ]),
    );

    expect(await answer).toEqual({
      refusal: false,
      content: "Let me look.",
      toolCalls: [{ id: "call_1", name: "fix_pr", arguments: "{}" }],
      usage: { inputTokens: 900, outputTokens: 60, costUsd: 0.0012 },
    });
    expect(pieces).toEqual(["Let me look."]);
  });

  it("sends the tools, tool_choice, an assistant turn's tool calls and a tool result in OpenAI's format", async () => {
    const fake = fakeOpenRouter(() => streamed([piece("Done."), usagePiece(USAGE), "[DONE]"]));
    const model = openRouterStreamingModel({
      apiKey: "sk-or-v1-test",
      model: "test/chat-model",
      fetch: fake.fetch,
    });

    await model.stream(
      [
        ...MESSAGES,
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", name: "fix_pr", arguments: "{}" }],
        },
        { role: "tool", toolCallId: "c1", content: "<fix_pr>none</fix_pr>" },
      ],
      { tools: [{ name: "fix_pr", description: "The Fix PR." }], toolChoice: "none" },
    );
    await model.stream(MESSAGES);

    expect(fake.calls[0]!.body).toEqual(
      expect.objectContaining({
        messages: [
          ...MESSAGES,
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "fix_pr", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "c1", content: "<fix_pr>none</fix_pr>" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "fix_pr",
              description: "The Fix PR.",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            },
          },
        ],
        tool_choice: "none",
        stream: true,
      }),
    );
    expect(fake.calls[1]!.body).not.toHaveProperty("tools");
    expect(fake.calls[1]!.body).not.toHaveProperty("tool_choice");
  });

  it.each([
    [
      "a tool call with no id",
      [
        toolCallPiece({ index: 0, name: "fix_pr", arguments: "{}" }),
        usagePiece(USAGE, "tool_calls"),
        "[DONE]" as const,
      ],
      /tool call with no id or name/,
    ],
    [
      "a tool call with no name",
      [
        toolCallPiece({ index: 0, id: "call_1", arguments: "{}" }),
        usagePiece(USAGE, "tool_calls"),
        "[DONE]" as const,
      ],
      /tool call with no id or name/,
    ],
    [
      "an end with no [DONE] after the usage chunk",
      [piece("Upgrade "), usagePiece(USAGE)],
      /ended before \[DONE\]/,
    ],
  ])(
    "throws a billed ModelCallFailed carrying the usage the stream stated before it broke off, naming no text, for %s",
    async (_case, frames, words) => {
      const { answer } = await streamedCall(streamed(frames));

      const error = await answer.catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ModelCallFailed);
      expect((error as ModelCallFailed).usage).toEqual({
        inputTokens: 900,
        outputTokens: 60,
        costUsd: 0.0012,
      });
      expect((error as ModelCallFailed).billed).toBe(true);
      expect((error as Error).message).toMatch(words);
      expect((error as Error).message).not.toContain("Upgrade");
    },
  );

  it("throws a ModelCallFailed with no usage when the stream broke off before stating one", async () => {
    const { answer } = await streamedCall(streamed([piece("Upgrade "), errorPiece(502)]));

    const error = await answer.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ModelCallFailed);
    expect((error as ModelCallFailed).usage).toBeUndefined();
  });

  // A tool call with no id or name, and an end with no [DONE], are the usage rows above.
  it.each([
    [
      "an error chunk after a piece, naming its code",
      [piece("Upgrade "), errorPiece(502)],
      /^the test's call failed mid-stream: 502$/,
    ],
    ["an error chunk as its first and only event", [errorPiece(503)], /mid-stream: 503/],
    ["a data line that isn't JSON", [{ raw: "not json" }], /isn't JSON/],
    [
      "a chunk that isn't a chat completion chunk",
      [{ choices: "Upgrade" }],
      /isn't a chat completion chunk/,
    ],
  ])("throws a billed ModelCallFailed for %s, naming no text", async (_case, frames, words) => {
    const { answer } = await streamedCall(streamed(frames));

    const error = await answer.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ModelCallFailed);
    expect((error as ModelCallFailed).billed).toBe(true);
    expect((error as Error).message).toMatch(words);
    expect((error as Error).message).not.toContain("Upgrade");
  });
});
