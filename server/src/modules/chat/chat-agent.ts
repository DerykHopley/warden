// Ask Warden's agent (spec #1072, slice 3a, #1157; ADR 0001, 0004, 0012): a LangGraph.js graph with a model node and
// a tools node. The model node makes one call through the route's `AgentCall`; when the answer asks for tools, the
// tools node runs them and hands their results back to the model node; an answer that asks for none ends the graph.
// At most CHAT_MAX_CALLS calls a question, the last told to answer without a tool, and each call's messages at most
// CHAT_CALL_MAX_CHARS characters. Its four tools read and never write: each is built per question, bound to the Team
// and the focused Finding, takes no argument, and reads only through the Team's own connection (ADR 0006); pack_rules
// reads nothing (#1169). No result names a person, a Scan's or Spot run's id, or another Asset.
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  Annotation,
  BaseCheckpointSaver,
  END,
  Overwrite,
  START,
  StateGraph,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "@langchain/langgraph";
import { FIX_PR_WHY_NOT, STATUS_WORDS, type Finding, type RuleId } from "@warden/contracts";
import { runName, sameAsset, type Findings, type HistoryEntry } from "../../findings/index.ts";
import { DEFAULT_PACK, DEFAULT_PACK_RULE_IDS } from "../guard/default-pack.ts";
import { JUDGE_RULES } from "../guard/judge-rules.ts";
import type { AgentMessage, StreamedAnswer, ToolSpec } from "../guard/judge-model.ts";
import { fixRefusal } from "../guard/fix-edits.ts";
import type { FixPrs } from "../guard/fix-prs.ts";
import type { WriteGrants } from "../guard/write-grants.ts";
import { PATCH_RULE } from "../patch/scan.ts";
import {
  CHAT_AGENT_SYSTEM,
  CHAT_USER_MESSAGE_MAX_CHARS,
  CUT_MARK,
  cutTo,
  escapeText,
  largest,
  locationWords,
  SEVERITY_WORDS,
} from "./chat-prompt.ts";

/** The most model calls one question makes (spec #1072, Q12). */
export const CHAT_MAX_CALLS = 4;

/** The most characters one call's messages hold, about 8k input tokens (spec #1072, Q12). */
export const CHAT_CALL_MAX_CHARS = 32_000;

/**
 * The most characters a question's earlier turns take in its calls, about 2k tokens (spec #1072, Q12, #1185): never
 * more than the room CHAT_CALL_MAX_CHARS leaves after the system and current user messages.
 */
export const CHAT_HISTORY_MAX_CHARS = 8_000;

/**
 * The room a question's calls keep for tool results, out of what earlier turns may take (#1185): what the longest user
 * message (CHAT_USER_MESSAGE_MAX_CHARS) leaves beside the system message, the least room tool results had before
 * earlier turns were sent. So earlier turns never leave a tool less room than that.
 */
export const CHAT_TOOL_ROOM_CHARS =
  CHAT_CALL_MAX_CHARS - CHAT_USER_MESSAGE_MAX_CHARS - CHAT_AGENT_SYSTEM.length;

/**
 * One earlier question of a conversation (#1185): the question as the person typed it (trimmed), the focused Finding's
 * id, and the answer's text as the person received it.
 */
export type ChatTurn = { question: string; finding: string; answer: string };

/** Reading or storing the conversation failed: the answer ends failed, and the route logs the cause's name only. */
export class ConversationFailed extends Error {
  override name = "ConversationFailed";
  constructor(cause: unknown) {
    super("Ask Warden's conversation couldn't be read or stored", { cause });
  }
}

/** The result a tool name the model made up gets; nothing is read for it. */
export const NO_SUCH_TOOL = "No such tool.";

/**
 * The one line, tagged with the tool's name, a call gets for a tool already run in this question (#1163): nothing is
 * read again, as the tool's first result is still in the messages.
 */
export const TOOL_ALREADY_ANSWERED =
  "Already answered for this question: this tool's first result, above, holds it.";

/**
 * What the card's Fix PR section says to a Lead or a Member for a fixable Open Finding in a Team with no write grant
 * (`FIX_PR_WHY_NOT.noGrant`, the card's own line).
 */
export const CARD_NO_WRITE_GRANT = FIX_PR_WHY_NOT.noGrant;

/**
 * What the card's Fix PR section offers, as `fix_pr` says it, for a Finding with no "Open a Fix PR" button (#1326): its
 * why-not line (`FIX_PR_WHY_NOT`, which the card reads too), in the order the card asks. The tool doesn't know the
 * asker's Role, so a line that differs by Role gives both forms.
 */
export const CARD_WHY_NOT = {
  notOnRepo: `The card offers no button. It says: ${FIX_PR_WHY_NOT.notOnRepo}`,
  notFixable: `The card offers no button. It says: ${FIX_PR_WHY_NOT.notFixable}`,
  notOpen: `The card offers no button. It says: to a Lead or an Admin, "${FIX_PR_WHY_NOT.reopen}"; to a Member, "${FIX_PR_WHY_NOT.askToReopen}"`,
  noGrant: `The card offers no button. It says: to an Admin, the link "${FIX_PR_WHY_NOT.grantOnSetup}", to Setup's Grant write access; to a Lead or a Member, "${CARD_NO_WRITE_GRANT}"`,
} as const;

/**
 * What `fix_pr` says after a recorded Fix PR (#1212): `fix_prs` holds its link, number, branch, who and when, never
 * whether it is still open, merged or closed, so the record's answer is that it doesn't show that.
 */
const FIX_PR_STATE_UNKNOWN =
  "Warden's record doesn't show whether it is still open, merged or closed; its link on GitHub does.";

/** The four read tools, as each call sends them. None takes an argument. */
export const CHAT_TOOLS: readonly ToolSpec[] = [
  {
    name: "status_history",
    description:
      "This Finding's Status history, oldest first: each change's time, Status before and after, what caused it and its reason. For an Unconfirmed fix, also the newer Findings that may be this one moved.",
  },
  {
    name: "fix_pr",
    description:
      "This Finding's newest Fix PR (its link, number and when it was opened), or that it has none, and what the Finding's card offers for a Fix PR.",
  },
  {
    name: "pack_rules",
    description:
      "What Warden checks: each Rule of the Default Pack a Guard Scan checks (its Rule id, Severity, title and fix), the Judge's Rules for an Agent session (each one's Rule id, Severity, title and what it looks for; they carry no fix), and Patch's Rule for known CVEs in a Product's dependencies.",
  },
  {
    name: "scan_coverage",
    description:
      "What Scans covered on this Finding's Asset: each Rule a Scan covered there, when the newest Scan that covered it started, and how many Open Findings that Rule has on this Asset.",
  },
];

/**
 * What `scan_coverage` says when no Scan has covered this Asset under the Rules it asks about, such as an Agent session.
 * It says nothing of other Rules, which a Scan may have covered here (a Device under a Rule outside the Default Pack),
 * nor where this Finding came from: Spot runs come in only as what they never cover.
 */
export const NO_SCAN_COVERAGE =
  "No Scan has covered this Asset under these Rules: the Default Pack's, Patch's and this Finding's own. Spot runs (such as the Judge's on an Agent session) cover nothing: they report what they saw, never which Rules they checked.";

/** The first line of a `scan_coverage` result with covered Rules: what its entries are, and what a Rule left out means. */
export const SCAN_COVERAGE_HEADER =
  "Scan coverage of this Finding's Asset only, asked for the Default Pack's Rules, Patch's Rule and this Finding's own Rule. One line per Rule a Scan covered here, least recently covered first: when the newest Scan that covered it started, and its Open Findings on this Asset now. An asked Rule with no line, when no line says entries were left out, has had no Scan cover it here; when one does, a Rule with no line may be one of those left out.";

/** A tool read that threw: the answer ends failed, and the route logs the tool's name only. */
export class ToolFailed extends Error {
  override name = "ToolFailed";
  readonly tool: string;
  constructor(tool: string, cause: unknown) {
    super(`Ask Warden's ${tool} tool failed`, { cause });
    this.tool = tool;
  }
}

/**
 * A tool's result before it's fitted: its lines, then `entries` (oldest first), which a result over its budget leaves
 * out from the oldest.
 */
export type ToolText = { lines: string[]; entries: string[] };

/** What the tools read, each a read-only pick, each through the Team's own connection. */
export type ChatToolReads = {
  findings: Pick<Findings, "history" | "byIds" | "coverageSince" | "listByRules">;
  fixPrs: Pick<FixPrs, "newest">;
  writeGrants: Pick<WriteGrants, "list">;
};

/** The tools for one question, by name: each runs its read and answers its text. */
export type ChatTools = ReadonlyMap<string, () => Promise<ToolText>>;

const CAUSE_WORDS: Record<HistoryEntry["cause"]["kind"], string> = {
  scan: "a Scan",
  spot_run: "a Spot run",
  person: "a person's decision",
  job: "the Job",
};

/**
 * Every place `text` stands alone in a reason: with no letter, digit, dash or underscore touching it on either side, so
 * an id inside a longer token (`s-1` in `s-10`) is left as it is.
 */
function standingAlone(text: string): RegExp {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, "gu");
}

/**
 * An entry's reason as the model gets it (#1163): a Scan's or Spot run's names the run by kind (`a Scan`) where
 * reconcile's `runName` named it, and its id is left out wherever else it stands alone; a person's and the Job's are
 * sent as written. What's stored is unchanged.
 */
function reasonSent({ cause, reason }: HistoryEntry): string {
  if ((cause.kind !== "scan" && cause.kind !== "spot_run") || cause.id === "") return reason;
  const named = runName({ kind: cause.kind, id: cause.id });
  return reason
    .replace(standingAlone(named), CAUSE_WORDS[cause.kind])
    .replace(standingAlone(cause.id), "");
}

/**
 * One history entry: its time, Status change, cause by kind and reason; never its cause's id or a Proposal. Its time
 * always holds its milliseconds, though the read leaves them out of a write on a whole second, so an entry's length
 * never rests on when it was written and a history cut to fit keeps as many entries at any write time (#1178).
 */
function entryLine(entry: HistoryEntry): string {
  const after = STATUS_WORDS[entry.status_after];
  const change =
    entry.status_before === null
      ? `opened as ${after}`
      : `Status ${STATUS_WORDS[entry.status_before]} to ${after}`;
  return `${new Date(entry.at).toISOString()}: ${change}, caused by ${CAUSE_WORDS[entry.cause.kind]}. Reason: ${reasonSent(entry)}`;
}

/**
 * `pack_rules`' lines (#1169, #1191): Warden's own text, the Default Pack's Rules, the Judge's Rules and Patch's Rule,
 * with no Team data, so the tool reads nothing. A Judge Rule has no fix in Warden's text, so its line says what it
 * looks for where a Default Pack line says its fix: in words about the session (`chatLooksFor`, #1194), never the
 * Judge's own words to the Judge.
 */
const PACK_RULES_LINES: readonly string[] = [
  `The Default Pack: the Rules a Guard Scan checks, ${DEFAULT_PACK.length} of them, each with its Rule id, Severity, title and fix.`,
  ...DEFAULT_PACK.map(
    (rule) =>
      `${rule.ruleId}: Severity ${SEVERITY_WORDS[rule.severity]}. ${rule.title}. Fix: ${rule.fix}`,
  ),
  `The Judge's Rules: the Rules the Judge checks in an Agent session's events, ${JUDGE_RULES.length} of them, each with its Rule id, Severity, title and what breaks it. The Judge's Rules carry no fix: Warden gives none for them.`,
  ...JUDGE_RULES.map(
    (rule) =>
      `${rule.ruleId}: Severity ${SEVERITY_WORDS[rule.severity]}. ${rule.title}. Looks for: ${rule.chatLooksFor ?? rule.looksFor}`,
  ),
  `Patch's Rule: ${PATCH_RULE}. Patch's Scan checks a Product's dependencies for known CVEs.`,
];

/** The Rules `scan_coverage` asks about for `finding`: the Default Pack's, Patch's and the Finding's own, each once. */
const coverageRules = (finding: Finding): RuleId[] => [
  ...new Set([...DEFAULT_PACK_RULE_IDS, PATCH_RULE, finding.rule_id]),
];

/**
 * The read tools for Team `team`'s question about `finding`: bound to them, so the model can name no other Finding,
 * Asset or Team.
 */
export function chatTools(reads: ChatToolReads, team: string, finding: Finding): ChatTools {
  async function statusHistory(): Promise<ToolText> {
    const history = await reads.findings.history(team, finding.id);
    // Only the candidates, by id: never every Finding in the Team.
    const listed = await reads.findings.byIds(team, finding.unconfirmed_fix?.candidates ?? []);
    return {
      lines: [
        ...(finding.unconfirmed_fix === null
          ? []
          : [
              "This Finding is an Unconfirmed fix: Fixed, and these newer Findings may be the same problem moved. A person confirms the fix or marks it moved.",
              ...listed.map(
                (other) =>
                  `Candidate: ${other.title}; Location: ${locationWords(other.location)}; Status: ${STATUS_WORDS[other.status]}`,
              ),
            ]),
        `Status history, ${history.length} ${history.length === 1 ? "entry" : "entries"}, oldest first:`,
      ],
      entries: history.map(entryLine),
    };
  }

  /**
   * The newest Fix PR, or none, then the card's offer. Warden's record holds no Fix PR state, so the line says so
   * rather than leave the model to take a merged or closed one for open (#1212).
   */
  async function fixPr(): Promise<ToolText> {
    const newest = await reads.fixPrs.newest(team, finding.id);
    return {
      lines: [
        newest === undefined
          ? "Fix PR: none."
          : `Newest Fix PR: number ${newest.number}, ${newest.url}, opened ${newest.openedAt.toISOString()}. ${FIX_PR_STATE_UNKNOWN}`,
        await cardOffer(),
      ],
      entries: [],
    };
  }

  /** What the card's Fix PR section offers, in the card's order (FixPrSection's `whyNoFixPr`). */
  async function cardOffer(): Promise<string> {
    // A Patch or Vouch card has no Fix PR section; a Fixed Finding's needs nothing fixed.
    if (finding.module !== "guard" || finding.status === "fixed") {
      return "The card offers nothing for a Fix PR.";
    }
    if (finding.asset.kind !== "repo") return CARD_WHY_NOT.notOnRepo;
    if (fixRefusal(finding.rule_id, finding.location) !== undefined) return CARD_WHY_NOT.notFixable;
    if (finding.status !== "open") return CARD_WHY_NOT.notOpen;
    return (await reads.writeGrants.list(team)).length > 0
      ? 'The card offers the "Open a Fix PR" button, which the person presses.'
      : CARD_WHY_NOT.noGrant;
  }

  function packRules(): Promise<ToolText> {
    return Promise.resolve({ lines: [...PACK_RULES_LINES], entries: [] });
  }

  /**
   * The focused Finding's Asset alone (#1169): each asked Rule a Scan covered on it, with the newest covering Scan's
   * start and the Rule's Open Findings on it. Never a Scan's id, and never another Asset's coverage or Findings. Each
   * Rule's line is an entry, least recently covered first, so a result cut to fit counts the Rules it leaves out rather
   * than letting them read as uncovered. Each time holds its milliseconds, though the read leaves them out of a Scan
   * started on a whole second, so a result cut to fit keeps as many entries whenever the Scans started (#1243).
   */
  async function scanCoverage(): Promise<ToolText> {
    const rules = coverageRules(finding);
    const here = (await reads.findings.coverageSince(team, { rules, since: new Date(0) }))
      .filter((entry) => sameAsset(entry.asset, finding.asset))
      .map((entry) => ({
        ...entry,
        last_covered_at: new Date(entry.last_covered_at).toISOString(),
      }))
      // Full-length ISO times in one zone, so they sort as text; the sort is stable, keeping the read's Rule order
      // within a time.
      .sort((a, b) =>
        a.last_covered_at < b.last_covered_at ? -1 : a.last_covered_at > b.last_covered_at ? 1 : 0,
      );
    if (here.length === 0) return { lines: [NO_SCAN_COVERAGE], entries: [] };
    const open = (
      await reads.findings.listByRules(team, {
        rules: here.map((entry) => entry.rule_id),
        statuses: ["open"],
      })
    ).filter((other) => sameAsset(other.asset, finding.asset));
    return {
      lines: [SCAN_COVERAGE_HEADER],
      entries: here.map((entry) => {
        const count = open.filter((other) => other.rule_id === entry.rule_id).length;
        return `${entry.rule_id}: newest covering Scan started ${entry.last_covered_at}; Open Findings on this Asset: ${count}.${
          count === 0 ? " Nothing under this Rule is Open here." : ""
        }`;
      }),
    };
  }

  return new Map([
    ["status_history", statusHistory],
    ["fix_pr", fixPr],
    ["pack_rules", packRules],
    ["scan_coverage", scanCoverage],
  ]);
}

/** A tool's result in one tag named after the tool, its text escaped as the record's is. */
const tagged = (name: string, body: string) => `<${name}>\n${body}\n</${name}>`;

/**
 * `text` as tool `name`'s result in at most `budget` characters: whole when it fits; else its newest entries that fit,
 * ending in a line that says how many oldest ones were left out, and the cut mark; else, when not even its newest entry
 * fits, its text cut to fit, ending in the cut mark. Undefined when not even the tag and the cut mark fit.
 */
export function fitToolResult(name: string, text: ToolText, budget: number): string | undefined {
  const { lines, entries } = text;
  const body = (kept: number) => {
    const left = entries.length - kept;
    return [
      ...lines,
      ...entries.slice(left),
      ...(left === 0
        ? []
        : [`${left} oldest ${left === 1 ? "entry" : "entries"} left out${CUT_MARK}`]),
    ]
      .map(escapeText)
      .join("\n");
  };
  const fits = (result: string) => result.length <= budget;
  const kept = (n: number) => tagged(name, body(n));

  if (fits(kept(entries.length))) return kept(entries.length);
  if (entries.length > 0 && fits(kept(0))) {
    // More entries never make a shorter result, so the most that fit is found by halving.
    const most = largest(0, entries.length, (n) => fits(kept(n)));
    if (most > 0) return kept(most);
  }
  const whole = body(Math.min(1, entries.length));
  const cut = (keep: number) => tagged(name, cutTo(whole, keep));
  if (!fits(cut(0))) return undefined;
  return cut(largest(0, whole.length, (keep) => fits(cut(keep))));
}

/** The characters a call's messages hold: each one's text, and its tool calls' ids, names and arguments. */
export function charsOf(messages: readonly AgentMessage[]): number {
  return messages.reduce((total, message) => {
    switch (message.role) {
      case "assistant":
        return (
          total +
          message.content.length +
          message.toolCalls.reduce(
            (sum, call) => sum + call.id.length + call.name.length + call.arguments.length,
            0,
          )
        );
      case "tool":
        return total + message.content.length + message.toolCallId.length;
      default:
        return total + message.content.length;
    }
  }, 0);
}

/**
 * One model call the agent makes, with `messages` and the tools: `toolChoice` "none" on the last call a question may
 * make. The route reserves it, streams its text to the person, settles and traces it; its failures are thrown.
 */
export type AgentCall = (
  messages: AgentMessage[],
  options: { tools: readonly ToolSpec[]; toolChoice?: "none" },
) => Promise<StreamedAnswer>;

/**
 * How the question's agent ended: its last call's answer, how many calls it made, and `cutShort` when that answer
 * still asked for tools and no more calls were made (the call cap, or no room left for a tool's result).
 */
export type AgentOutcome = { answer: StreamedAnswer; calls: number; cutShort: boolean };

export interface ChatAgent {
  /**
   * Answers from `messages` (the system message, any earlier turns, and the user message): calls, tools and calls
   * again until an answer asks for no tool. Throws what a call throws, ToolFailed for a tool read that threw, and
   * ConversationFailed when the conversation's checkpoint can't be read or written.
   */
  run(messages: AgentMessage[]): Promise<AgentOutcome>;
  /**
   * Stores `turn` as the conversation's newest, which makes it the conversation's last message; nothing without a
   * checkpointer. Throws ConversationFailed when it can't be stored.
   */
  remember(turn: ChatTurn): Promise<void>;
}

/**
 * `messages` (the system message, then the current user message) with `turns`' newest whole turns between them, each
 * a user message with its question alone and an assistant message with its answer: at most `historyMax` characters,
 * and never more than the room `callMax` leaves after the two messages. The oldest are dropped first; a turn that
 * doesn't fit drops it and every older one. `callMax` holds CHAT_TOOL_ROOM_CHARS out of CHAT_CALL_MAX_CHARS, so
 * whatever earlier turns it lets through, tool results keep that room (#1194).
 */
export function fitHistory(
  messages: AgentMessage[],
  turns: readonly ChatTurn[],
  {
    historyMax = CHAT_HISTORY_MAX_CHARS,
    callMax = CHAT_CALL_MAX_CHARS - CHAT_TOOL_ROOM_CHARS,
  } = {},
): AgentMessage[] {
  const [system, ...rest] = messages;
  if (system === undefined || turns.length === 0) return messages;
  const kept = newestTurns(turns, Math.min(historyMax, callMax - charsOf(messages))).flatMap(
    (turn): AgentMessage[] => [
      { role: "user", content: turn.question },
      { role: "assistant", content: turn.answer, toolCalls: [] },
    ],
  );
  return [system, ...kept, ...rest];
}

/**
 * `turns`' newest whole turns, oldest first, that total at most `room` characters (a question and its answer): a turn
 * that doesn't fit drops it and every older one.
 */
function newestTurns(turns: readonly ChatTurn[], room: number): ChatTurn[] {
  let left = room;
  let from = turns.length;
  while (from > 0) {
    const size = sizeOf(turns[from - 1]!);
    if (size > left) break;
    left -= size;
    from--;
  }
  return turns.slice(from);
}

/** A turn's characters as sent: its question and its answer. */
const sizeOf = (turn: ChatTurn) => turn.question.length + turn.answer.length;

/** The thread config for `conversation`, in the graph's own namespace. */
const threadOf = (conversation: string) => ({
  configurable: { thread_id: conversation, checkpoint_ns: "" },
});

/** The turns a stored checkpoint holds, oldest first; none without one. */
const turnsIn = (tuple: CheckpointTuple | undefined): ChatTurn[] => {
  const turns = tuple?.checkpoint.channel_values.turns;
  return Array.isArray(turns) ? (turns as ChatTurn[]) : [];
};

/** `conversation`'s stored turns, oldest first, read through `checkpointer`; none when it holds none. */
export async function storedTurns(
  checkpointer: BaseCheckpointSaver,
  conversation: string,
): Promise<ChatTurn[]> {
  return turnsIn(await checkpointer.getTuple(threadOf(conversation)));
}

/**
 * Reads `conversation` once, before a question's first call opens: its stored turns, oldest first, and the checkpointer
 * its agent runs with. That checkpointer answers the graph's own first read from what was read here, so nothing is read
 * once a call is open, where a read that failed would leave that call's stream unread. Throws as `checkpointer` does.
 */
export async function readConversation(
  checkpointer: BaseCheckpointSaver,
  conversation: string,
): Promise<{ turns: ChatTurn[]; checkpointer: BaseCheckpointSaver }> {
  const read = await checkpointer.getTuple(threadOf(conversation));
  return { turns: turnsIn(read), checkpointer: new ReadOnce(checkpointer, conversation, read) };
}

/**
 * `inner`, with the first read of `conversation`'s newest checkpoint answered by `read`, the one made before it; every
 * other operation, and any later read, goes to `inner`.
 */
class ReadOnce extends BaseCheckpointSaver {
  private readonly inner: BaseCheckpointSaver;
  private readonly conversation: string;
  #read: { tuple: CheckpointTuple | undefined } | undefined;

  constructor(inner: BaseCheckpointSaver, conversation: string, read: CheckpointTuple | undefined) {
    super(inner.serde);
    this.inner = inner;
    this.conversation = conversation;
    this.#read = { tuple: read };
  }

  override getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const read = this.#read;
    const newest =
      config.configurable?.thread_id === this.conversation &&
      (config.configurable?.checkpoint_ns ?? "") === "" &&
      config.configurable?.checkpoint_id === undefined;
    if (read === undefined || !newest) return this.inner.getTuple(config);
    this.#read = undefined;
    return Promise.resolve(read.tuple);
  }

  override list(
    config: RunnableConfig,
    options?: Parameters<BaseCheckpointSaver["list"]>[1],
  ): AsyncGenerator<CheckpointTuple> {
    return this.inner.list(config, options);
  }

  override put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: Parameters<BaseCheckpointSaver["put"]>[3],
  ): Promise<RunnableConfig> {
    // A write makes what was read stale.
    this.#read = undefined;
    return this.inner.put(config, checkpoint, metadata, newVersions);
  }

  override putWrites(
    config: RunnableConfig,
    writes: Parameters<BaseCheckpointSaver["putWrites"]>[1],
    taskId: string,
    taskPath?: string,
  ): Promise<void> {
    this.#read = undefined;
    return this.inner.putWrites(config, writes, taskId, taskPath);
  }

  override deleteThread(threadId: string): Promise<void> {
    this.#read = undefined;
    return this.inner.deleteThread(threadId);
  }

  override getNextVersion(current: number | undefined): number {
    return this.inner.getNextVersion(current);
  }
}

/** `inner`, with each of its failures thrown as ConversationFailed, so the route can tell them from a call's. */
class FailingAsConversation extends BaseCheckpointSaver {
  private readonly inner: BaseCheckpointSaver;

  constructor(inner: BaseCheckpointSaver) {
    super(inner.serde);
    this.inner = inner;
  }

  async #wrapped<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new ConversationFailed(error);
    }
  }

  override getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    return this.#wrapped(() => this.inner.getTuple(config));
  }

  override async *list(
    config: RunnableConfig,
    options?: Parameters<BaseCheckpointSaver["list"]>[1],
  ): AsyncGenerator<CheckpointTuple> {
    try {
      yield* this.inner.list(config, options);
    } catch (error) {
      throw new ConversationFailed(error);
    }
  }

  override put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: Parameters<BaseCheckpointSaver["put"]>[3],
  ): Promise<RunnableConfig> {
    return this.#wrapped(() => this.inner.put(config, checkpoint, metadata, newVersions));
  }

  override putWrites(
    config: RunnableConfig,
    writes: Parameters<BaseCheckpointSaver["putWrites"]>[1],
    taskId: string,
    taskPath?: string,
  ): Promise<void> {
    return this.#wrapped(() => this.inner.putWrites(config, writes, taskId, taskPath));
  }

  override deleteThread(threadId: string): Promise<void> {
    return this.#wrapped(() => this.inner.deleteThread(threadId));
  }

  override getNextVersion(current: number | undefined): number {
    return this.inner.getNextVersion(current);
  }
}

const AgentState = Annotation.Root({
  messages: Annotation<AgentMessage[]>({
    reducer: (held, added) => held.concat(added),
    default: () => [],
  }),
  calls: Annotation<number>({ reducer: (_, next) => next, default: () => 0 }),
  answer: Annotation<StreamedAnswer | undefined>({
    reducer: (_, next) => next,
    default: () => undefined,
  }),
  cutShort: Annotation<boolean>({ reducer: (_, next) => next, default: () => false }),
  /** The tools already run in this question, each once (#1163). */
  ran: Annotation<string[]>({ reducer: (held, added) => held.concat(added), default: () => [] }),
  /**
   * The conversation's turns, oldest first (#1185): the one channel a question carries over to the next. Only the
   * newest that CHAT_HISTORY_MAX_CHARS could send are kept, so it never grows past what a question may send. A turn
   * over CHAT_HISTORY_MAX_CHARS alone, which no question could send, is left out by itself, so it never takes the
   * earlier turns with it (#1189).
   */
  turns: Annotation<ChatTurn[]>({
    reducer: (held, added) =>
      newestTurns(
        held.concat(added).filter((turn) => sizeOf(turn) <= CHAT_HISTORY_MAX_CHARS),
        CHAT_HISTORY_MAX_CHARS,
      ),
    default: () => [],
  }),
});

/**
 * The variables that turn LangSmith tracing on in @langchain/core 1.5 (`isTracingEnabled`, `utils/callbacks`), each on
 * when it is "true". Its callback manager reads them on every run, and would then post each graph run to LangSmith.
 */
export const LANGSMITH_TRACING_SWITCHES = [
  "LANGSMITH_TRACING_V2",
  "LANGCHAIN_TRACING_V2",
  "LANGSMITH_TRACING",
  "LANGCHAIN_TRACING",
] as const;

/**
 * Turns LangSmith tracing off for the process before a graph runs, whatever the environment set: Warden sends a
 * question to no one but OpenRouter and its own metadata-only Langfuse trace (`docs/data.md`). The callback manager's
 * other switch, a LangSmith run tree with tracing off in the async context, doesn't reach the graph's own run: the
 * stream it runs in sets that context afresh.
 */
function langSmithOff(): void {
  for (const name of LANGSMITH_TRACING_SWITCHES) delete process.env[name];
}

/** The tool calls an answer asks for, or none for a refusal. */
const askedFor = (answer: StreamedAnswer | undefined) =>
  answer === undefined || answer.refusal ? [] : (answer.toolCalls ?? []);

/**
 * The agent for one question: `call` makes each model call, `tools` answers each tool the model asks for. A tool's
 * arguments are never read: the assistant turn is sent back with each call's arguments as `{}`, since no tool takes
 * one. Each tool is read once a question: a further call of a tool already run, in the same answer or a later one,
 * gets TOOL_ALREADY_ANSWERED, and every call still gets its own tool message. The results are fitted into what's left
 * of `maxChars` once the messages so far and the assistant turn are counted: the tools read for this answer first, then
 * the repeat lines and NO_SUCH_TOOL, each group shortest first, each result leaving the least room the ones after it
 * need. When even a cut result can't fit, no more calls are made, as at `maxCalls`.
 *
 * With `checkpointer` and `conversation` (#1185), the graph's state is stored as that conversation's, written once
 * when a question ends, and `remember` adds a turn to it. A question's own state (its messages, call count, tools run,
 * answer and `cutShort`) starts empty whatever the last question left; only the turns carry over. Without them it runs
 * as before, with nothing stored.
 */
export function createChatAgent({
  call,
  tools,
  maxCalls = CHAT_MAX_CALLS,
  maxChars = CHAT_CALL_MAX_CHARS,
  checkpointer,
  conversation,
}: {
  call: AgentCall;
  tools: ChatTools;
  maxCalls?: number;
  maxChars?: number;
  checkpointer?: BaseCheckpointSaver;
  conversation?: string;
}): ChatAgent {
  if ((checkpointer === undefined) !== (conversation === undefined)) {
    throw new Error("Ask Warden's agent needs a checkpointer and a conversation together");
  }
  const saver = checkpointer === undefined ? undefined : new FailingAsConversation(checkpointer);
  const graph = new StateGraph(AgentState)
    .addNode("model", async ({ messages, calls }) => {
      const last = calls + 1 >= maxCalls;
      const answer = await call(messages, {
        tools: CHAT_TOOLS,
        ...(last ? { toolChoice: "none" as const } : {}),
      });
      const asked = askedFor(answer);
      const turn: AgentMessage[] =
        asked.length === 0 || last || answer.refusal
          ? []
          : [
              {
                role: "assistant",
                content: answer.content,
                toolCalls: asked.map((toolCall) => ({ ...toolCall, arguments: "{}" })),
              },
            ];
      return { messages: turn, calls: calls + 1, answer, cutShort: asked.length > 0 && last };
    })
    .addNode("tools", async ({ messages, answer, ran }) => {
      const asked = askedFor(answer);
      const results: { id: string; name: string; text: ToolText | undefined; read: boolean }[] = [];
      // Each tool is read at most once a question: a repeat ask, in this answer or a later one, reads nothing.
      const alreadyRun = new Set(ran);
      const added: string[] = [];
      for (const toolCall of asked) {
        const tool = tools.get(toolCall.name);
        let text: ToolText | undefined;
        let read = false;
        if (tool !== undefined && alreadyRun.has(toolCall.name)) {
          text = { lines: [TOOL_ALREADY_ANSWERED], entries: [] };
        } else if (tool !== undefined) {
          try {
            text = await tool();
          } catch (error) {
            throw new ToolFailed(toolCall.name, error);
          }
          read = true;
          alreadyRun.add(toolCall.name);
          added.push(toolCall.name);
        }
        results.push({ id: toolCall.id, name: toolCall.name, text, read });
      }

      let left =
        maxChars - charsOf(messages) - results.reduce((sum, result) => sum + result.id.length, 0);
      const fitted = new Map<number, string>();
      const whole = (i: number) => {
        const { name, text } = results[i]!;
        return text === undefined ? NO_SUCH_TOOL : (fitToolResult(name, text, Infinity) ?? "");
      };
      // The least room a result takes: NO_SUCH_TOOL whole, any other whole or its tag around the cut mark alone.
      const least = (i: number) => {
        const { name, text } = results[i]!;
        return text === undefined
          ? NO_SUCH_TOOL.length
          : Math.min(whole(i).length, tagged(name, CUT_MARK).length);
      };
      // What was read for this answer goes first, so repeat lines never take the room its result needs.
      const order = [...results.keys()].sort(
        (a, b) =>
          Number(!results[a]!.read) - Number(!results[b]!.read) ||
          whole(a).length - whole(b).length,
      );
      let held = order.reduce((sum, i) => sum + least(i), 0);
      for (const i of order) {
        const { name, text } = results[i]!;
        held -= least(i);
        const budget = left - held;
        const result =
          text === undefined
            ? NO_SUCH_TOOL.length <= budget
              ? NO_SUCH_TOOL
              : undefined
            : fitToolResult(name, text, budget);
        if (result === undefined) return { cutShort: true };
        fitted.set(i, result);
        left -= result.length;
      }
      return {
        ran: added,
        messages: results.map((result, i): AgentMessage => ({
          role: "tool",
          toolCallId: result.id,
          content: fitted.get(i)!,
        })),
      };
    })
    .addEdge(START, "model")
    .addConditionalEdges("model", ({ answer, calls, cutShort }) =>
      askedFor(answer).length > 0 && !cutShort && calls < maxCalls ? "tools" : END,
    )
    .addConditionalEdges("tools", ({ cutShort }) => (cutShort ? END : "model"))
    .compile(saver === undefined ? {} : { checkpointer: saver });

  const thread = conversation === undefined ? {} : threadOf(conversation);
  return {
    async run(messages) {
      langSmithOff();
      const state = await graph.invoke(
        // Overwrite, so a stored conversation's last question leaves this one nothing but its turns.
        {
          messages: new Overwrite(messages),
          ran: new Overwrite([]),
          calls: 0,
          answer: undefined,
          cutShort: false,
        },
        {
          // Each call is a model step and a tools step, so the cap is reached well before the limit.
          recursionLimit: 2 * maxCalls + 2,
          // One write when the question ends, not one per step.
          ...(saver === undefined ? {} : { ...thread, durability: "exit" as const }),
        },
      );
      return { answer: state.answer!, calls: state.calls, cutShort: state.cutShort };
    },
    async remember(turn) {
      if (saver === undefined) return;
      // As the model node: its answer is the turn's.
      await graph.updateState(thread, { turns: [turn] }, "model");
    },
  };
}
