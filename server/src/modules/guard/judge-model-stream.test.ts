// OpenRouter's streamed call (spec #1072, slice 2a), below Ask Warden's route: how `openRouterStreamingModel` reads a
// stream that ends in ways the route's tests don't stage. The route's tests (server/test/chat-api.test.ts) hold the
// request body, a refusal, a cut-off connection and the answers before the stream. OpenRouter is faked at `fetch`.
import { describe, expect, it } from "vitest";
import {
  errorPiece,
  fakeOpenRouter,
  piece,
  streamed,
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

  it.each([
    [
      "an error chunk after a piece, naming its code",
      [piece("Upgrade "), errorPiece(502)],
      /^the test's call failed mid-stream: 502$/,
    ],
    ["an error chunk as its first and only event", [errorPiece(503)], /mid-stream: 503/],
    ["an end with no [DONE]", [piece("Upgrade "), usagePiece(USAGE)], /ended before \[DONE\]/],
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
