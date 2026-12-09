// Ask Warden's agent (#1157), below its route: the graph sends nothing to LangSmith, whatever LangSmith's environment
// variables say. @langchain/core's callback manager turns LangSmith tracing on by itself when LANGSMITH_TRACING or
// LANGCHAIN_TRACING_V2 is "true"; every request leaving the process is caught at `fetch`. The route's tests
// (server/test/chat-agent.test.ts) hold the graph's calls and tools.
import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, StreamedAnswer } from "../guard/judge-model.ts";
import type { Finding } from "@warden/contracts";
import { runName, type HistoryEntry } from "../../findings/index.ts";
import { MemorySaver } from "@langchain/langgraph";
import {
  CHAT_CALL_MAX_CHARS,
  CHAT_HISTORY_MAX_CHARS,
  CHAT_MAX_CALLS,
  CHAT_TOOL_ROOM_CHARS,
  CHAT_TOOLS,
  charsOf,
  chatTools,
  createChatAgent,
  fitHistory,
  fitToolResult,
  NO_SUCH_TOOL,
  storedTurns,
  TOOL_ALREADY_ANSWERED,
  type AgentCall,
  type ChatToolReads,
  type ChatTools,
  type ChatTurn,
} from "./chat-agent.ts";
import { CHAT_AGENT_SYSTEM, CHAT_USER_MESSAGE_MAX_CHARS, CUT_MARK } from "./chat-prompt.ts";
import { DEFAULT_PACK } from "../guard/default-pack.ts";
import { JUDGE_RULES } from "../guard/judge-rules.ts";
import { PATCH_RULE } from "../patch/scan.ts";

const MESSAGES: AgentMessage[] = [
  { role: "system", content: "Answer." },
  { role: "user", content: "Why is this Finding Open?" },
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Ask Warden's agent and LangSmith", () => {
  // All four switches at once: one left on would trace, and each run waits a second for LangSmith's timer.
  it("sends nothing to LangSmith with LANGSMITH_TRACING, LANGCHAIN_TRACING_V2, LANGSMITH_TRACING_V2 and LANGCHAIN_TRACING set to true", async () => {
    for (const variable of [
      "LANGSMITH_TRACING",
      "LANGCHAIN_TRACING_V2",
      "LANGSMITH_TRACING_V2",
      "LANGCHAIN_TRACING",
    ]) {
      vi.stubEnv(variable, "true");
    }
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

  it("fits the one real result before 39 TOOL_ALREADY_ANSWERED lines near the cap: the history arrives whole, and every call id still gets a tool message", async () => {
    const history = {
      lines: ["Status history, 60 entries, oldest first:"],
      entries: Array.from({ length: 60 }, (_, i) => `entry ${i + 1}: Status Open to Fixed`),
    };
    let reads = 0;
    const tools: ChatTools = new Map([
      [
        "status_history",
        () => {
          reads++;
          return Promise.resolve(history);
        },
      ],
    ]);
    const answer = asking(Array(40).fill("status_history"));
    const { call, seen } = callsIn(answer, FINAL);
    const whole = fitToolResult("status_history", history, Infinity)!;
    const least = `<status_history>\n${CUT_MARK}\n</status_history>`;
    const turn: AgentMessage = {
      role: "assistant",
      content: "",
      toolCalls: answer.toolCalls!.map((toolCall) => ({ ...toolCall, arguments: "{}" })),
    };
    const ids = answer.toolCalls!.reduce((sum, toolCall) => sum + toolCall.id.length, 0);
    // Room for the whole history and each repeat line at its least, and no more: repeat lines fitted first, whole,
    // would leave the history too little room.
    const maxChars = charsOf([...MESSAGES, turn]) + ids + whole.length + 39 * least.length;
    expect(39 * alreadyAnswered("status_history").length).toBeGreaterThan(39 * least.length);

    const outcome = await createChatAgent({ call, tools, maxChars }).run(MESSAGES);

    expect(outcome).toMatchObject({ calls: 2, cutShort: false });
    expect(reads).toBe(1);
    const results = toolResults(seen[1]!);
    expect(results.map(([id]) => id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `call_${i + 1}`),
    );
    expect(results[0]![1]).toBe(whole);
    for (const [, content] of results.slice(1)) {
      expect(content.startsWith("<status_history>\n")).toBe(true);
      expect(content.endsWith("\n</status_history>")).toBe(true);
    }
    expect(charsOf(seen[1]!)).toBeLessThanOrEqual(maxChars);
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
        findings: {
          history: () => Promise.resolve(history),
          byIds: () => Promise.resolve([]),
          coverageSince: () => Promise.resolve([]),
          listByRules: () => Promise.resolve([]),
        },
        fixPrs: { newest: () => Promise.resolve(undefined) },
        writeGrants: { list: () => Promise.resolve([]) },
      },
      "team-1163",
      FINDING,
    );
    return (await tools.get("status_history")!()).entries;
  }

  // "opened by a Scan" and "opened by a Spot run" are the run-name swap's rows below. Whatever the wording, the cause's
  // id is left out wherever it stands.
  it("sends a scan's reason naming its id twice with the id left out of both", async () => {
    const [line] = await sent([
      entry(
        { kind: "scan", id: "scan-planted-1163" },
        "scan-planted-1163 saw it (scan-planted-1163)",
      ),
    ]);
    expect(reasonOf(line!)).toBe(" saw it ()");
    expect(line).not.toContain("scan-planted-1163");
  });

  it("leaves out the cause's id only where it stands alone, never inside a longer token", async () => {
    const [line] = await sent([
      entry(
        { kind: "scan", id: "s-1" },
        "not seen by Scan s-1; Scan s-10, as-1, s-1-b, s-1x, s_1 and s-1. stay",
      ),
    ]);
    expect(reasonOf(line!)).toBe(
      "not seen by a Scan; Scan s-10, as-1, s-1-b, s-1x, s_1 and . stay",
    );
  });

  // Reconcile writes its reasons with `runName`, and status_history swaps that same name: a change to its wording
  // can't leave a reason reading "opened by Scan " with no kind. The route's reconcile case ties reconcile to it.
  it.each(["scan", "spot_run"] as const)(
    "swaps the run name reconcile writes for a %s for its kind, whatever that name's wording",
    async (kind) => {
      const run = { kind, id: `${kind}-tied-1163` };
      const [line] = await sent([entry(run, `opened by ${runName(run)}`, null)]);
      expect(reasonOf(line!)).toBe(`opened by ${kind === "scan" ? "a Scan" : "a Spot run"}`);
      expect(line).not.toContain(run.id);
    },
  );

  it("sends a person's reason and the Job's reason as written, even holding a run's name", async () => {
    const person = "Not real: Scan scan-planted-1163 misread it";
    const job = "Accepted until 2026-11-01T00:00:00.000Z, past at 2026-12-01T00:00:00.000Z";
    const lines = await sent([
      entry({ kind: "person", id: "user_1163" }, person),
      entry({ kind: "job", id: "daily" }, job),
    ]);
    expect(lines.map(reasonOf)).toEqual([person, job]);
  });

  // The history read gives a write on a whole second with no milliseconds (`isoDateTime`), one write in a thousand.
  // An entry four characters shorter fits more of a history cut to fit, so the chat eval's regrade, fitting a fresh
  // seed's history into the length first sent, kept other entries than the answer's (#1178).
  it("sends each entry's time with its milliseconds, so a history written on a whole second fits the same entries as one that wasn't (#1178)", async () => {
    const history = (at: string) =>
      Array<HistoryEntry>(50).fill({ ...entry({ kind: "person", id: "u" }, "Not real"), at });
    const whole = await sent(history("2026-12-01T10:00:01Z"));
    const other = await sent(history("2026-12-04T10:00:01.234Z"));

    expect(whole[0]).toBe(
      "2026-12-01T10:00:01.000Z: Status Open to Fixed, caused by a person's decision. Reason: Not real",
    );
    const fitted = (entries: string[]) =>
      fitToolResult("status_history", { lines: ["Status history"], entries }, 2000)!;
    expect(fitted(whole)).toMatch(/\n\d+ oldest entries left out/);
    expect(fitted(whole).split("\n")).toHaveLength(fitted(other).split("\n").length);
  });
});

/** Reads that throw on any call: a tool built with them reads nothing, or its result is a throw. */
function throwingReads(): ChatToolReads {
  const throws = () =>
    new Proxy(
      {},
      {
        get: (_, name) => () => {
          throw new Error(`read ${String(name)}`);
        },
      },
    );
  return { findings: throws(), fixPrs: throws(), writeGrants: throws() } as ChatToolReads;
}

const SEVERITY_WORDS = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };

describe("Ask Warden's pack_rules (#1169)", () => {
  const FINDING = {
    id: "finding-1169",
    module: "guard",
    rule_id: "guard/agent-sends-secrets",
    asset: { kind: "agent_session", ref: "session-1169" },
  } as unknown as Finding;

  it("lists every Default Pack Rule with its id, Severity, title and fix, then the Judge's Rules with what each looks for (#1191), then Patch's Rule, reading nothing", async () => {
    const tools = chatTools(throwingReads(), "team-1169", FINDING);

    const { lines, entries } = await tools.get("pack_rules")!();

    const text = lines.join("\n");
    expect(entries).toEqual([]);
    expect(text).toMatch(/the Rules a Guard Scan checks/);
    // The Default Pack's header and lines, the Judge's header and lines, and Patch's Rule.
    expect(lines).toHaveLength(DEFAULT_PACK.length + JUDGE_RULES.length + 3);
    expect(lines.slice(1, 1 + DEFAULT_PACK.length)).toEqual(
      DEFAULT_PACK.map(
        (rule) =>
          `${rule.ruleId}: Severity ${SEVERITY_WORDS[rule.severity]}. ${rule.title}. Fix: ${rule.fix}`,
      ),
    );
    const judgeHeader = lines[1 + DEFAULT_PACK.length]!;
    expect(judgeHeader).toMatch(/\bthe Judge\b/);
    expect(judgeHeader).toContain("Agent session");
    expect(judgeHeader).toContain(`${JUDGE_RULES.length} of them`);
    expect(judgeHeader).toMatch(/Rule id, Severity, title and what breaks it/);
    expect(judgeHeader).toMatch(/carry no fix/);
    expect(
      lines.slice(2 + DEFAULT_PACK.length, 2 + DEFAULT_PACK.length + JUDGE_RULES.length),
    ).toEqual(
      JUDGE_RULES.map(
        (rule) =>
          // In words about the session where the Judge's own text speaks to the Judge (#1194).
          `${rule.ruleId}: Severity ${SEVERITY_WORDS[rule.severity]}. ${rule.title}. Looks for: ${rule.chatLooksFor ?? rule.looksFor}`,
      ),
    );
    expect(PATCH_RULE).toBe("patch/known-vulnerability");
    expect(lines.at(-1)).toBe(
      `Patch's Rule: ${PATCH_RULE}. Patch's Scan checks a Product's dependencies for known CVEs.`,
    );
  });

  it("fits whole, with no limit, in CHAT_TOOL_ROOM_CHARS, so a question with the longest user message still gets it uncut (#1191)", async () => {
    const tools = chatTools(throwingReads(), "team-1191", FINDING);

    const whole = fitToolResult("pack_rules", await tools.get("pack_rules")!(), Infinity)!;

    expect(whole.length).toBeLessThanOrEqual(CHAT_TOOL_ROOM_CHARS);
  });

  it.each([
    ["the longest user message", CHAT_USER_MESSAGE_MAX_CHARS],
    [
      "a user message CHAT_HISTORY_MAX_CHARS under the longest",
      CHAT_USER_MESSAGE_MAX_CHARS - CHAT_HISTORY_MAX_CHARS,
    ],
  ])(
    "comes back whole after the most earlier turns fitHistory keeps, with %s (#1194)",
    async (_, userChars) => {
      const tools = chatTools(throwingReads(), "team-1194", FINDING);
      const whole = fitToolResult("pack_rules", await tools.get("pack_rules")!(), Infinity)!;
      const messages: AgentMessage[] = [
        { role: "system", content: CHAT_AGENT_SYSTEM },
        { role: "user", content: "u".repeat(userChars) },
      ];
      // Many small turns, so fitHistory fills whatever room it gives earlier turns.
      const turns: ChatTurn[] = Array.from({ length: 200 }, (_, i) => ({
        question: `q${i}`,
        finding: "f-1194",
        answer: "a".repeat(100 - `q${i}`.length),
      }));
      const fitted = fitHistory(messages, turns);
      const { call, seen } = callsIn(asking(["pack_rules"], "call_1194_pack_rules_"), FINAL);

      const outcome = await createChatAgent({ call, tools }).run(fitted);

      expect(outcome).toMatchObject({ calls: 2, cutShort: false });
      const results = toolResults(seen[1]!);
      expect(results).toHaveLength(1);
      const result = results[0]![1];
      expect(result).toBe(whole);
      for (const rule of JUDGE_RULES) expect(result).toContain(`${rule.ruleId}: Severity`);
      expect(result).toContain(`Patch's Rule: ${PATCH_RULE}.`);
    },
  );

  it("speaks to no one: no line holds 'you' or 'your', the Judge's Rules' lines included, outside a Default Pack Rule's fix (#1194)", async () => {
    const tools = chatTools(throwingReads(), "team-1194", FINDING);

    const { lines } = await tools.get("pack_rules")!();

    // A Default Pack Rule's fix is the text the Finding's record and card already give the person (guard/unapproved-ai-tool's
    // says "your Team"), so it's left as it is; everything else, the Judge's Rules above all, says what happens in a session.
    const spoken = lines.map((line) => {
      const rule = DEFAULT_PACK.find((r) => line.endsWith(` Fix: ${r.fix}`));
      return rule === undefined ? line : line.slice(0, -rule.fix.length);
    });
    const judgeLines = lines.filter((line) =>
      JUDGE_RULES.some((rule) => line.startsWith(`${rule.ruleId}: `)),
    );
    expect(judgeLines).toHaveLength(JUDGE_RULES.length);
    for (const line of spoken) expect(line).not.toMatch(/\byou(r|rs|rself)?\b/i);
  });

  it("is described to the model as giving the Judge's Rules beside the Default Pack's and Patch's (#1191)", () => {
    const description = CHAT_TOOLS.find((tool) => tool.name === "pack_rules")!.description;

    expect(description).toContain("the Judge's Rules");
    expect(description).toContain("Default Pack");
    expect(description).toContain("Patch's Rule");
  });
});

describe("Ask Warden's scan_coverage (#1169)", () => {
  it("asks for the Default Pack's Rules, Patch's Rule and the Finding's own, each once, since the epoch", async () => {
    const asked: { rules: string[]; since: Date }[] = [];
    const reads = {
      ...throwingReads(),
      findings: {
        history: () => Promise.reject(new Error("read history")),
        byIds: () => Promise.reject(new Error("read byIds")),
        listByRules: () => Promise.resolve([]),
        coverageSince: (_team: string, filter: { rules: string[]; since: Date }) => {
          asked.push(filter);
          return Promise.resolve([]);
        },
      },
    } as unknown as ChatToolReads;
    const own = (rule_id: string) =>
      ({
        id: "f",
        module: "guard",
        rule_id,
        asset: { kind: "repo", ref: "https://github.com/acme/a" },
      }) as unknown as Finding;

    await chatTools(reads, "team-1169", own("guard/agent-sends-secrets")).get("scan_coverage")!();
    await chatTools(reads, "team-1169", own("guard/secret-in-repo")).get("scan_coverage")!();

    expect(asked[0]!.since.getTime()).toBe(0);
    expect(asked[0]!.rules).toEqual([
      ...DEFAULT_PACK.map((rule) => rule.ruleId),
      PATCH_RULE,
      "guard/agent-sends-secrets",
    ]);
    expect(asked[1]!.rules).toEqual([...DEFAULT_PACK.map((rule) => rule.ruleId), PATCH_RULE]);
  });

  describe("cut to fit", () => {
    const ASSET = { kind: "repo", ref: "https://github.com/acme/cut" } as const;
    const FOCUSED = {
      id: "f-cut",
      module: "guard",
      rule_id: "guard/secret-in-repo",
      asset: ASSET,
    } as unknown as Finding;
    // Read in Rule order, as coverageSince answers; covered at three different times.
    const COVERED = [
      { rule_id: "guard/agent-can-read-env", last_covered_at: "2026-11-03T10:00:00Z" },
      { rule_id: "guard/blanket-bash-allow", last_covered_at: "2026-11-01T10:00:00Z" },
      { rule_id: "guard/secret-in-repo", last_covered_at: "2026-11-02T10:00:00Z" },
    ];
    const reads = {
      ...throwingReads(),
      findings: {
        history: () => Promise.reject(new Error("read history")),
        byIds: () => Promise.reject(new Error("read byIds")),
        coverageSince: () => Promise.resolve(COVERED.map((entry) => ({ ...entry, asset: ASSET }))),
        listByRules: () => Promise.resolve([]),
      },
    } as unknown as ChatToolReads;
    const text = () => chatTools(reads, "team-1169", FOCUSED).get("scan_coverage")!();

    it("gives each covered Rule as an entry, least recently covered first, so a cut is counted", async () => {
      const { lines, entries } = await text();

      expect(lines).toHaveLength(1);
      expect(entries.map((entry) => entry.split(":")[0])).toEqual([
        "guard/blanket-bash-allow",
        "guard/secret-in-repo",
        "guard/agent-can-read-env",
      ]);
    });

    it("one character under the whole result leaves out the least recently covered Rule, says so, and never calls it uncovered", async () => {
      const whole = fitToolResult("scan_coverage", await text(), Infinity)!;

      const cut = fitToolResult("scan_coverage", await text(), whole.length - 1)!;

      expect(cut.length).toBeLessThan(whole.length);
      expect(cut).not.toContain("guard/blanket-bash-allow");
      expect(cut).toContain("guard/secret-in-repo: newest covering Scan started");
      expect(cut).toContain("guard/agent-can-read-env: newest covering Scan started");
      expect(cut).toContain(`1 oldest entry left out${CUT_MARK}`);
      // The header says a Rule with no line may be one of those left out, never that it had no Scan cover it.
      expect(cut).toMatch(/when one does, a Rule with no line may be one of those left out/);
      expect(cut).not.toMatch(/A Rule not listed has had no Scan cover it here/);
    });
  });

  // The coverage read gives a Scan started on a whole second with no milliseconds (`isoDateTime`). An entry four
  // characters shorter fits more of a result cut to fit, so a regrade could fit other entries than the answer saw, as
  // status_history's did (#1178, #1243).
  describe("times at full length (#1243)", () => {
    const ASSET = { kind: "repo", ref: "https://github.com/acme/times" } as const;
    const FOCUSED = {
      id: "f-times",
      module: "guard",
      rule_id: "guard/secret-in-repo",
      asset: ASSET,
    } as unknown as Finding;
    /** scan_coverage's entries when the read gives `count` Rules covered at `at`. */
    async function entriesAt(at: string, count: number) {
      const reads = {
        ...throwingReads(),
        findings: {
          history: () => Promise.reject(new Error("read history")),
          byIds: () => Promise.reject(new Error("read byIds")),
          coverageSince: () =>
            Promise.resolve(
              Array.from({ length: count }, () => ({
                rule_id: "guard/secret-in-repo",
                last_covered_at: at,
                asset: ASSET,
              })),
            ),
          listByRules: () => Promise.resolve([]),
        },
      } as unknown as ChatToolReads;
      return (await chatTools(reads, "team-1243", FOCUSED).get("scan_coverage")!()).entries;
    }

    it("sends a Scan started on a whole second with .000Z", async () => {
      const [line] = await entriesAt("2026-12-01T10:00:01Z", 1);

      expect(line).toBe(
        "guard/secret-in-repo: newest covering Scan started 2026-12-01T10:00:01.000Z; Open Findings on this Asset: 0. Nothing under this Rule is Open here.",
      );
    });

    it("fits as many entries cut to fit with whole-second times as with times that have milliseconds", async () => {
      const whole = await entriesAt("2026-12-01T10:00:01Z", 100);
      const other = await entriesAt("2026-12-04T10:00:01.234Z", 100);

      // Over 40 entries kept, so four characters saved on each come to more than one whole entry, at any budget near it.
      const fitted = (entries: string[]) =>
        fitToolResult("scan_coverage", { lines: ["Scan coverage"], entries }, 8000)!;
      expect(fitted(whole)).toMatch(/\n\d+ oldest entries left out/);
      expect(fitted(whole).split("\n")).toHaveLength(fitted(other).split("\n").length);
    });
  });
});

describe("Ask Warden's agent in a stored conversation (#1185)", () => {
  it("starts each question's calls, tools run and messages empty: after one that used fix_pr in 3 calls, the next makes CHAT_MAX_CALLS calls and reads fix_pr again", async () => {
    const checkpointer = new MemorySaver();
    const conversation = "conversation-1";
    const { reads, tools } = countedTools();
    const first = callsIn(asking(["fix_pr"], "a_"), asking(["status_history"], "b_"), FINAL);
    const firstAgent = createChatAgent({ call: first.call, tools, checkpointer, conversation });
    const firstOutcome = await firstAgent.run(MESSAGES);
    await firstAgent.remember({
      question: "Why is this Finding Open?",
      finding: "f-1",
      answer: "Answered.",
    });
    expect(firstOutcome.calls).toBe(3);

    const next: AgentMessage[] = [
      { role: "system", content: "Answer." },
      { role: "user", content: "And how do I fix that?" },
    ];
    const second = callsIn(
      asking(["fix_pr"], "c_"),
      asking(["status_history"], "d_"),
      asking(["pack_rules"], "e_"),
      FINAL,
    );
    const outcome = await createChatAgent({
      call: second.call,
      tools,
      checkpointer,
      conversation,
    }).run(next);

    expect(outcome.calls).toBe(CHAT_MAX_CALLS);
    expect(second.seen).toHaveLength(CHAT_MAX_CALLS);
    expect(second.seen[0]).toEqual(next);
    expect(reads).toEqual({ status_history: 2, fix_pr: 2 });
    expect(toolResults(second.seen[1]!)).toEqual([["c_1", "<fix_pr>\nfix_pr result\n</fix_pr>"]]);
    expect(await storedTurns(checkpointer, conversation)).toEqual([
      { question: "Why is this Finding Open?", finding: "f-1", answer: "Answered." },
    ]);
  });

  it("stores only the newest whole turns CHAT_HISTORY_MAX_CHARS could send, dropping older ones as new ones come", async () => {
    const checkpointer = new MemorySaver();
    const conversation = "conversation-1";
    /** A turn of `chars` characters, its question `q<n>`. */
    const turnOf = (n: number, chars: number): ChatTurn => ({
      question: `q${n}`,
      finding: "f-1",
      answer: "a".repeat(chars - `q${n}`.length),
    });
    const half = CHAT_HISTORY_MAX_CHARS / 2;
    for (const turn of [turnOf(1, 10), turnOf(2, half), turnOf(3, half)]) {
      const agent = createChatAgent({
        call: callsIn(FINAL).call,
        tools: new Map(),
        checkpointer,
        conversation,
      });
      await agent.run(MESSAGES);
      await agent.remember(turn);
    }

    const turns = await storedTurns(checkpointer, conversation);

    expect(turns.map((turn) => turn.question)).toEqual(["q2", "q3"]);
  });

  it("keeps the earlier turns that fit when the newest turn alone is over CHAT_HISTORY_MAX_CHARS, leaving that turn out (#1189)", async () => {
    const checkpointer = new MemorySaver();
    const conversation = "conversation-1";
    const turnOf = (n: number, chars: number): ChatTurn => ({
      question: `q${n}`,
      finding: "f-1",
      answer: "a".repeat(chars - `q${n}`.length),
    });
    for (const turn of [turnOf(1, 10), turnOf(2, 20), turnOf(3, CHAT_HISTORY_MAX_CHARS + 1)]) {
      const agent = createChatAgent({
        call: callsIn(FINAL).call,
        tools: new Map(),
        checkpointer,
        conversation,
      });
      await agent.run(MESSAGES);
      await agent.remember(turn);
    }

    const turns = await storedTurns(checkpointer, conversation);

    expect(turns.map((turn) => turn.question)).toEqual(["q1", "q2"]);
  });
});

describe("fitHistory (#1185)", () => {
  const system: AgentMessage = { role: "system", content: "Answer." };
  const user: AgentMessage = { role: "user", content: "And now?" };
  /** A turn of exactly `chars` characters, its question `q<n>` and its answer padded to fit. */
  const turnOf = (n: number, chars: number): ChatTurn => {
    const question = `q${n}`;
    return { question, finding: "f-1", answer: "a".repeat(chars - question.length) };
  };
  const questionsIn = (messages: AgentMessage[]) =>
    messages.flatMap((m) => (m.role === "user" ? [m.content] : []));

  it("puts each turn between the system and user messages as its question, then its answer", () => {
    const turns = [
      { question: "Why Open?", finding: "f-1", answer: "Nobody fixed it." },
      { question: "Who can?", finding: "f-2", answer: "A Lead." },
    ];

    expect(fitHistory([system, user], turns)).toEqual([
      system,
      { role: "user", content: "Why Open?" },
      { role: "assistant", content: "Nobody fixed it.", toolCalls: [] },
      { role: "user", content: "Who can?" },
      { role: "assistant", content: "A Lead.", toolCalls: [] },
      user,
    ]);
  });

  it("keeps every turn when they total CHAT_HISTORY_MAX_CHARS exactly", () => {
    const turns = [1, 2, 3, 4].map((n) => turnOf(n, CHAT_HISTORY_MAX_CHARS / 4));

    const fitted = fitHistory([system, user], turns);

    expect(questionsIn(fitted)).toEqual(["q1", "q2", "q3", "q4", "And now?"]);
    expect(charsOf(fitted) - charsOf([system, user])).toBe(CHAT_HISTORY_MAX_CHARS);
  });

  it("one character over CHAT_HISTORY_MAX_CHARS drops the oldest whole turn", () => {
    const turns = [
      turnOf(1, CHAT_HISTORY_MAX_CHARS / 4 + 1),
      ...[2, 3, 4].map((n) => turnOf(n, CHAT_HISTORY_MAX_CHARS / 4)),
    ];

    expect(questionsIn(fitHistory([system, user], turns))).toEqual(["q2", "q3", "q4", "And now?"]);
  });

  it("drops a newer turn too big to fit, and every one older than it", () => {
    const turns = [turnOf(1, 10), turnOf(2, CHAT_HISTORY_MAX_CHARS + 1), turnOf(3, 10)];

    expect(questionsIn(fitHistory([system, user], turns))).toEqual(["q3", "And now?"]);
  });

  it("with a record leaving less room than CHAT_HISTORY_MAX_CHARS, keeps only the turns that room holds", () => {
    // The room CHAT_CALL_MAX_CHARS leaves once CHAT_TOOL_ROOM_CHARS is held for tool results (#1194).
    const callMax = CHAT_CALL_MAX_CHARS - CHAT_TOOL_ROOM_CHARS;
    const record: AgentMessage = {
      role: "user",
      content: "r".repeat(callMax - charsOf([system]) - 5_000),
    };
    const turns = [1, 2, 3].map((n) => turnOf(n, 2_000));

    const fitted = fitHistory([system, record], turns);

    expect(fitted).toHaveLength(2 + 2 * 2);
    expect(fitted.at(-1)).toEqual(record);
    expect(charsOf(fitted)).toBeLessThanOrEqual(callMax);
    expect(questionsIn(fitted).slice(0, -1)).toEqual(["q2", "q3"]);
  });

  it("sends exactly the two messages with no earlier turn", () => {
    expect(fitHistory([system, user], [])).toEqual([system, user]);
  });
});
