// Ask Warden's agent (#1157), below its route: the graph sends nothing to LangSmith, whatever LangSmith's environment
// variables say. @langchain/core's callback manager turns LangSmith tracing on by itself when LANGSMITH_TRACING or
// LANGCHAIN_TRACING_V2 is "true"; every request leaving the process is caught at `fetch`. The route's tests
// (server/test/chat-agent.test.ts) hold the graph's calls and tools.
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, StreamedAnswer } from "../guard/judge-model.ts";
import { createChatAgent, type AgentCall } from "./chat-agent.ts";

const MESSAGES: AgentMessage[] = [
  { role: "system", content: "Answer." },
  { role: "user", content: "Why is this Finding Open?" },
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Ask Warden's agent and LangSmith", () => {
  it.each([
    ["LANGSMITH_TRACING"],
    ["LANGCHAIN_TRACING_V2"],
    ["LANGSMITH_TRACING_V2"],
    ["LANGCHAIN_TRACING"],
  ])("sends nothing to LangSmith with %s set to true", async (variable) => {
    vi.stubEnv(variable, "true");
    vi.stubEnv("LANGSMITH_API_KEY", "lsv2_test_key");
    vi.stubEnv("LANGSMITH_ENDPOINT", "https://langsmith.invalid");
    vi.stubEnv("LANGCHAIN_CALLBACKS_BACKGROUND", "false");
    const sent: string[] = [];
    vi.stubGlobal("fetch", (url: unknown) => {
      sent.push(String(url));
      return Promise.resolve(Response.json({}));
    });
    const answers: StreamedAnswer[] = [
      {
        refusal: false,
        content: "",
        toolCalls: [{ id: "call_1", name: "status_history", arguments: "{}" }],
      },
      { refusal: false, content: "It was marked False positive." },
    ];
    const call: AgentCall = () => Promise.resolve(answers.shift()!);
    const agent = createChatAgent({
      call,
      tools: new Map([
        ["status_history", () => Promise.resolve({ lines: ["Status history"], entries: [] })],
      ]),
    });

    const outcome = await agent.run(MESSAGES);
    await awaitAllCallbacks();
    // LangSmith's client sends its batches on a timer: give it longer than its first delay.
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(outcome.calls).toBe(2);
    expect(sent).toEqual([]);
  });
});
