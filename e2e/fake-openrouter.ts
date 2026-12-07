// OpenRouter as the browser tests' server sees it (spec #1072, slice 2b-i). This module only defines the fake and runs
// nothing: `fake-openrouter-preload.ts`, loaded with `--import` into the server (the global setup's NODE_OPTIONS),
// installs it there, in place of `globalThis.fetch` for https://openrouter.ai, passing every other address on. No test
// reaches OpenRouter, and the server's key is a stand-in.
//
// Every request to OpenRouter gets an answer here. `POST /api/v1/chat/completions` with `stream: true` (Ask Warden's
// call) gets ANSWER_PIECES as server-sent events, one chunk a piece, then OpenRouter's usage chunk with a tiny stated
// cost (so a Team's daily limit is never reached) and `[DONE]`, except when its question carries `callsTool`'s marker
// and it holds no tool result yet: then it asks for that tool (#1157), so Ask Warden's agent makes a second call,
// which gets the canned answer. A question carrying ANSWERS_MARKDOWN gets ANSWER_MARKDOWN_PIECES in place of the
// canned answer (#1213). A question with no marker gets one call. Any other request, the Judge's unstreamed call among
// them, gets a 400, which the Judge reads as an unbilled refusal. Each request is appended to the file `log` names
// (`E2E_FAKE_OPENROUTER_LOG`), when set, as one JSON line of its method, path and JSON body, as the GitHub fake logs,
// never its headers, so never its Authorization. Only the server's own requests are logged: a Judge run is a child
// process that gets only the variables the server's starter names (`HANDED_ON` and `JUDGE_VARIABLES` in
// `local-scan-job-starter.ts`), so the fake, loaded there too through NODE_OPTIONS, answers a Judge run's request
// without logging it. Only `node:` modules are imported: Node loads this file as it is, types stripped.
import { appendFileSync } from "node:fs";

/** One request the fake answered, as it logs it. `body` is the request's JSON body, or null when it had none. */
export type Logged = { method: string; path: string; body: unknown };

/** The canned answer every streamed request gets, in the pieces it streams. Plain text, as the panel shows it. */
export const ANSWER_PIECES = [
  "This Finding is a canned answer from the e2e fake of OpenRouter. ",
  "It streams in pieces, ",
  "so the panel shows each one as it arrives.",
] as const;

/** The whole canned answer, as the panel shows it once the stream ends. */
export const ANSWER = ANSWER_PIECES.join("");

/** The marker a test puts in its question so the fake answers it with ANSWER_MARKDOWN_PIECES instead (#1213). */
export const ANSWERS_MARKDOWN = "[e2e: answer markdown]";

/** NVD's page for the CVE the Markdown answer links to. */
export const NVD_ADDRESS = "https://nvd.nist.gov/vuln/detail/CVE-2023-36188";

/**
 * An answer in Markdown, as the model writes one: bold, a code span, a link split across pieces, and a list. The
 * panel shows it as its subset (docs/design.md's Chat message row).
 */
export const ANSWER_MARKDOWN_PIECES = [
  "Upgrade **langchain** to **0.0.339**. See [CVE-2023-36188](https://nvd.nist.g",
  "ov/vuln/detail/CVE-2023-36188) for `pkg:pypi/langchain`.\n\n",
  "- **EPSS:** 0.44711, a long address https://osv.dev/vulnerability/GHSA-45pg-36p6-83v9-and-a-path-that-goes-on-and-on-and-on\n",
  "- **KEV:** not listed",
] as const;

/** The usage the stream's last chunk states: OpenRouter's tokens and a cost in dollars small enough never to add up. */
export const ANSWER_USAGE = { prompt_tokens: 900, completion_tokens: 40, cost: 0.0001 } as const;

const OPENROUTER_HOST = "openrouter.ai";
const COMPLETIONS_PATH = "/api/v1/chat/completions";
const MODEL = "anthropic/claude-haiku-5.5";

/** One streamed chunk carrying `content`, with `finishReason` and `usage` when given, as OpenRouter sends it. */
const chunk = (content: string, finishReason: string | null = null, usage?: object) => ({
  id: "gen-e2e-fake",
  object: "chat.completion.chunk",
  model: MODEL,
  choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finishReason }],
  ...(usage === undefined ? {} : { usage }),
});

/** Ask Warden's four read tools (#1157, #1169), which a question's marker may ask the fake to call. */
const TOOL_NAMES = ["status_history", "fix_pr", "pack_rules", "scan_coverage"] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** The marker a test puts in its question so the fake's first answer to it asks for `tool`. */
export const callsTool = (tool: ToolName) => `[e2e: call ${tool}]`;

// The names are letters and underscores only, so they go into the pattern as they are.
const MARKER = new RegExp(`\\[e2e: call (${TOOL_NAMES.join("|")})\\]`);

const usage = {
  ...ANSWER_USAGE,
  total_tokens: ANSWER_USAGE.prompt_tokens + ANSWER_USAGE.completion_tokens,
};

/** `pieces` as server-sent events: a keep-alive, a chunk a piece, the usage chunk, then `[DONE]`. */
const streamedAnswer = (pieces: readonly string[]) =>
  serverSent([...pieces.map((piece) => chunk(piece)), chunk("", "stop", usage)]);

/** A call to `tool` with no argument, as OpenRouter streams one: the call in one chunk, then the usage chunk. */
const streamedToolCall = (tool: ToolName) =>
  serverSent([
    {
      ...chunk(""),
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: "call_e2e_1",
                type: "function",
                function: { name: tool, arguments: "{}" },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    chunk("", "tool_calls", usage),
  ]);

/**
 * The tool a request's question asks the fake to call, unless the request already holds a tool's result. The question
 * is the last user message: an earlier turn's question, sent before it from the person's stored conversation (#1185),
 * asks for nothing.
 */
function toolAskedFor(body: unknown): ToolName | undefined {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] }).messages ?? [];
  if (messages.some((message) => message.role === "tool")) return undefined;
  const question = questionOf(body);
  if (question === undefined) return undefined;
  return MARKER.exec(question)?.[1] as ToolName | undefined;
}

/** A request's question: its last user message, or undefined when it holds none as text. */
function questionOf(body: unknown): string | undefined {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] }).messages ?? [];
  const question = messages.findLast((message) => message.role === "user")?.content;
  return typeof question === "string" ? question : undefined;
}

/** `chunks` as server-sent events: a keep-alive, a `data:` event a chunk, then `[DONE]`. */
function serverSent(chunks: object[]): Response {
  const events = [
    ": OPENROUTER PROCESSING\n\n",
    ...chunks.map((sent) => `data: ${JSON.stringify(sent)}\n\n`),
    "data: [DONE]\n\n",
  ];
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const event = events.shift();
      if (event === undefined) controller.close();
      else controller.enqueue(encoder.encode(event));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** OpenRouter's 400, the error body it sends for a request it won't take. */
const badRequest = () =>
  Response.json(
    { error: { code: 400, message: "The e2e fake of OpenRouter answers only streamed requests" } },
    { status: 400 },
  );

/** A fake of OpenRouter's API, as a handler from a request to its answer. Each request is logged before it's answered. */
export function createFakeOpenRouter({ log }: { log?: string | undefined } = {}) {
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    let body: unknown;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    const logged: Logged = { method: request.method, path: url.pathname + url.search, body };
    if (log) appendFileSync(log, `${JSON.stringify(logged)}\n`);

    const streams =
      typeof body === "object" && body !== null && (body as { stream?: unknown }).stream === true;
    if (request.method !== "POST" || url.pathname !== COMPLETIONS_PATH || !streams) {
      return badRequest();
    }
    const tool = toolAskedFor(body);
    if (tool !== undefined) return streamedToolCall(tool);
    return streamedAnswer(
      questionOf(body)?.includes(ANSWERS_MARKDOWN) ? ANSWER_MARKDOWN_PIECES : ANSWER_PIECES,
    );
  };
}

/** `globalThis.fetch` with `handle` answering OpenRouter, and every other address passed on. */
export function fakeFetch(
  handle: (request: Request) => Promise<Response>,
  passOn: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    // Read without building a Request: one built from a Request would use up the body passed on.
    const address = input instanceof Request ? input.url : String(input);
    return new URL(address).hostname === OPENROUTER_HOST
      ? handle(new Request(input, init))
      : passOn(input, init);
  };
}
