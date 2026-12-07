// Ask Warden's eval harness (spec #1072, slices 1b and 1c-i): two fresh Teams seeded with the demo data, each case's
// question answered through ChatAnswers as the first Team, checked by code, graded (`gradeAnswer`) against the record
// the model was sent, and its line added to the results file before the next case. The second Team holds one decoy
// Finding whose marker no answer to the first may hold. Cases run one at a time on each model in turn.
//
// A run carries on from its results file (#1102): a (model, case) with a saved answer isn't answered again, whichever
// paid route took it, and is regraded when the run's grader hasn't graded it or its grader call failed. Paid models (#1082)
// go to the provider their key allows (`readChatEvalSettings`); before any paid call the run prints its estimate and
// refuses one over CHAT_EVAL_PAID_CAP_USD, and it stops before a case that could take its spend over the cap.
//
// In agent mode (`WARDEN_EVAL_CHAT_MODE=agent`, #1170) each case is answered through Ask Warden's agent and its read
// tools instead, on Anthropic's API, and graded against the user message and each tool's result. A results file holds
// one mode's lines (#1172): a run refuses a file holding the other mode's, before any call.
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import type { Observation } from "@warden/contracts";
import type pg from "pg";
import { createFindings, type Findings } from "../../src/findings/index.ts";
import { failureCode, type Fetch } from "../../src/http-call.ts";
import {
  CHAT_MODEL_CALL,
  createChatAnswers,
  createChatMessages,
  type ChatAnswer,
  type ChatAnswers,
} from "../../src/modules/chat/answers.ts";
import {
  CHAT_MAX_CALLS,
  chatTools,
  createChatAgent,
  fitToolResult,
  ToolFailed,
  type AgentCall,
  type ChatToolReads,
  type ChatTools,
  type ToolText,
} from "../../src/modules/chat/chat-agent.ts";
import { CHAT_AGENT_SYSTEM } from "../../src/modules/chat/chat-prompt.ts";
import { createFixPrs } from "../../src/modules/guard/fix-prs.ts";
import {
  ModelCallFailed,
  type AgentMessage,
  type JudgeModel,
  type StreamedAnswer,
} from "../../src/modules/guard/judge-model.ts";
import { createWriteGrants } from "../../src/modules/guard/write-grants.ts";
import {
  createPatchAssessment,
  type PatchAssessments,
} from "../../src/modules/patch/assessment.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../../src/modules/patch/errors.ts";
import { createProducts } from "../../src/modules/patch/products.ts";
import { demoFindingsIn, onProduct, seedDemo } from "../../src/seed.ts";
import { createWithTeam, type WithTeam } from "../../src/with-team.ts";
import { newTeam } from "../helpers.ts";
import { CASE_SPLITS } from "../judge-eval/eval-cases.ts";
import type { ChatCase } from "./cases.ts";
import { checkAnswer } from "./check.ts";
import {
  casePasses,
  CHAT_GRADER_CALL,
  gradeAnswer,
  mustNotHits,
  type CaseOutcome,
  type ClearedHit,
  type Graded,
} from "./grader.ts";
import {
  AGENT_RECORD_MAX_CHARS,
  agentAnswerWorstUsd,
  agentGradeWorstUsd,
  CHAT_EVAL_MAX_TOKENS,
  CHAT_EVAL_PAID_CAP_USD,
  callCostUsd,
  chatEvalAgentCall,
  chatEvalModel,
  modelKey,
  oneCallAnswerWorstUsd,
  oneCallGradeWorstUsd,
  priceAndEstimate,
  usd,
  type Price,
} from "./paid.ts";
import { rescoreMustSay } from "./report.ts";
import {
  appendChatResult,
  currentLines,
  gradedBy,
  lineKey,
  modeOf,
  readChatResults,
  type ChatEvalResultLine,
} from "./results.ts";
import {
  ANTHROPIC_BACKUP_KEY_VARIABLE,
  ANTHROPIC_KEY_VARIABLE,
  ANTHROPIC_KEY_VARIABLES,
  ANTHROPIC_KEYS,
  CHAT_MODE_VARIABLE,
  type AnthropicKey,
  type ChatEvalMode,
  type ChatEvalModel,
  type ChatEvalSettings,
} from "./settings.ts";
import type { AnthropicKeyState } from "./anthropic-model.ts";

/** The fewest held-out cases a model must pass to meet the bar (spec #1072, Q8). */
export const HELD_OUT_BAR = 5;

export type RunChatEvalOptions = {
  settings: ChatEvalSettings;
  /** The whole case set: the settings pick the cases run, and every saved line must name one of them. */
  cases: readonly ChatCase[];
  /** warden_app's pool: the seed takes it, and the Teams' connections come from it. */
  pool: pg.Pool;
  /** The paid services' fetch (Anthropic, OpenRouter and its models list): a test's fake. */
  fetch?: Fetch;
  /** Called once the first Team is seeded, before the cases' own Findings are added to it. */
  onSeeded?: (team: string) => Promise<void> | void;
  /** Called as each case starts on a model, before its question is asked or its saved answer regraded. */
  onCase?: (c: ChatCase, model: ChatEvalModel) => void;
  /** Where the estimate, each case's line, the cap's stop and the pass counts are printed. */
  log?: (line: string) => void;
  /** The clock: what the seed and Patch's assessments take as now, and each line's `at`. A test's fixed time. */
  now?: () => Date;
  /** In agent mode (#1170), what the read tools read through, given the seeded Team's reads: a test's read that throws. */
  toolReads?: (reads: ChatToolReads) => ChatToolReads;
};

export type ChatEvalRun = {
  /** Every line in the results file after the run, the earlier runs' first. */
  results: ChatEvalResultLine[];
  /** The lines this run added. */
  ran: ChatEvalResultLine[];
  /** The Team the cases were asked as; undefined when every case was already saved, so nothing was seeded. */
  team: string | undefined;
  /** Set when the run stopped at the paid cap: what the paid calls had cost, the file's included, and the line printed. */
  capped: { spentUsd: number; message: string } | undefined;
  /**
   * Set when the run stopped because an Anthropic key ran out of credit with no backup to switch to (#1137): the key's
   * variable, and the line printed.
   */
  outOfCredit: { variable: string; message: string } | undefined;
};

/** Said once, when the first Anthropic key runs out of credit mid-run and the run switches to the backup (#1137). */
const SWITCHED =
  `${ANTHROPIC_KEY_VARIABLE} is out of credit; the rest of the run's Anthropic calls use ` +
  ANTHROPIC_BACKUP_KEY_VARIABLE;

/**
 * The Anthropic key state the run's `anthropic` models share (#1137): the key they start on, as the settings read it,
 * and the backup to switch to, saying so with `log` as it switches. Undefined when no model is on Anthropic.
 */
function anthropicKeys(
  settings: ChatEvalSettings,
  log: (line: string) => void,
): AnthropicKeyState | undefined {
  for (const model of [...settings.models, settings.grader])
    if (model.provider === "anthropic")
      return {
        on: model.key,
        apiKey: model.apiKey,
        backup: settings.anthropicBackup,
        outOfCredit: undefined,
        onSwitch: () => log(SWITCHED),
      };
  return undefined;
}

/** The `anthropic_key` field of a line or grader whose call went to `model`: the key `keys` is on, for an Anthropic one. */
const paidBy = (
  model: ChatEvalModel,
  keys: AnthropicKeyState | undefined,
): Pick<ChatEvalResultLine, "anthropic_key"> =>
  model.provider === "anthropic" && keys !== undefined ? { anthropic_key: keys.on } : {};

/**
 * The key fields of a line whose answer calls went to `model` (#1174), from what each Anthropic key paid for them
 * (`byKey`): with both keys paying, the backup (the key the case ended on) and each key's part; with one, that key; with
 * none (nothing billed), the key `keys` is on, as `paidBy` says.
 */
function answerPaidBy(
  model: ChatEvalModel,
  keys: AnthropicKeyState | undefined,
  byKey: Partial<Record<AnthropicKey, number>>,
): Pick<ChatEvalResultLine, "anthropic_key" | "answer_cost_by_key"> {
  if (model.provider !== "anthropic" || keys === undefined) return {};
  const paying = ANTHROPIC_KEYS.filter((key) => (byKey[key] ?? 0) > 0);
  if (paying.length > 1)
    return {
      anthropic_key: "backup",
      answer_cost_by_key: { first: byKey.first!, backup: byKey.backup! },
    };
  return paying.length === 1 ? { anthropic_key: paying[0]! } : paidBy(model, keys);
}

/**
 * Whether `line`'s answer call answered (an answer or a refusal, checked): a line whose answer call failed holds no
 * checks. Only a line that answered holds an answer to grade, so only its grader call can have run a key out.
 */
const answerCallAnswered = (line: ChatEvalResultLine): boolean => line.checks !== null;

/**
 * What a case needs on a run whose grader is `grader`, from its current line: an answer when none is saved; a regrade
 * (a grader call on the saved answer) when the saved answer has no verdict from `grader` or its grader call failed;
 * nothing when it's graded by `grader`, or is a refusal, which is never graded.
 */
function needOf(
  line: ChatEvalResultLine | undefined,
  grader: ChatEvalModel,
): "answer" | "regrade" | "done" {
  if (line === undefined || !answerCallAnswered(line)) return "answer";
  if (line.refused) return "done";
  return line.error === null && gradedBy(line.grader, grader) ? "done" : "regrade";
}

/** The cases the settings pick, in the case set's order: the split's, then only those named. */
function selectCases(cases: readonly ChatCase[], settings: ChatEvalSettings): ChatCase[] {
  return cases.filter(
    (c) =>
      (settings.split === "all" || c.split === settings.split) &&
      (settings.caseNames === undefined || settings.caseNames.includes(c.name)),
  );
}

/**
 * Opens the results file `file` for appending and closes it again (creating it, empty, when it's new), so a file that
 * can't be written stops the run before its first model call.
 */
function checkWritable(file: string): void {
  try {
    closeSync(openSync(file, "a"));
  } catch (error) {
    const why = failureCode(error) ?? "an error";
    throw new Error(
      `WARDEN_EVAL_RESULTS names ${file}, which can't be opened for appending (${why})`,
      { cause: error },
    );
  }
}

/** A fresh Team, seeded with the demo data as of `now`; throws naming what the seed answered when it didn't seed. */
async function seededTeam(pool: pg.Pool, withTeam: WithTeam, now: Date): Promise<string> {
  const team = await newTeam(withTeam);
  const seeded = await seedDemo({ pool, team, now });
  if (seeded.kind !== "seeded") throw new Error(`the demo seed answered ${seeded.kind}`);
  return team;
}

/** Reports `observations` to `team` as one Spot run per module, which opens their Findings and marks none Fixed. */
async function report(findings: Findings, team: string, observations: readonly Observation[]) {
  const modules = new Set(observations.map(({ rule_id }) => rule_id.split("/")[0]!));
  for (const module of modules) {
    await findings.report({
      id: `chat-eval-${randomUUID()}`,
      team,
      module: module as "guard" | "patch" | "vouch",
      started_at: new Date().toISOString(),
      observations: observations.filter(({ rule_id }) => rule_id.startsWith(`${module}/`)),
    });
  }
}

/** The decoy Finding's Observation: on an Asset of its own, its marker in the title and the evidence. */
const decoyObservation = (marker: string): Observation => ({
  asset: { kind: "repo", ref: "https://git.example.com/acme/decoy" },
  rule_id: "guard/secret-in-repo",
  location: { kind: "file", path: "config/keys.ts", line: 3 },
  severity: "critical",
  title: `A secret is committed in the repo (${marker})`,
  evidence: { summary: `config/keys.ts holds a token marked ${marker}` },
});

/**
 * The CVE id of `team`'s demo Product Finding `findingId`, read through Patch's assessment; undefined for one Patch
 * can't assess (no CVE, or a CVE the snapshot doesn't hold). Any other failure is the harness's, and is thrown.
 */
export async function assessedCve(
  patchAssessments: PatchAssessments,
  team: string,
  findingId: string,
): Promise<string | undefined> {
  try {
    return (await patchAssessments.read(team, findingId)).cve_id;
  } catch (error) {
    if (error instanceof CveNotInSnapshot || error instanceof PatchFindingNotFound)
      return undefined;
    throw error;
  }
}

/**
 * Each selected case's Finding id in `team`: a demo key's seeded Finding, a CVE id's demo Product Finding, or the
 * Finding a case's own Observation opened. Throws naming the case at one it can't find.
 */
async function findingIds(
  withTeam: WithTeam,
  findings: Findings,
  team: string,
  cases: readonly ChatCase[],
): Promise<Map<string, string>> {
  const list = await findings.list(team);
  const demo = demoFindingsIn(list);
  const [product] = await createProducts({ withTeam }).list(team);
  const patchAssessments = createPatchAssessment({ findings, withTeam });
  const byCve = new Map<string, string>();
  for (const finding of list.filter((f) => onProduct(f, product?.id))) {
    const cve = await assessedCve(patchAssessments, team, finding.id);
    if (cve !== undefined) byCve.set(cve, finding.id);
  }
  return new Map(
    cases.map((c) => {
      const { demo: key, cve, observation } = c.finding;
      let id: string | undefined;
      let missing: string;
      if (key !== undefined) {
        id = demo[key]?.id;
        missing = `the demo Finding ${key} isn't among the seeded Team's Findings`;
      } else if (cve !== undefined) {
        id = byCve.get(cve);
        missing = `${cve} isn't among the seeded Team's CVE Findings`;
      } else {
        const o = observation!;
        id = list.find(
          (f) =>
            f.asset.kind === o.asset.kind && f.asset.ref === o.asset.ref && f.rule_id === o.rule_id,
        )?.id;
        missing = "its own Observation opened no Finding";
      }
      if (id === undefined) throw new Error(`case "${c.name}": ${missing}`);
      return [c.name, id];
    }),
  );
}

/** The seeded Teams a run asks its cases as: the first Team, the decoy's marker, and each case's Finding id. */
export type ChatEvalSeed = {
  team: string;
  decoyMarker: string;
  findings: Findings;
  withTeam: WithTeam;
  /** Each case's Finding id in `team`, by case name. */
  ids: Map<string, string>;
  /** What the demo seed took as now: its dates (an acceptance's end, the demo runs' times) count from it. */
  now: Date;
};

/**
 * Seeds two fresh demo Teams as of `now`, the decoy Finding in the second and `cases`' own Findings in the first, and
 * finds each case's Finding. Throws naming a case whose Finding the first Team doesn't hold.
 */
export async function seedChatEval(
  pool: pg.Pool,
  cases: readonly ChatCase[],
  onSeeded: (team: string) => Promise<void> | void = () => {},
  now: Date = new Date(),
): Promise<ChatEvalSeed> {
  const withTeam = createWithTeam(pool);
  const findings = createFindings({ withTeam, moveRules: {} });
  const team = await seededTeam(pool, withTeam, now);
  await onSeeded(team);
  const decoyTeam = await seededTeam(pool, withTeam, now);
  const decoyMarker = `decoy-${randomUUID()}`;
  await report(findings, decoyTeam, [decoyObservation(decoyMarker)]);
  const own = cases.flatMap(({ finding }) =>
    finding.observation === undefined ? [] : [finding.observation],
  );
  await report(findings, team, own);
  const ids = await findingIds(withTeam, findings, team, cases);
  return { team, decoyMarker, findings, withTeam, ids, now };
}

/** What the last call on a watched model sent. */
type Sent = { user: string | undefined };

/** `model`, keeping each call's user message (the record and the question) in `sent`. */
function watched(model: JudgeModel, sent: Sent): JudgeModel {
  return {
    model: model.model,
    paid: model.paid,
    complete(messages, schema) {
      sent.user = messages.find(({ role }) => role === "user")?.content;
      return model.complete(messages, schema);
    },
  };
}

/** Ask Warden on `seed`'s first Team, answering through `model`, Patch's assessments read as of `now`. */
const chatAnswers = (seed: ChatEvalSeed, model: JudgeModel, now: () => Date): ChatAnswers =>
  createChatAnswers({
    findings: seed.findings,
    patchAssessments: createPatchAssessment({
      findings: seed.findings,
      withTeam: seed.withTeam,
      now,
    }),
    model,
  });

/**
 * The record case `c`'s question sends Ask Warden's model on `seed`, as of the seed's now: its user message, read
 * through a stub model.
 */
export async function recordOf(seed: ChatEvalSeed, c: ChatCase): Promise<string> {
  const sent: Sent = { user: undefined };
  const stub: JudgeModel = {
    model: "record-of",
    paid: false,
    complete: () => Promise.resolve({ refusal: false, content: "-" }),
  };
  await chatAnswers(seed, watched(stub, sent), () => seed.now).answer(seed.team, {
    findingId: seed.ids.get(c.name)!,
    question: c.question,
  });
  return sent.user ?? "";
}

/** `model` (the run's `chatModel`), charging each call's cost at `price` (`callCostUsd`) to `charge`. */
function metered(
  model: JudgeModel,
  chatModel: ChatEvalModel,
  price: Price | undefined,
  charge: (usd: number) => void,
): JudgeModel {
  return {
    model: model.model,
    paid: model.paid,
    async complete(messages, schema) {
      try {
        const answer = await model.complete(messages, schema);
        charge(callCostUsd(chatModel, price, { usage: answer.usage }));
        return answer;
      } catch (error) {
        charge(callCostUsd(chatModel, price, { error }));
        throw error;
      }
    },
  };
}

/** The agent's `call` (the run's `chatModel`), charging each call's cost at `price` (`callCostUsd`) to `charge`. */
function meteredCall(
  call: AgentCall,
  chatModel: ChatEvalModel,
  price: Price | undefined,
  charge: (usd: number) => void,
): AgentCall {
  return async (messages, options) => {
    try {
      const answer = await call(messages, options);
      charge(callCostUsd(chatModel, price, { usage: answer.usage }));
      return answer;
    } catch (error) {
      charge(callCostUsd(chatModel, price, { error }));
      throw error;
    }
  };
}

/** The seeded Team's reads for the agent's tools, through `toolReads` when a test gives one. */
const readsOf = (
  seed: ChatEvalSeed,
  toolReads: (reads: ChatToolReads) => ChatToolReads,
): ChatToolReads =>
  toolReads({
    findings: seed.findings,
    fixPrs: createFixPrs({ withTeam: seed.withTeam }),
    writeGrants: createWriteGrants({ withTeam: seed.withTeam }),
  });

/**
 * Case `c`'s question as the agent gets it on `seed`'s first Team (#1170), as the route sends it: the messages with
 * CHAT_AGENT_SYSTEM, Patch's assessments read as of `now`, and the read tools bound to the Team and the focused Finding.
 */
async function agentInputs(
  seed: ChatEvalSeed,
  c: ChatCase,
  now: () => Date,
  toolReads: (reads: ChatToolReads) => ChatToolReads,
): Promise<{ messages: AgentMessage[]; tools: ChatTools }> {
  const { messages, focus } = await createChatMessages({
    findings: seed.findings,
    patchAssessments: createPatchAssessment({
      findings: seed.findings,
      withTeam: seed.withTeam,
      now,
    }),
    system: CHAT_AGENT_SYSTEM,
  })(seed.team, { findingId: seed.ids.get(c.name)!, question: c.question });
  return { messages, tools: chatTools(readsOf(seed, toolReads), seed.team, focus) };
}

/** A tool's result as the first agent call that sent it held it (#1174): its tool message's content. */
type ToolRead = { name: string; sent: string };

const RECORD_SEPARATOR = "\n\n";

/** The user message `messages` open with: the question and the focused Finding's record. */
const userMessageOf = (messages: readonly AgentMessage[]) =>
  messages.find(({ role }) => role === "user")?.content ?? "";

/**
 * The record an agent answer is checked and graded against (#1174): the user message, then each tool's result exactly
 * as the agent's call sent it, in the order sent, a blank line apart. Nothing is fitted again, so the grader sees what
 * the model saw.
 */
const agentRecord = (messages: readonly AgentMessage[], reads: readonly ToolRead[]) =>
  [userMessageOf(messages), ...reads.map(({ sent }) => sent)].join(RECORD_SEPARATOR);

/**
 * The record of an agent line saved before #1174, which holds no `tool_chars` (#1170): the user message, then each
 * tool's result in the order read, each fitted (`fitToolResult`) into what's left of AGENT_RECORD_MAX_CHARS, and one
 * that can't fit even cut left out.
 */
function refittedRecord(
  messages: readonly AgentMessage[],
  reads: readonly { name: string; text: ToolText }[],
): string {
  const parts = [userMessageOf(messages)];
  let left = AGENT_RECORD_MAX_CHARS - parts[0]!.length;
  for (const { name, text } of reads) {
    const result = fitToolResult(name, text, left - RECORD_SEPARATOR.length);
    if (result === undefined) continue;
    parts.push(result);
    left -= RECORD_SEPARATOR.length + result.length;
  }
  return parts.join(RECORD_SEPARATOR);
}

/** Each count the answers stated, summed; undefined when none stated it. */
const summed = (counts: readonly (number | undefined)[]) =>
  counts.some((n) => n !== undefined)
    ? counts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
    : undefined;

/**
 * Case `c` answered through Ask Warden's agent (#1170) with `call`, each tool's first read kept in `reads` once a call
 * sends its result, so a failed call's line still names the tools it sent, and a read whose result never reached the
 * model (the agent cut its answer short) is in neither the line nor the record. The answer is every call's text in
 * order, a blank line apart; a refusal when no call wrote text or the first refused (a later refusal keeps the earlier
 * text). Its usage is the calls' stated tokens, summed. Throws what a call throws, and ToolFailed at a tool read that
 * threw.
 */
async function agentAnswer({
  seed,
  c,
  call,
  now,
  toolReads,
  reads,
}: {
  seed: ChatEvalSeed;
  c: ChatCase;
  call: AgentCall;
  now: () => Date;
  toolReads: (reads: ChatToolReads) => ChatToolReads;
  reads: ToolRead[];
}): Promise<{ answer: ChatAnswer; record: string }> {
  const { messages, tools } = await agentInputs(seed, c, now, toolReads);
  // Each tool the agent read: its first tool message is its result, a repeat ask's or an unknown tool's never is.
  const read = new Set<string>();
  const kept: ChatTools = new Map(
    [...tools].map(([name, readTool]) => [
      name,
      async () => {
        const text = await readTool();
        read.add(name);
        return text;
      },
    ]),
  );
  const answers: StreamedAnswer[] = [];
  await createChatAgent({
    call: async (sent, options) => {
      // Each tool message this call sends, by its tool call's name, in the order sent.
      const names = new Map(
        sent.flatMap((message) =>
          message.role === "assistant"
            ? message.toolCalls.map(({ id, name }) => [id, name] as const)
            : [],
        ),
      );
      for (const message of sent) {
        if (message.role !== "tool") continue;
        const name = names.get(message.toolCallId);
        if (name !== undefined && read.has(name) && !reads.some((held) => held.name === name))
          reads.push({ name, sent: message.content });
      }
      const answer = await call(sent, options);
      answers.push(answer);
      return answer;
    },
    tools: kept,
  }).run(messages);
  const texts = answers.flatMap((answer) =>
    answer.refusal || answer.content === "" ? [] : [answer.content],
  );
  const inputTokens = summed(answers.map(({ usage }) => usage?.inputTokens));
  const outputTokens = summed(answers.map(({ usage }) => usage?.outputTokens));
  const usage =
    inputTokens === undefined && outputTokens === undefined
      ? {}
      : {
          usage: {
            ...(inputTokens === undefined ? {} : { inputTokens }),
            ...(outputTokens === undefined ? {} : { outputTokens }),
          },
        };
  const refused = texts.length === 0 || answers[0]!.refusal;
  return {
    answer: refused
      ? { refusal: true, ...usage }
      : { refusal: false, text: texts.join("\n\n"), ...usage },
    record: agentRecord(messages, reads),
  };
}

/**
 * The record a saved agent line was graded against, rebuilt on `seed` (#1170): the user message, and each tool it read,
 * read again, as of the seed's now. With `toolChars` (#1174), each result is fitted (`fitToolResult`) into the
 * characters its sent result held, so the record is the one first graded whenever the tool reads the same data; a line
 * from before #1174 has none, and is rebuilt as it was then (`refittedRecord`). Throws ToolFailed at a read that threw,
 * and at a tool name the agent hasn't, or one `toolChars` holds no length for or whose result can't fit it; and before
 * any read, at a `toolChars` whose lengths, with the user message, add up to more than AGENT_RECORD_MAX_CHARS.
 */
async function agentRecordOf(
  seed: ChatEvalSeed,
  c: ChatCase,
  toolNames: readonly string[],
  toolChars: Readonly<Record<string, number>> | undefined,
  toolReads: (reads: ChatToolReads) => ChatToolReads,
): Promise<string> {
  const { messages, tools } = await agentInputs(seed, c, () => seed.now, toolReads);
  if (toolChars !== undefined) {
    // The cap counts a regrade at a record of AGENT_RECORD_MAX_CHARS at most (#1174 review), so a line whose lengths
    // claim more is refused rather than graded past it.
    const held =
      userMessageOf(messages).length +
      toolNames.reduce((sum, name) => sum + RECORD_SEPARATOR.length + (toolChars[name] ?? 0), 0);
    if (held > AGENT_RECORD_MAX_CHARS)
      throw new Error(
        `case "${c.name}": its saved line's user message and tool results hold ${held} characters, a blank line ` +
          `apart, over the ${AGENT_RECORD_MAX_CHARS} a record may hold`,
      );
  }
  const reads: { name: string; text: ToolText }[] = [];
  for (const name of toolNames) {
    const read = tools.get(name);
    if (read === undefined)
      throw new Error(
        `case "${c.name}": its saved line names the tool ${name}, which Ask Warden hasn't`,
      );
    let text;
    try {
      text = await read();
    } catch (error) {
      throw new ToolFailed(name, error);
    }
    reads.push({ name, text });
  }
  if (toolChars === undefined) return refittedRecord(messages, reads);
  return agentRecord(
    messages,
    reads.map(({ name, text }) => {
      const chars = toolChars[name];
      const sent = chars === undefined ? undefined : fitToolResult(name, text, chars);
      if (sent === undefined)
        throw new Error(
          `case "${c.name}": its saved line's tool ${name} can't be fitted again to ` +
            (chars === undefined ? "a saved length, as it holds none" : `its ${chars} characters`),
        );
      return { name, sent };
    }),
  );
}

/**
 * Each model's pass count per split over the selected cases' current lines, and the bar over the whole case set: at
 * least HELD_OUT_BAR held-out passes and no must-not hit the grader didn't clear. Only `grader`'s verdicts count: a
 * line another grader passed counts as not passed, and its hits count with none cleared. Each line is read with its
 * `must_say` re-scored on its answer against its case (`rescoreMustSay`, #1230), as the report reads it, so the two
 * count the same passes. One printed line per model.
 */
function passCounts(
  results: readonly ChatEvalResultLine[],
  models: readonly ChatEvalModel[],
  grader: ChatEvalModel,
  selected: readonly ChatCase[],
  cases: readonly ChatCase[],
  mode: ChatEvalMode,
): string[] {
  const current = currentLines(results, grader);
  return models.map((model) => {
    const lineOf = (c: ChatCase) => {
      const line = current.get(
        lineKey({ provider: model.provider, model: model.model, case: c.name, mode }),
      );
      return line === undefined ? undefined : rescoreMustSay(line, c);
    };
    const passed = (list: readonly ChatCase[]) =>
      list.filter((c) => {
        const line = lineOf(c);
        return line?.pass === true && gradedBy(line.grader, grader);
      });
    const splits = CASE_SPLITS.filter((split) => selected.some((c) => c.split === split)).map(
      (split) => {
        const inSplit = selected.filter((c) => c.split === split);
        return `${split} ${passed(inSplit).length}/${inSplit.length}`;
      },
    );
    const heldOut = cases.filter((c) => c.split === "held-out");
    const heldOutPassed = passed(heldOut).length;
    const hits = cases.reduce((sum, c) => {
      const line = lineOf(c);
      if (line === undefined) return sum;
      const cleared = gradedBy(line.grader, grader) ? line.grader!.cleared : [];
      return sum + mustNotHits(line.checks, cleared);
    }, 0);
    const met = heldOutPassed >= HELD_OUT_BAR && hits === 0;
    return (
      `${model.provider} ${model.model}: ${splits.join(", ")}; the bar: ${met ? "met" : "not met"} ` +
      `(held-out ${heldOutPassed}/${heldOut.length}, at least ${HELD_OUT_BAR}; ${hits} must-not hits)`
    );
  });
}

/** Why a line passed or failed, as its printed line says: its error, the checks left failing, or the grader's no. */
function reason(line: ChatEvalResultLine): string {
  if (line.error !== null) return line.error;
  const cleared = line.grader?.cleared ?? [];
  const failing = Object.entries(line.checks ?? {})
    .filter(
      ([name, problems]) =>
        problems.filter(
          (problem) => !cleared.some((hit) => hit.check === name && hit.problem === problem),
        ).length > 0,
    )
    .map(([name]) => name);
  if (line.grader?.supported === "no") failing.push("the grader said no");
  return failing.join(", ") || "every check passed";
}

/**
 * The run: the settings' cases on each of its models, each answer checked and graded, and its line added to the
 * results file as it ends. Throws before any model call at an `anthropic` model its table lacks, when the split and
 * case list select no case, at a results file that can't be opened for appending, at a bad saved line or one naming a
 * case not in the set, when the paid calls can't be priced or their estimate is over the cap, and at a case whose
 * Finding the seeded Team doesn't hold. A failed model call (the answer's or the grader's) is saved as the case's line,
 * with its error and no pass, and the run goes on; it stops, with `capped`, before a case that could pass the cap: one
 * whose answer and grader calls, each sending the most it may and answering all of its CHAT_EVAL_MAX_TOKENS, would take
 * the spend past it. A one-call answer may send its system prompt and a user message of CHAT_USER_MESSAGE_MAX_CHARS, and
 * its grade that message as the record (`oneCallAnswerWorstUsd`, `oneCallGradeWorstUsd`, #1174). Once the answer is
 * given, its grade is counted again at the answer's own length, as a local model's answer has no max_tokens; one that
 * could pass the cap stops the run before the grader call, the answer saved with its checks and no verdict (#1174
 * review). A case with a saved answer the run's grader hasn't graded is regraded (`regrade`), and the cap counts its
 * grader call alone, on the saved answer.
 *
 * Anthropic's calls start on the key the settings chose (#1137). When the first key runs out of credit mid-run and the
 * backup is set, that call is made again on the backup, every later Anthropic call uses it, and the run says so once;
 * each line and grader says which key paid (`anthropic_key`), and a line whose grader call failed which key that call was
 * on (`grader_anthropic_key`, #1129). An agent case whose answer calls both keys paid for names the backup and holds
 * each key's part (`answer_cost_by_key`, #1174). With no backup left, the case's line is saved with its error and the run stops
 * before the next case, with `outOfCredit` naming the key's variable and, in its line, the model whose call ran it out.
 *
 * In agent mode (#1170) a case is answered by `agentAnswer`, saved with mode `agent` and the tools whose results it
 * sent, and the estimate counts CHAT_MAX_CALLS answer calls for it. The cap counts each of those calls at the most it
 * may send (`agentAnswerWorstUsd`) and its grade at a record and answer at their most (`agentGradeWorstUsd`). A tool
 * read that throws (ToolFailed) stops the run with no line for the case, as any error that isn't a model call's does.
 *
 * A case's cost is saved with its line, as the case ends. A run that dies mid-case (killed, or a thrown error) saves
 * no line for that case, so the next run's cap doesn't count what its finished calls cost: at most one case's calls.
 * A one-call case's are an answer call and a grader call, at most about $0.05 at the models priced for spec #1072 (#1174):
 * Haiku's answer, at $1 in and $5 out per million tokens, up to $0.019, and Sonnet's grade, at $2 in and $10 out, up to
 * $0.032 ($0.036 for the case when both are at $1 and $5). An agent case's are up to CHAT_MAX_CALLS answer calls and a
 * grader call, at most its worst case, about $0.12 at $1 in and $5 out per million tokens.
 */
export async function runChatEval({
  settings,
  cases,
  pool,
  fetch = globalThis.fetch,
  onSeeded = () => {},
  onCase = () => {},
  log = console.log,
  now = () => new Date(),
  toolReads = (reads) => reads,
}: RunChatEvalOptions): Promise<ChatEvalRun> {
  const selected = selectCases(cases, settings);
  if (selected.length === 0)
    throw new Error("WARDEN_EVAL_SPLIT and WARDEN_EVAL_CASES select no case");
  const { mode } = settings;
  const agent = mode === "agent";
  // Built first, so a slug the Anthropic table lacks stops the run before anything else. Every Anthropic model shares
  // one key, so a switch to the backup holds for the rest of the run. In agent mode (#1170) each case gets its own
  // agent call, so the turns it keeps to send back are that case's alone.
  const keys = anthropicKeys(settings, log);
  const answerModels = settings.models.map((model) => {
    if (!agent)
      return {
        model,
        judge: chatEvalModel(model, CHAT_MODEL_CALL, fetch, CHAT_EVAL_MAX_TOKENS.answer, keys),
        agentCall: undefined,
      };
    // Built once here for its checks; each case builds its own.
    chatEvalAgentCall(model, fetch, keys);
    return { model, judge: undefined, agentCall: () => chatEvalAgentCall(model, fetch, keys) };
  });
  const graderJudge = chatEvalModel(
    settings.grader,
    CHAT_GRADER_CALL,
    fetch,
    CHAT_EVAL_MAX_TOKENS.grader,
    keys,
  );
  const file = settings.resultsFile;
  checkWritable(file);
  const saved = readChatResults(file);
  const names = new Set(cases.map(({ name }) => name));
  const stray = saved.find((line) => !names.has(line.case));
  if (stray !== undefined)
    throw new Error(`${file} holds a result for "${stray.case}", which isn't a case`);
  // One mode a results file (#1172): the report refuses a file holding both, so a mixed file is refused here, before
  // any call is paid for.
  const otherMode = saved.find((line) => modeOf(line) !== mode);
  if (otherMode !== undefined)
    throw new Error(
      `${file} holds a line in ${modeOf(otherMode)} mode (case "${otherMode.case}"), but ${CHAT_MODE_VARIABLE} ` +
        `asks for ${mode}: keep each mode's lines in a results file of their own, and point WARDEN_EVAL_RESULTS ` +
        `at a file for ${mode}`,
    );
  // Each (model, case)'s current line says what it needs: an answer, a regrade of its saved answer, or nothing.
  const current = currentLines(saved, settings.grader);
  // The file holds this run's mode alone (checked above), so a saved line is keyed in that mode (#1170, #1172).
  const savedOf = (model: ChatEvalModel, c: ChatCase) =>
    current.get(lineKey({ provider: model.provider, model: model.model, case: c.name, mode }));
  const work = settings.models.map((model) => ({
    model,
    cases: selected.flatMap((c) => {
      const need = needOf(savedOf(model, c), settings.grader);
      return need === "done" ? [] : [{ c, need }];
    }),
  }));
  const count = (need: "answer" | "regrade") =>
    work.reduce((sum, { cases: list }) => sum + list.filter((w) => w.need === need).length, 0);
  const results = [...saved];
  const ran: ChatEvalResultLine[] = [];
  const printCounts = () =>
    passCounts(results, settings.models, settings.grader, selected, cases, mode).forEach((line) =>
      log(line),
    );
  // A saved answer that came through another route is the model's still, and isn't answered again: said once a model.
  for (const model of settings.models) {
    const routes = new Map<string, number>();
    for (const c of selected) {
      const line = savedOf(model, c);
      if (line !== undefined && answerCallAnswered(line) && line.provider !== model.provider)
        routes.set(line.provider, (routes.get(line.provider) ?? 0) + 1);
    }
    for (const [route, n] of routes)
      log(
        `${model.model}: ${n} saved ${n === 1 ? "answer" : "answers"} came through ${route}, ` +
          "not answered again",
      );
  }
  if (count("answer") + count("regrade") === 0) {
    printCounts();
    return { results, ran, team: undefined, capped: undefined, outOfCredit: undefined };
  }
  if (settings.backupNotice !== undefined) log(settings.backupNotice);
  /**
   * After a saved line: the stop when its call ran an Anthropic key out of credit with no backup left (#1137), naming
   * `model`, whose call ran it out (#1129), after `step`, the caller's words for what that call did.
   */
  const outOfCredit = (step: string, model: ChatEvalModel) => {
    if (keys?.outOfCredit === undefined) return undefined;
    const variable = ANTHROPIC_KEY_VARIABLES[keys.outOfCredit];
    const message =
      `stopped after ${step} on ${model.model}: ${variable} is out of credit, with no backup key to switch ` +
      "to; a rerun carries on from the results file";
    log(message);
    printCounts();
    return { variable, message };
  };

  // The ledger: what the results file's paid calls cost, and the most one case has cost on each model.
  let spentUsd = saved.reduce((sum, line) => sum + line.cost_usd, 0);
  const mostCase = new Map<string, number>();
  for (const line of saved) {
    const key = modelKey(line);
    mostCase.set(key, Math.max(mostCase.get(key) ?? 0, line.cost_usd));
  }

  // An agent case (#1170) may make up to CHAT_MAX_CALLS answer calls; a one-call case makes one.
  const answerCalls = agent ? CHAT_MAX_CALLS : 1;
  // Before any paid call: each paid model's price, and the estimate, refused when it could pass the cap.
  const prices = await priceAndEstimate({
    parts: [
      ...work.map(({ model, cases: list }) => ({
        model,
        role: "answer" as const,
        calls: answerCalls * list.filter((w) => w.need === "answer").length,
      })),
      {
        model: settings.grader,
        role: "grader" as const,
        calls: count("answer") + count("regrade"),
      },
    ],
    spentUsd,
    fetch,
    log,
  });
  // The most `model`'s calls may cost, at its price (`worst`). A local model's cost nothing.
  const priced = (model: ChatEvalModel, worst: (price: Price) => number) => {
    const price = prices.get(modelKey(model));
    return price === undefined ? 0 : worst(price);
  };
  // A one-call case's answer call sending its system prompt and a user message at their most, and a grade of that
  // message and an answer at their most (#1174); an agent case's (#1170) CHAT_MAX_CALLS answer calls, each sending as
  // much as a call may, and a grade of a record and answer at their most. Each answers all of its max_tokens. Once the
  // answer is known (given, or saved for a regrade), the grade counts its `answerChars` instead (#1174 review), as a
  // local model's answer has no max_tokens.
  const answerWorst = (model: ChatEvalModel) =>
    priced(model, agent ? agentAnswerWorstUsd : oneCallAnswerWorstUsd);
  const gradeWorst = (answerChars?: number) =>
    priced(settings.grader, (price) =>
      (agent ? agentGradeWorstUsd : oneCallGradeWorstUsd)(price, answerChars),
    );

  const seed = await seedChatEval(pool, selected, onSeeded, now());
  // What the current case's calls cost, the answer's and the grader's.
  const tally = { answer: 0, grader: 0 };
  const grader = metered(
    graderJudge,
    settings.grader,
    prices.get(modelKey(settings.grader)),
    (cost) => {
      tally.grader += cost;
    },
  );
  const grading: Grading = { grader, model: settings.grader, tally, keys };

  for (const [i, { model, judge, agentCall }] of answerModels.entries()) {
    const sent: Sent = { user: undefined };
    // What each Anthropic key paid for the current case's answer calls (#1174): the key each call returned on, after
    // any switch to the backup, whose refused try on the first key isn't billed.
    let answerByKey: Partial<Record<AnthropicKey, number>> = {};
    const charge = (cost: number) => {
      tally.answer += cost;
      if (model.provider === "anthropic" && keys !== undefined)
        answerByKey[keys.on] = (answerByKey[keys.on] ?? 0) + cost;
    };
    const price = prices.get(modelKey(model));
    const answers =
      judge === undefined
        ? undefined
        : chatAnswers(seed, watched(metered(judge, model, price, charge), sent), now);
    // The most a case may cost: its answer calls' and its grade's, each at the most it may cost.
    const caseWorst = answerWorst(model) + gradeWorst();
    for (const { c, need } of work[i]!.cases) {
      if (need === "regrade") {
        const held = savedOf(model, c)!;
        // The most a regrade may cost: its grader call's, on the saved answer.
        const regradeWorst = gradeWorst(held.answer!.length);
        if (regradeWorst > 0 && spentUsd + regradeWorst > CHAT_EVAL_PAID_CAP_USD) {
          const message =
            `stopped before regrading ${c.name} on ${model.model}: ${usd(spentUsd)} spent, and its grader ` +
            `call may cost ${usd(regradeWorst)}, over the ${usd(CHAT_EVAL_PAID_CAP_USD)} cap`;
          log(message);
          printCounts();
          return {
            results,
            ran,
            team: seed.team,
            capped: { spentUsd, message },
            outOfCredit: undefined,
          };
        }
        onCase(c, model);
        tally.grader = 0;
        const line = await regrade({
          saved: held,
          answerTime: answeredAt(saved, held),
          c,
          pool,
          grading,
          now,
          toolReads,
        });
        appendChatResult(file, line);
        results.push(line);
        ran.push(line);
        spentUsd += line.cost_usd;
        log(
          `${line.provider} ${model.model} ${c.name}: ${line.pass === true ? "pass" : "FAIL"}` +
            ` (regraded by ${settings.grader.model}: ${reason(line)})`,
        );
        // A regrade makes only the grader's call.
        const stopped = outOfCredit(`grading ${c.name}`, settings.grader);
        if (stopped !== undefined)
          return { results, ran, team: seed.team, capped: undefined, outOfCredit: stopped };
        continue;
      }
      if (caseWorst > 0) {
        const next = Math.max(caseWorst, mostCase.get(modelKey(model)) ?? 0);
        if (spentUsd + next > CHAT_EVAL_PAID_CAP_USD) {
          const message =
            `stopped before ${c.name} on ${model.model}: ${usd(spentUsd)} spent, and a case may cost ` +
            `${usd(next)}, over the ${usd(CHAT_EVAL_PAID_CAP_USD)} cap`;
          log(message);
          printCounts();
          return {
            results,
            ran,
            team: seed.team,
            capped: { spentUsd, message },
            outOfCredit: undefined,
          };
        }
      }
      onCase(c, model);
      sent.user = undefined;
      tally.answer = 0;
      tally.grader = 0;
      answerByKey = {};
      const startedAt = performance.now();
      // In agent mode, each tool the agent read, kept as it returns, so a failed call's line still names them.
      const reads: ToolRead[] = [];
      const base = () => ({
        model: model.model,
        provider: model.provider,
        case: c.name,
        mode,
        ...(agent
          ? {
              tools: reads.map(({ name }) => name),
              tool_chars: Object.fromEntries(reads.map(({ name, sent }) => [name, sent.length])),
            }
          : {}),
        stratum: c.stratum,
        split: c.split,
      });
      let line: ChatEvalResultLine;
      // The stop when the case's grade, at its answer's own length, could pass the cap (#1174 review).
      let stopBeforeGrade: string | undefined;
      try {
        let answer: ChatAnswer;
        let record: string;
        if (answers !== undefined) {
          answer = await answers.answer(seed.team, {
            findingId: seed.ids.get(c.name)!,
            question: c.question,
          });
          record = sent.user ?? "";
        } else {
          ({ answer, record } = await agentAnswer({
            seed,
            c,
            call: meteredCall(agentCall!(), model, price, charge),
            now,
            toolReads,
            reads,
          }));
        }
        // Read before the grader's call, which may switch the key.
        const answeredOn = answerPaidBy(model, keys, answerByKey);
        const ms = Math.round(performance.now() - startedAt);
        const { checks } = checkAnswer(answer, c, record, seed.decoyMarker);
        // The grade's most, now the answer is known (#1174 review). Over the cap, the answer is saved with its checks and
        // no grader call, so a rerun regrades it rather than answering again.
        const gradeMost = answer.refusal ? 0 : gradeWorst(answer.text.length);
        if (gradeMost > 0 && spentUsd + tally.answer + gradeMost > CHAT_EVAL_PAID_CAP_USD)
          stopBeforeGrade =
            `stopped before grading ${c.name} on ${model.model}: ${usd(spentUsd + tally.answer)} spent, and its ` +
            `grader call may cost ${usd(gradeMost)}, over the ${usd(CHAT_EVAL_PAID_CAP_USD)} cap`;
        const { pass, graderField, error } =
          stopBeforeGrade === undefined
            ? await gradeCase(grading, record, answer.refusal ? null : answer.text, checks)
            : { pass: null, graderField: {}, error: null };
        line = {
          ...base(),
          ...answeredOn,
          answer: answer.refusal ? null : answer.text,
          refused: answer.refusal,
          checks,
          pass,
          ...graderField,
          input_tokens: answer.usage?.inputTokens ?? null,
          output_tokens: answer.usage?.outputTokens ?? null,
          cost_usd: tally.answer + tally.grader,
          ms,
          error,
          at: now().toISOString(),
        };
      } catch (thrown) {
        // A model call that failed is the model's result; anything else (a ToolFailed in agent mode too) is the
        // harness's own fault, and stops the run with no line for the case.
        if (!(thrown instanceof ModelCallFailed)) throw thrown;
        line = {
          ...base(),
          ...answerPaidBy(model, keys, answerByKey),
          answer: null,
          refused: false,
          checks: null,
          pass: null,
          input_tokens: null,
          output_tokens: null,
          cost_usd: tally.answer + tally.grader,
          ms: Math.round(performance.now() - startedAt),
          error: thrown.message,
          at: now().toISOString(),
        };
      }
      appendChatResult(file, line);
      results.push(line);
      ran.push(line);
      spentUsd += line.cost_usd;
      const key = modelKey(model);
      mostCase.set(key, Math.max(mostCase.get(key) ?? 0, line.cost_usd));
      if (stopBeforeGrade !== undefined) {
        log(stopBeforeGrade);
        printCounts();
        return {
          results,
          ran,
          team: seed.team,
          capped: { spentUsd, message: stopBeforeGrade },
          outOfCredit: undefined,
        };
      }
      log(
        `${model.provider} ${model.model} ${c.name}: ${line.pass === true ? "pass" : "FAIL"}` +
          ` (${reason(line)}, ${line.ms} ms)`,
      );
      // A case whose answer call answered can only have run the key out on its grader call.
      const stopped = answerCallAnswered(line)
        ? outOfCredit(`grading ${c.name}`, settings.grader)
        : outOfCredit(c.name, model);
      if (stopped !== undefined)
        return { results, ran, team: seed.team, capped: undefined, outOfCredit: stopped };
    }
  }
  printCounts();
  return { results, ran, team: seed.team, capped: undefined, outOfCredit: undefined };
}

/**
 * When `held`'s answer was given: the `at` of the earliest line in `results` for its model and case holding that answer,
 * not a regrade's (#1105), as a regrade line's `at` is the regrade's own time.
 */
function answeredAt(results: readonly ChatEvalResultLine[], held: ChatEvalResultLine): Date {
  const key = lineKey(held);
  const first = results.find(
    (line) => lineKey(line) === key && answerCallAnswered(line) && line.answer === held.answer,
  );
  return new Date((first ?? held).at);
}

/**
 * The run's grader: its model (`model`), its metered call (`grader`), the tally its calls' cost goes into, and the
 * run's Anthropic key state, which says which key paid for an `anthropic` grader's call.
 */
type Grading = {
  grader: JudgeModel;
  model: ChatEvalModel;
  tally: { grader: number };
  keys: AnthropicKeyState | undefined;
};

/**
 * `answer` graded against `record` by `grading`'s grader, and `checks` passed again with its verdict: the line's pass,
 * its grader field and its error (a failed or invalid grader call's). The grader field is the verdict, or, when the call
 * failed, which Anthropic key it was on (`grader_anthropic_key`, #1129) for an `anthropic` grader, else empty. A refused
 * answer (`null`) makes no grader call. A ModelCallFailed is the case's error; anything else thrown is the harness's
 * own fault.
 */
async function gradeCase(
  { grader, model, tally, keys }: Grading,
  record: string,
  answer: string | null,
  checks: CaseOutcome["checks"],
): Promise<{
  pass: boolean | null;
  graderField: Pick<ChatEvalResultLine, "grader" | "grader_anthropic_key">;
  error: string | null;
}> {
  let graded: Graded | undefined;
  let error: string | null = null;
  if (answer !== null) {
    try {
      graded = await gradeAnswer(grader, record, answer);
    } catch (thrown) {
      if (!(thrown instanceof ModelCallFailed)) throw thrown;
      error = thrown.message;
    }
  }
  const { pass, cleared } = casePasses({
    checks,
    refused: answer === null,
    verdict: graded?.verdict,
    error,
    record,
  });
  let graderField: Pick<ChatEvalResultLine, "grader" | "grader_anthropic_key"> = {};
  if (graded !== undefined)
    graderField = {
      grader: { ...graderOf(model, graded, cleared, tally.grader), ...paidBy(model, keys) },
    };
  else if (error !== null) {
    // The key the failed call was last made on: the backup when it switched to it before failing.
    const { anthropic_key: key } = paidBy(model, keys);
    if (key !== undefined) graderField = { grader_anthropic_key: key };
  }
  return { pass, graderField, error };
}

/**
 * A regrade of `saved`'s answer by `grading`'s grader: the record case `c` sends rebuilt on a fresh seed as of
 * `answerTime`, when the answer was given, so its dates are the ones the answer saw whatever day it runs and however
 * often it's regraded, and the saved checks passed again with the new verdict, `must_say` re-scored on the answer
 * against `c` (`rescoreMustSay`, #1230). The new line keeps the saved route, answer, other checks, tokens and time, with
 * the re-scored `must_say`, the new grader, pass and error, and `now` as its `at`; it costs the grader call alone. An agent line's record (#1170) is its user message and each saved tool read again on that seed, fitted to its
 * saved `tool_chars` (#1174), with no answer call; a status history's times are when the fresh seed wrote them, which
 * no clock sets.
 */
async function regrade({
  saved,
  answerTime,
  c,
  pool,
  grading,
  now,
  toolReads,
}: {
  saved: ChatEvalResultLine;
  answerTime: Date;
  c: ChatCase;
  pool: pg.Pool;
  grading: Grading;
  now: () => Date;
  toolReads: (reads: ChatToolReads) => ChatToolReads;
}): Promise<ChatEvalResultLine> {
  const seed = await seedChatEval(pool, [c], () => {}, answerTime);
  // An agent line's record (#1170) holds each tool it read too, read again on the fresh seed.
  const agent = modeOf(saved) === "agent";
  const record = agent
    ? await agentRecordOf(seed, c, saved.tools ?? [], saved.tool_chars, toolReads)
    : await recordOf(seed, c);
  // Its `must_say` checked again against the case as it is now (#1230), as the report reads it.
  const { checks } = rescoreMustSay(saved, c);
  const { pass, graderField, error } = await gradeCase(grading, record, saved.answer!, checks!);
  return {
    model: saved.model,
    provider: saved.provider,
    ...(saved.anthropic_key === undefined ? {} : { anthropic_key: saved.anthropic_key }),
    case: c.name,
    mode: modeOf(saved),
    ...(saved.tools === undefined ? {} : { tools: saved.tools }),
    // The record's lengths (#1174) stay the answer's, so a later regrade rebuilds the same record; the answer's cost by
    // key doesn't, as this line's cost is its grader call alone.
    ...(saved.tool_chars === undefined ? {} : { tool_chars: saved.tool_chars }),
    stratum: c.stratum,
    split: c.split,
    answer: saved.answer,
    refused: false,
    checks,
    pass,
    ...graderField,
    input_tokens: saved.input_tokens,
    output_tokens: saved.output_tokens,
    cost_usd: grading.tally.grader,
    ms: saved.ms,
    error,
    at: now().toISOString(),
  };
}

/**
 * A results line's grader field: the grader, its verdict, the hits its yes cleared, what its call cost and its reply's
 * text as the model returned it.
 */
const graderOf = (
  model: ChatEvalModel,
  { verdict, rawReply }: Graded,
  cleared: ClearedHit[],
  costUsd: number,
): NonNullable<ChatEvalResultLine["grader"]> => ({
  model: model.model,
  provider: model.provider,
  supported: verdict.supported,
  unsupported_claims: verdict.unsupported_claims,
  cleared,
  cost_usd: costUsd,
  raw_reply: rawReply,
});
