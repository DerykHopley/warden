// The Judge's model call (spec #225, slice 5a): one request to an OpenAI-compatible chat completions API, built from a
// base URL, a key, a model name and extra body fields, so the Judge doesn't change when it points at another URL
// (slice 6). OpenRouter's call adds its `provider` routing as one of those fields; a Team's own model (`localModel`)
// sends no key and no routing, through the pinned connection. A call that times out, loses its connection, answers
// non-2xx or doesn't answer a chat completion throws, naming only its status: never the key, the prompt or the answer.
// Slice 7a: each model says whether it is paid (OpenRouter's is), and an answer carries its usage block's tokens and
// cost, for the spending ledger.
import { z } from "zod";
import { ConfigError } from "../../config.ts";
import { CallFailed, callJson, failureCode, timedOut, type Fetch } from "../../http-call.ts";
import { AddressRefused, type UrlRule } from "./judge-url.ts";
import { AnswerTooLarge, pinnedFetch } from "./pinned-fetch.ts";

/** OpenRouter's OpenAI-compatible API. */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * OpenRouter's routing for every call, the Judge's and Ask Warden's: Anthropic only, under the operator's Anthropic
 * account terms (#1731), never a provider that collects data for training, and only those that honour every parameter
 * sent, so the JSON-schema `response_format` is never dropped. No `zdr`: OpenRouter lists no Zero Data Retention
 * endpoint on Anthropic itself, so the two together find none. A model Anthropic doesn't serve gets no endpoint (a 404).
 */
export const OPENROUTER_PROVIDER = {
  only: ["anthropic"],
  data_collection: "deny",
  require_parameters: true,
} as const;

/** How long the model call, and its answer's body, may take. */
export const JUDGE_CALL_TIMEOUT_MS = 60_000;

/** What a model's failures name the call as, unless its caller names another (Ask Warden names its own). */
export const JUDGE_MODEL_CALL = "the Judge's model call";

export type ChatMessage = { role: "system" | "user"; content: string };

/**
 * What an answer's usage block stated (slice 7a): its input and output tokens and its cost in US dollars, each left out
 * when the block doesn't state it as a count or a cost at or above 0.
 */
export type ModelUsage = { inputTokens?: number; outputTokens?: number; costUsd?: number };

/**
 * The model's answer: its content, or a refusal (its `refusal` set, or no content); with `usage` when it had a usage
 * block, as OpenRouter's always does.
 */
export type ModelAnswer = ({ refusal: true } | { refusal: false; content: string }) & {
  usage?: ModelUsage;
};

/**
 * What the Judge calls: one completion of `messages`, answering to the JSON schema `schema` names. Ask Warden (spec
 * #1072) calls it with no schema, for a plain-text answer: the request then sends no `response_format`.
 */
export interface JudgeModel {
  /** The model's name, as each call sends it. */
  readonly model: string;
  /** Whether a call costs Warden money (OpenRouter's), so the Team's spending limit and ledger apply to it. */
  readonly paid: boolean;
  complete(
    messages: ChatMessage[],
    schema?: { name: string; schema: Record<string, unknown> },
  ): Promise<ModelAnswer>;
}

/**
 * The model call failed: the Judge leaves the session as it was. `retry`: whether the same call might answer next time
 * (a timeout, a lost connection, an answer that isn't a chat completion, a 429 or a 5xx). `billed`: whether the
 * provider may have charged for it, so its reserved cost stands (all but a non-2xx answer under 500 other than 408:
 * those refuse the call before it runs). `usage`: what a stream that broke off after its usage chunk stated it cost, so
 * the call settles at that rather than at its assumed cost.
 */
export class ModelCallFailed extends Error {
  override name = "ModelCallFailed";
  readonly retry: boolean;
  readonly billed: boolean;
  readonly usage: ModelUsage | undefined;
  constructor(
    message: string,
    {
      retry = true,
      billed = true,
      usage,
    }: { retry?: boolean; billed?: boolean; usage?: ModelUsage } = {},
  ) {
    super(message);
    this.retry = retry;
    this.billed = billed;
    this.usage = usage;
  }
}

/** A non-2xx answer: a 429 or a 5xx may answer next time; a 5xx or a 408 may have run, and been billed. */
export const answeredStatus = (step: string, status: number) =>
  new ModelCallFailed(`${step} answered ${status}`, {
    retry: status === 429 || status >= 500,
    billed: status === 408 || status >= 500,
  });

/** The part of a chat completion the Judge reads. */
const Completion = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
        }),
      }),
    )
    .min(1),
  usage: z.unknown().optional(),
});

/** A whole count at or above 0, else nothing. */
const count = z.number().int().nonnegative().optional().catch(undefined);
/** A finite amount at or above 0, else nothing. */
const amount = z.number().nonnegative().finite().optional().catch(undefined);

/** A usage block, each field kept only when it is what OpenRouter states: a bad field never fails the answer. */
const Usage = z
  .object({ prompt_tokens: count, completion_tokens: count, cost: amount })
  .optional()
  .catch(undefined);

/** What `usage` states, or nothing when the answer had no usage block. */
function readUsage(usage: unknown): ModelUsage | undefined {
  const parsed = Usage.parse(usage);
  if (parsed === undefined) return undefined;
  return {
    ...(parsed.prompt_tokens === undefined ? {} : { inputTokens: parsed.prompt_tokens }),
    ...(parsed.completion_tokens === undefined ? {} : { outputTokens: parsed.completion_tokens }),
    ...(parsed.cost === undefined ? {} : { costUsd: parsed.cost }),
  };
}

/**
 * Why a call failed, without the URL, the prompt or the answer: the pinned connection's reason, the timeout, an
 * answer over the cap, or the connection error's code (ECONNREFUSED and the like).
 */
function callFailure(step: string, error: CallFailed): string {
  const cause = error.cause;
  if (cause instanceof AddressRefused) return `${step} was refused: ${cause.message}`;
  if (cause instanceof AnswerTooLarge) return `${step} failed: ${cause.message}`;
  if (timedOut(cause)) return error.message;
  const named = failureCode(cause) ?? (cause instanceof Error ? cause.name : "an error");
  return `${step} failed: ${named}`;
}

/**
 * A model behind an OpenAI-compatible `POST <baseUrl>/chat/completions`, with `apiKey` as the Bearer token (no
 * Authorization header without one) and `extraBody` added to each request's body. With `jsonModeFallback`, a 400 to
 * the JSON-schema request is followed by one more request in JSON mode (`{ type: "json_object" }`), for a server that
 * doesn't take a schema; the verdict is checked against the schema either way. A call with no schema sends no
 * `response_format` and never falls back. `fetch` is a test's fake. A call that times out or loses its connection
 * throws ModelCallFailed naming the reason (`callFailure`), as a non-2xx answer does; each failure names the call as
 * `step` (the Judge's by default).
 */
export function chatCompletionsModel({
  baseUrl,
  apiKey,
  model,
  extraBody = {},
  jsonModeFallback = false,
  fetch = globalThis.fetch,
  timeoutMs = JUDGE_CALL_TIMEOUT_MS,
  step = JUDGE_MODEL_CALL,
}: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  extraBody?: Record<string, unknown>;
  jsonModeFallback?: boolean;
  fetch?: Fetch;
  timeoutMs?: number;
  step?: string;
}): JudgeModel {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey !== undefined) headers.Authorization = `Bearer ${apiKey}`;
  const call = (messages: ChatMessage[], responseFormat?: Record<string, unknown>) =>
    callJson(fetch, {
      step,
      url: `${baseUrl}/chat/completions`,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages,
          ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
          ...extraBody,
        }),
      },
      timeoutMs,
    });
  const answerTo = async (
    messages: ChatMessage[],
    schema: Parameters<JudgeModel["complete"]>[1],
  ) => {
    try {
      if (schema === undefined) return await call(messages);
      const answer = await call(messages, {
        type: "json_schema",
        json_schema: { name: schema.name, strict: true, schema: schema.schema },
      });
      if (jsonModeFallback && answer.status === 400) {
        return await call(messages, { type: "json_object" });
      }
      return answer;
    } catch (error) {
      if (error instanceof CallFailed) throw new ModelCallFailed(callFailure(step, error));
      throw error;
    }
  };
  return {
    model,
    paid: false,
    async complete(messages, schema) {
      const answer = await answerTo(messages, schema);
      if (!answer.ok) throw answeredStatus(step, answer.status);
      const completion = Completion.safeParse(answer.body);
      if (!completion.success) {
        throw new ModelCallFailed(`${step} answered no chat completion`);
      }
      const { content, refusal } = completion.data.choices[0]!.message;
      const usage = readUsage(completion.data.usage);
      const stated = usage === undefined ? {} : { usage };
      if (refusal || !content?.trim()) return { refusal: true, ...stated };
      return { refusal: false, content, ...stated };
    },
  };
}

/**
 * The Judge's model for a run's settings: on OpenRouter with `apiKey`. With none it throws ConfigError naming
 * OPENROUTER_API_KEY, and as a run asks for its model only once it has a session to judge, a run with nothing to judge
 * still exits 0 without the key, and one with a session stops before it reserves anything in the ledger (#489).
 */
export function judgeModel({
  apiKey,
  ...options
}: {
  apiKey: string | undefined;
  model: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): JudgeModel {
  if (apiKey === undefined) throw new ConfigError(["OPENROUTER_API_KEY"]);
  return openRouterModel({ apiKey, ...options });
}

/**
 * A Team's own model (spec #225, slice 6a, story 10): its OpenAI-compatible URL and model name, through the pinned
 * connection (`pinnedFetch`), with no key and no OpenRouter routing, and the JSON-mode fallback. A call the connection
 * refuses, or that fails, throws ModelCallFailed naming the reason, never the URL. `step` names the call in its
 * failures (the Judge's by default; Ask Warden's eval names its own, #1081).
 */
export function localModel({
  url,
  model,
  timeoutMs,
  step,
  ...rule
}: {
  url: string;
  model: string;
  timeoutMs?: number;
  step?: string;
} & UrlRule): JudgeModel {
  return chatCompletionsModel({
    baseUrl: url,
    model,
    jsonModeFallback: true,
    fetch: pinnedFetch(rule),
    timeoutMs,
    step,
  });
}

/**
 * The Judge's model on OpenRouter, with its routing (`OPENROUTER_PROVIDER`): paid, its usage block read from every
 * answer (OpenRouter always sends one; no request field asks for it). `only` pins the call to those providers
 * (`provider.only`, in place of Anthropic), beside the routing's other fields, never in place of them: such as Azure
 * for GPT-6 Luna, whose OpenAI endpoints keep data for safety review (spec #1072, Q9). `maxTokens` caps each answer
 * (`max_tokens`, reasoning and text together on most providers; Ask Warden's eval sets it, the Judge doesn't). `step`
 * names the call in its failures (the Judge's by default).
 */
export function openRouterModel({
  only,
  maxTokens,
  ...options
}: {
  apiKey: string;
  model: string;
  only?: readonly string[];
  maxTokens?: number;
  fetch?: Fetch;
  timeoutMs?: number;
  step?: string;
}): JudgeModel {
  const inner = chatCompletionsModel({
    ...options,
    baseUrl: OPENROUTER_BASE_URL,
    extraBody: openRouterExtraBody({ only, maxTokens }),
  });
  return { ...inner, paid: true };
}

/** OpenRouter's fields beside the messages: its routing, pinned to `only` when given, and the answer's cap. */
const openRouterExtraBody = ({
  only,
  maxTokens,
}: {
  only?: readonly string[];
  maxTokens?: number;
}) => ({
  provider: only === undefined ? OPENROUTER_PROVIDER : { ...OPENROUTER_PROVIDER, only },
  ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
});

/**
 * A streamed answer that began (its 2xx came): `read` hands each piece of the answer's text to `onText` as it arrives
 * and answers the whole answer, as `complete` would, once the stream ends. It reads to the stream's end whatever
 * `onText` does with the pieces. A stream that fails after it began (an error chunk, a lost connection, the timeout,
 * a chunk that isn't one, or an end with no `[DONE]`) throws ModelCallFailed, billed, as the call may have run.
 */
export type ModelStream = { read(onText: (text: string) => void): Promise<StreamedAnswer> };

/**
 * A streamed answer, as `ModelAnswer`; `truncated` when it stopped at its `max_tokens` cap (finish reason `length`),
 * so its text ends mid-way; `toolCalls` when it asked for tools (#1157), its text then possibly empty.
 */
export type StreamedAnswer = ModelAnswer & { truncated?: true; toolCalls?: ToolCall[] };

/** One tool call a streamed answer asked for: its id, the tool's name, and its arguments as the model wrote them. */
export type ToolCall = { id: string; name: string; arguments: string };

/**
 * A message of Ask Warden's agent (#1157): the system and user messages, an assistant turn with the tool calls it
 * asked for, and a tool's result with the id of the call it answers.
 */
export type AgentMessage =
  | ChatMessage
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

/** A tool the model may ask for: its name and what it does. Every tool takes no argument. */
export type ToolSpec = { name: string; description: string };

/**
 * What a streamed call offers besides its messages: `tools` the model may ask for, and `toolChoice` "none" to tell it
 * to answer without one (the tools are still sent, as OpenRouter asks every request with tool messages to send them).
 */
export type StreamOptions = { tools?: readonly ToolSpec[]; toolChoice?: "none" };

/** A paid model whose answers stream (Ask Warden's, spec #1072): one call per `stream`, never retried. */
export interface StreamingModel {
  /** The model's name, as each call sends it. */
  readonly model: string;
  /**
   * Starts one streamed completion of `messages`, answering once the answer's 2xx came. A call that fails before
   * then throws ModelCallFailed: for a non-2xx answer, as `answeredStatus` words it (a 4xx other than 408 unbilled).
   */
  stream(messages: AgentMessage[], options?: StreamOptions): Promise<ModelStream>;
}

/** A piece of a tool call in a streamed delta (OpenAI's format): its call's index, and its id and name when it starts. */
const ToolCallPart = z.object({
  index: z.number().int().nonnegative().nullish(),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});

/** The part of a streamed chunk the stream reads: its first choice's delta and finish reason, its usage, its error. */
const StreamChunk = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            refusal: z.string().nullish(),
            tool_calls: z.array(ToolCallPart).nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z.unknown().optional(),
  error: z.object({ code: z.union([z.number(), z.string()]).nullish() }).nullish(),
});

/**
 * The `data:` fields of the server-sent events in `body`, in order, each line joined across reads; comments (`:` lines,
 * OpenRouter's keep-alives) and other fields skipped. A read that throws (the timeout, a lost connection) throws
 * ModelCallFailed naming the reason.
 */
async function* sseData(
  body: ReadableStream<Uint8Array>,
  failure: (error: unknown) => ModelCallFailed,
): AsyncGenerator<string> {
  const reader = body.getReader();
  // `stream: true` keeps a character cut across two reads whole.
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch (error) {
        throw failure(error);
      }
      if (read.done) {
        buffered += decoder.decode();
        break;
      }
      buffered += decoder.decode(read.value, { stream: true });
      const lines = buffered.split(/\r\n|\r|\n/);
      buffered = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith("data:")) yield line.slice("data:".length).trimStart();
      }
    }
    if (buffered.startsWith("data:")) yield buffered.slice("data:".length).trimStart();
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * A streamed answer's tool calls, joined from their pieces (OpenAI's format, which OpenRouter streams): a piece with an
 * `index` adds to that index's call; one with none adds to the last call, or starts one when it carries a new id.
 */
class ToolCallPieces {
  private readonly calls: ToolCall[] = [];
  private readonly byIndex = new Map<number, ToolCall>();

  add(part: z.infer<typeof ToolCallPart>): void {
    const { index, id } = part;
    let call =
      index == null
        ? id && this.calls.at(-1)?.id !== id
          ? undefined
          : this.calls.at(-1)
        : this.byIndex.get(index);
    if (call === undefined) {
      call = { id: "", name: "", arguments: "" };
      this.calls.push(call);
      if (index != null) this.byIndex.set(index, call);
    }
    if (id) call.id = id;
    if (part.function?.name) call.name = part.function.name;
    if (part.function?.arguments) call.arguments += part.function.arguments;
  }

  /** The whole calls, in the order they began; undefined when one has no id or no name, so it can't be answered. */
  whole(): ToolCall[] | undefined {
    return this.calls.every((call) => call.id !== "" && call.name !== "") ? this.calls : undefined;
  }
}

/** An agent message as OpenAI's chat completions format sends it: an assistant turn's empty text as null. */
function wireMessage(message: AgentMessage): Record<string, unknown> {
  switch (message.role) {
    case "assistant":
      return {
        role: "assistant",
        content: message.content === "" ? null : message.content,
        ...(message.toolCalls.length === 0
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
              })),
            }),
      };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    default:
      return message;
  }
}

/** The request's `tools`, each taking no argument, and its `tool_choice`; nothing for a call with no tools. */
function toolFields({ tools, toolChoice }: StreamOptions): Record<string, unknown> {
  if (tools === undefined || tools.length === 0) return {};
  return {
    tools: tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    })),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
  };
}

/**
 * A model on OpenRouter whose answers stream (`stream: true`, spec #1072): the same routing as `openRouterModel`
 * (`OPENROUTER_PROVIDER`, pinned to `only` when given), `maxTokens` as `max_tokens`, and its usage read from the
 * stream's last chunk, which OpenRouter always sends before `[DONE]` (openrouter.ai/docs/api/reference/streaming). A
 * refusal is a delta's `refusal`, the last finish reason `content_filter` (whatever text came before it), or an answer
 * with no text and no tool call; a last finish reason `length` marks the answer `truncated`. With `tools` (#1157), it
 * sends them as OpenRouter's `tools` and reads each delta's `tool_calls` pieces into whole calls; a call with no id or
 * name fails the stream. One timeout covers the call and the whole stream. Paid.
 * Its failures name the call as `step` and say only the status or code, never the prompt or the answer.
 */
export function openRouterStreamingModel({
  apiKey,
  model,
  only,
  maxTokens,
  fetch = globalThis.fetch,
  timeoutMs = JUDGE_CALL_TIMEOUT_MS,
  step = JUDGE_MODEL_CALL,
}: {
  apiKey: string;
  model: string;
  only?: readonly string[];
  maxTokens?: number;
  fetch?: Fetch;
  timeoutMs?: number;
  step?: string;
}): StreamingModel {
  const failure = (status: number | undefined) => (error: unknown) =>
    new ModelCallFailed(callFailure(step, new CallFailed(step, status, error, timeoutMs)));
  /** A stream that failed after it began: it may have run, so it was billed, at `usage` when the stream stated one. */
  const brokenOff = (why: string, usage?: ModelUsage) =>
    new ModelCallFailed(`${step} ${why}`, { usage });

  async function read(response: Response, onText: (text: string) => void): Promise<StreamedAnswer> {
    let content = "";
    let refused = false;
    let usage: ModelUsage | undefined;
    /** The last finish reason a chunk gave; OpenRouter repeats it in the usage chunk. */
    let finishReason: string | undefined;
    const toolCalls = new ToolCallPieces();
    let ended = false;
    for await (const data of sseData(response.body!, failure(response.status))) {
      if (data === "[DONE]") {
        ended = true;
        break;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw brokenOff("streamed a chunk that isn't JSON");
      }
      const chunk = StreamChunk.safeParse(parsed);
      if (!chunk.success) throw brokenOff("streamed a chunk that isn't a chat completion chunk");
      const { choices, error } = chunk.data;
      const choice = choices?.[0];
      if (error != null || choice?.finish_reason === "error") {
        throw brokenOff(`failed mid-stream: ${String(error?.code ?? "error")}`);
      }
      if (choice?.delta?.refusal) refused = true;
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      const text = choice?.delta?.content;
      if (text) {
        content += text;
        onText(text);
      }
      for (const part of choice?.delta?.tool_calls ?? []) toolCalls.add(part);
      if (chunk.data.usage !== undefined) usage = readUsage(chunk.data.usage) ?? usage;
    }
    // The whole stream was read: a usage it stated is what the call cost, though its answer can't be used.
    if (!ended) throw brokenOff("stream ended before [DONE]", usage);
    const calls = toolCalls.whole();
    if (calls === undefined) throw brokenOff("streamed a tool call with no id or name", usage);
    const stated = usage === undefined ? {} : { usage };
    if (refused || finishReason === "content_filter" || (!content.trim() && calls.length === 0)) {
      return { refusal: true, ...stated };
    }
    const truncated = finishReason === "length" ? { truncated: true as const } : {};
    const asked = calls.length === 0 ? {} : { toolCalls: calls };
    return { refusal: false, content, ...truncated, ...asked, ...stated };
  }

  return {
    model,
    async stream(messages, options = {}) {
      let response: Response;
      try {
        response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: messages.map(wireMessage),
            ...toolFields(options),
            stream: true,
            ...openRouterExtraBody({ only, maxTokens }),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw failure(undefined)(error);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw answeredStatus(step, response.status);
      }
      if (response.body === null) throw brokenOff("answered no stream");
      return { read: (onText) => read(response, onText) };
    },
  };
}
