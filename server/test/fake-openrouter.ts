// OpenRouter's chat completions API, faked at its HTTP boundary for the Judge's and Ask Warden's tests: a `fetch` that
// keeps every request it got and answers with what the case gives it, whole or streamed as server-sent events. No call
// leaves the machine.
import type { Fetch } from "../src/http-call.ts";

/** One request the fake got: its URL, headers and parsed JSON body. */
export type FakeCall = { url: string; headers: Headers; body: Record<string, unknown> };

/** A chat completion whose one message holds `content`, or a refusal. */
export const completion = (content: string | null, refusal: string | null = null) => ({
  id: "gen-fake",
  object: "chat.completion",
  model: "anthropic/claude-haiku-5.5",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal } }],
});

/** A completion whose content is the verdict listing `broken`. */
export const verdict = (broken: { rule_id: string; summary: string; event_seqs: number[] }[]) =>
  completion(JSON.stringify({ broken_rules: broken }));

/** `answer` with OpenRouter's `usage` block: its tokens, and its cost in dollars when `cost` is given. */
export const withUsage = (
  answer: object,
  usage: { prompt_tokens: number; completion_tokens: number; cost?: number },
) => ({
  ...answer,
  usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
});

/**
 * The fake: `answer` gives each call's reply, a JSON body (answered 200) or a whole Response; it may also wait on the
 * request's signal, as a call that never answers does.
 */
export function fakeOpenRouter(
  answer: (call: FakeCall, init: RequestInit) => unknown | Promise<unknown>,
): { fetch: Fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const fetch: Fetch = async (url, init) => {
    const call = {
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    calls.push(call);
    const reply = await answer(call, init);
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { fetch, calls };
}

/**
 * One frame of a streamed answer (`stream: true`), as OpenRouter's server-sent events carry it: a chunk's JSON, sent as
 * `data: <json>`; `[DONE]`, the stream's end; a comment (`: OPENROUTER PROCESSING`, a keep-alive); a `data:` line
 * holding `raw` as it is; or a wait, which the stream holds at until it settles (a case's gate).
 */
export type Frame =
  object | "[DONE]" | { comment: string } | { raw: string } | { wait: Promise<unknown> };

/** A chunk carrying `content`, the next piece of the answer. */
export const piece = (content: string) => ({
  id: "gen-fake",
  object: "chat.completion.chunk",
  model: "anthropic/claude-haiku-5.5",
  choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
});

/** A chunk carrying the model's refusal in its delta, with no content. */
export const refusalPiece = (refusal: string) => ({
  ...piece(""),
  choices: [
    { index: 0, delta: { role: "assistant", content: null, refusal }, finish_reason: null },
  ],
});

/**
 * The last chunk before `[DONE]`: OpenRouter's usage chunk, with one choice holding an empty delta and the stream's
 * finish reason, `stop` unless given (`length` at `max_tokens`, `content_filter`; unlike OpenAI's empty `choices`).
 */
export const usagePiece = (
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    cost?: number;
  },
  finishReason = "stop",
) => ({
  ...piece(""),
  choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: finishReason }],
  usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
});

/**
 * A chunk carrying one piece of a tool call in its delta, as OpenAI's streaming format sends it: the first piece of a
 * call has its `index`, `id` and function name, and its arguments follow in later pieces with the same `index`.
 */
export const toolCallPiece = (part: {
  index?: number;
  id?: string;
  name?: string;
  arguments?: string;
}) => ({
  ...piece(""),
  choices: [
    {
      index: 0,
      delta: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            ...(part.index === undefined ? {} : { index: part.index }),
            ...(part.id === undefined ? {} : { id: part.id, type: "function" }),
            function: {
              ...(part.name === undefined ? {} : { name: part.name }),
              ...(part.arguments === undefined ? {} : { arguments: part.arguments }),
            },
          },
        ],
      },
      finish_reason: null,
    },
  ],
});

/**
 * A whole streamed answer that asks for the tools `names`, in order, each with arguments `{}` sent in two pieces, after
 * `texts`; its usage chunk's finish reason is `tool_calls`.
 */
export const streamedToolCalls = (
  names: string[],
  {
    texts = [],
    usage = { prompt_tokens: 900, completion_tokens: 20 },
  }: { texts?: string[]; usage?: Parameters<typeof usagePiece>[0] } = {},
) =>
  streamed([
    ...texts.map(piece),
    ...names.flatMap((name, index) => [
      toolCallPiece({ index, id: `call_${index + 1}`, name, arguments: "" }),
      toolCallPiece({ index, arguments: "{" }),
      toolCallPiece({ index, arguments: "}" }),
    ]),
    usagePiece(usage, "tool_calls"),
    "[DONE]",
  ]);

/** A mid-stream error, as OpenRouter ends a stream that failed after its 200: a top-level `error`, finish reason `error`. */
export const errorPiece = (code = 502) => ({
  ...piece(""),
  error: { code, message: "Provider disconnected unexpectedly" },
  choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
});

/**
 * A 200 streaming `frames` as server-sent events, each frame's line cut in two across reads so a reader must join them.
 * With `cut`, the connection is lost after the last frame, as a body that errors mid-read.
 */
export function streamed(frames: Frame[], { cut = false }: { cut?: boolean } = {}): Response {
  const encoder = new TextEncoder();
  const lineOf = (frame: Exclude<Frame, { wait: Promise<unknown> }>) => {
    if (frame === "[DONE]") return "data: [DONE]\n\n";
    if ("comment" in frame) return `: ${String(frame.comment)}\n\n`;
    if ("raw" in frame) return `data: ${String(frame.raw)}\n\n`;
    return `data: ${JSON.stringify(frame)}\n\n`;
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Written apart from `start`, so a read takes each frame as it comes rather than once every wait is over.
      void (async () => {
        for (const frame of frames) {
          if (typeof frame === "object" && "wait" in frame) {
            await frame.wait;
            continue;
          }
          const line = lineOf(frame);
          const half = Math.floor(line.length / 2);
          controller.enqueue(encoder.encode(line.slice(0, half)));
          controller.enqueue(encoder.encode(line.slice(half)));
        }
        if (cut) {
          controller.error(Object.assign(new TypeError("terminated"), { code: "ECONNRESET" }));
        } else controller.close();
      })();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** A whole streamed answer: a keep-alive, one chunk per piece of `texts`, the usage chunk, then `[DONE]`. */
export const streamedAnswer = (
  texts: string[],
  usage: Parameters<typeof usagePiece>[0] = { prompt_tokens: 900, completion_tokens: 60 },
) =>
  streamed([
    { comment: "OPENROUTER PROCESSING" },
    ...texts.map(piece),
    usagePiece(usage),
    "[DONE]",
  ]);

/** An answer that never comes: it rejects when the call's signal fires, as fetch does on its timeout. */
export const neverAnswers = (_call: unknown, init: RequestInit) =>
  new Promise<never>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
  });
