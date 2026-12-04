// Ask Warden's agent (#1157), below its route: the graph sends nothing to LangSmith, whatever LangSmith's environment
// variables say. @langchain/core's callback manager turns LangSmith tracing on by itself when LANGSMITH_TRACING or
// LANGCHAIN_TRACING_V2 is "true"; every request leaving the process is caught at `fetch`. The route's tests
// (server/test/chat-agent.test.ts) hold the graph's calls and tools.
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, StreamedAnswer } from "../guard/judge-model.ts";
import type { Finding } from "@warden/contracts";
import type { HistoryEntry } from "../../findings/index.ts";
import {
  chatTools,
  createChatAgent,
  NO_SUCH_TOOL,
  TOOL_ALREADY_ANSWERED,
  type AgentCall,
  type ChatTools,
} from "./chat-agent.ts";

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

/** An answer asking for each of `names` in turn, its call ids `<prefix>1`, `<prefix>2`, … */
const asking = (names: string[], prefix = "call_"): StreamedAnswer => ({
  refusal: false,
  content: "",
  toolCalls: names.map((name, i) => ({ id: `${prefix}${i + 1}`, name, arguments: "{}" })),
});

const FINAL: StreamedAnswer = { refusal: false, content: "Answered." };

/** The two tools, faked: each counts its reads and answers one line naming itself. */
function countedTools() {
  const reads = { status_history: 0, fix_pr: 0 };
  const tools: ChatTools = new Map(
    (["status_history", "fix_pr"] as const).map((name) => [
      name,
      () => {
        reads[name]++;
        return Promise.resolve({ lines: [`${name} result`], entries: [] });
      },
    ]),
  );
  return { reads, tools };
}

/** An agent call answering `answers` in turn, keeping the messages each call was given. */
function callsIn(...answers: StreamedAnswer[]) {
  const seen: AgentMessage[][] = [];
  const call: AgentCall = (messages) => {
    seen.push(structuredClone(messages));
    return Promise.resolve(answers.shift()!);
  };
  return { call, seen };
}

/** The tool messages in `messages`, as [call id, content] pairs. */
const toolResults = (messages: AgentMessage[]) =>
  messages.flatMap((m) => (m.role === "tool" ? [[m.toolCallId, m.content] as const] : []));

const alreadyAnswered = (name: string) => `<${name}>\n${TOOL_ALREADY_ANSWERED}\n</${name}>`;

describe("Ask Warden's agent: one read per tool per question (#1163)", () => {
  it("runs status_history once for an answer asking for it 40 times: one full result and 39 TOOL_ALREADY_ANSWERED, one per call id", async () => {
    const { reads, tools } = countedTools();
    const { call, seen } = callsIn(asking(Array(40).fill("status_history")), FINAL);

    const outcome = await createChatAgent({ call, tools }).run(MESSAGES);

    expect(outcome.calls).toBe(2);
    expect(reads.status_history).toBe(1);
    const results = toolResults(seen[1]!);
    expect(results.map(([id]) => id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `call_${i + 1}`),
    );
    expect(results[0]![1]).toBe("<status_history>\nstatus_history result\n</status_history>");
    for (const [, content] of results.slice(1))
      expect(content).toBe(alreadyAnswered("status_history"));
  });

  it("runs each tool once for an answer asking for status_history and fix_pr twice each", async () => {
    const { reads, tools } = countedTools();
    const { call, seen } = callsIn(
      asking(["status_history", "fix_pr", "status_history", "fix_pr"]),
      FINAL,
    );

    await createChatAgent({ call, tools }).run(MESSAGES);

    expect(reads).toEqual({ status_history: 1, fix_pr: 1 });
    expect(toolResults(seen[1]!)).toEqual([
      ["call_1", "<status_history>\nstatus_history result\n</status_history>"],
      ["call_2", "<fix_pr>\nfix_pr result\n</fix_pr>"],
      ["call_3", alreadyAnswered("status_history")],
      ["call_4", alreadyAnswered("fix_pr")],
    ]);
  });

  it("answers a later call's ask for a tool an earlier call ran with TOOL_ALREADY_ANSWERED, and still reads a tool not yet run", async () => {
    const { reads, tools } = countedTools();
    const { call, seen } = callsIn(
      asking(["status_history"], "a_"),
      asking(["status_history", "fix_pr"], "b_"),
      FINAL,
    );

    const outcome = await createChatAgent({ call, tools }).run(MESSAGES);

    expect(outcome.calls).toBe(3);
    expect(reads).toEqual({ status_history: 1, fix_pr: 1 });
    expect(toolResults(seen[2]!)).toEqual([
      ["a_1", "<status_history>\nstatus_history result\n</status_history>"],
      ["b_1", alreadyAnswered("status_history")],
      ["b_2", "<fix_pr>\nfix_pr result\n</fix_pr>"],
    ]);
  });

  it("answers a made-up tool asked for twice in one answer with NO_SUCH_TOOL twice, reading nothing", async () => {
    const { reads, tools } = countedTools();
    const { call, seen } = callsIn(asking(["delete_findings", "delete_findings"]), FINAL);

    await createChatAgent({ call, tools }).run(MESSAGES);

    expect(reads).toEqual({ status_history: 0, fix_pr: 0 });
    expect(toolResults(seen[1]!)).toEqual([
      ["call_1", NO_SUCH_TOOL],
      ["call_2", NO_SUCH_TOOL],
    ]);
  });
});

describe("Ask Warden's status_history: Warden's own reasons by kind (#1163)", () => {
  const FINDING = {
    id: "finding-1163",
    module: "guard",
    status: "fixed",
    unconfirmed_fix: null,
  } as unknown as Finding;

  const entry = (
    cause: HistoryEntry["cause"],
    reason: string,
    before: HistoryEntry["status_before"] = "open",
  ): HistoryEntry => ({
    at: "2026-12-01T10:00:00.000Z",
    status_before: before,
    status_after: "fixed",
    severity_before: "high",
    severity_after: "high",
    cause,
    reason,
    proposal: null,
  });

  /** What an entry line sends after its `Reason: `. */
  const reasonOf = (line: string) => line.slice(line.indexOf("Reason: ") + "Reason: ".length);

  /** status_history's entries for a Finding whose history is `history`. */
  async function sent(history: HistoryEntry[]) {
    const tools = chatTools(
      {
        findings: { history: () => Promise.resolve(history), byIds: () => Promise.resolve([]) },
        fixPrs: { newest: () => Promise.resolve(undefined) },
        writeGrants: { list: () => Promise.resolve([]) },
      },
      "team-1163",
      FINDING,
    );
    return (await tools.get("status_history")!()).entries;
  }

  it.each([
    ["scan", "opened by Scan scan-planted-1163", "opened by a Scan"],
    ["scan", "not seen by Scan scan-planted-1163", "not seen by a Scan"],
    ["spot_run", "opened by Spot run spot-planted-1163", "opened by a Spot run"],
    ["spot_run", "not seen by Spot run spot-planted-1163", "not seen by a Spot run"],
    [
      "spot_run",
      "Severity high to low, as seen by Spot run spot-planted-1163",
      "Severity high to low, as seen by a Spot run",
    ],
    // Whatever the wording: the cause's id is left out wherever it stands.
    ["scan", "scan-planted-1163 saw it (scan-planted-1163)", " saw it ()"],
  ] as const)("sends a %s's reason %j as %j", async (kind, reason, expected) => {
    const id = kind === "scan" ? "scan-planted-1163" : "spot-planted-1163";
    const [line] = await sent([entry({ kind, id }, reason)]);
    expect(reasonOf(line!)).toBe(expected);
    expect(line).not.toContain(id);
  });

  it("sends a person's reason and the Job's reason as written, even holding a run's name", async () => {
    const person = "Not real: Scan scan-planted-1163 misread it";
    const job = "Accepted until 2026-11-01T00:00:00.000Z, past at 2026-12-01T00:00:00.000Z";
    const lines = await sent([
      entry({ kind: "person", id: "user_1163" }, person),
      entry({ kind: "job", id: "daily" }, job),
    ]);
    expect(lines.map(reasonOf)).toEqual([person, job]);
  });
});
