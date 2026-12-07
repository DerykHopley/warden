// The chat eval's paid services, faked at their HTTP boundary (#1082): one `fetch` that routes each request by its URL
// to Anthropic's Messages API, OpenRouter's chat completions or OpenRouter's models list, keeps every request in its
// route's list and answers with what the case gives that route. A URL with no route fails the case. No call leaves the
// machine.
import { OPENROUTER_BASE_URL } from "../../src/modules/guard/judge-model.ts";
import type { Fetch } from "../../src/http-call.ts";
import { ANTHROPIC_MESSAGES_URL } from "./anthropic-model.ts";

/** One request the fake got: its URL, headers and parsed JSON body (undefined for a request with none). */
export type PaidCall = { url: string; headers: Headers; body: Record<string, unknown> | undefined };

/** How a route answers one call: a JSON body (answered 200) or a whole Response; it may wait on the call's signal. */
export type Reply = (call: PaidCall, init: RequestInit) => unknown;

const ROUTES = {
  anthropic: ANTHROPIC_MESSAGES_URL,
  openRouter: `${OPENROUTER_BASE_URL}/chat/completions`,
  models: `${OPENROUTER_BASE_URL}/models`,
} as const;
type Route = keyof typeof ROUTES;

/**
 * The fake: `replies` answers each route's calls; `onCall` hears every call as it comes, before it's answered, so a
 * test can order calls against what the run printed.
 */
export function fakePaid(
  replies: Partial<Record<Route, Reply>>,
  onCall: (route: Route, call: PaidCall) => void = () => {},
): { fetch: Fetch; calls: Record<Route, PaidCall[]> } {
  const calls: Record<Route, PaidCall[]> = { anthropic: [], openRouter: [], models: [] };
  const fetch: Fetch = async (url, init) => {
    const route = (Object.keys(ROUTES) as Route[]).find((name) => ROUTES[name] === url);
    const reply = route === undefined ? undefined : replies[route];
    if (route === undefined || reply === undefined)
      throw new Error(`fakePaid has no reply for ${url}`);
    const call: PaidCall = {
      url,
      headers: new Headers(init.headers),
      body:
        init.body === undefined || init.body === null
          ? undefined
          : (JSON.parse(String(init.body)) as Record<string, unknown>),
    };
    calls[route].push(call);
    onCall(route, call);
    const answer = await reply(call, init);
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return { fetch, calls };
}

/** An Anthropic Messages answer holding `text`, with its usage block, stopped for `stopReason`. */
export const anthropicMessage = (
  text: string,
  usage: { input_tokens: number; output_tokens: number } = {
    input_tokens: 1000,
    output_tokens: 100,
  },
  stopReason = "end_turn",
) => ({
  id: "msg_fake",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content: text === "" ? [] : [{ type: "text", text }],
  stop_reason: stopReason,
  usage,
});

/** The thinking block a tool-using answer opens with: Haiku 5.5's omitted form, empty text and its signature. */
export const THINKING_BLOCK = { type: "thinking", thinking: "", signature: "sig-fake" } as const;

/**
 * An Anthropic Messages answer asking for each of `calls` (#1170): the thinking block, `text` when it wrote any, then
 * a tool_use block per call with an empty input, stopped for `tool_use` unless `stopReason` says otherwise.
 */
export const anthropicToolUse = (
  calls: readonly { id: string; name: string }[],
  {
    text = "",
    usage = { input_tokens: 1000, output_tokens: 100 },
    stopReason = "tool_use",
  }: {
    text?: string;
    usage?: { input_tokens: number; output_tokens: number };
    stopReason?: string;
  } = {},
) => ({
  ...anthropicMessage("", usage, stopReason),
  content: [
    THINKING_BLOCK,
    ...(text === "" ? [] : [{ type: "text", text }]),
    ...calls.map(({ id, name }) => ({ type: "tool_use", id, name, input: {} })),
  ],
});

/** OpenRouter's models list holding each slug with its prompt and completion prices, in USD per token. */
export const modelsList = (prices: Record<string, [prompt: string, completion: string]>) => ({
  data: Object.entries(prices).map(([id, [prompt, completion]]) => ({
    id,
    name: id,
    pricing: { prompt, completion, request: "0" },
  })),
});
