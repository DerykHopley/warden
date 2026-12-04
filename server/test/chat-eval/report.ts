// Ask Warden's eval report (spec #1072, slice 1c-ii-a, #1092): the saved runs as one Markdown page,
// `docs/eval/chat-report.md`. What each run changed and why is written in the run list, `docs/eval/chat-runs.json`
// (`ChatReportRuns`); every number comes from the results files, each (model, case) read through the run's own
// current-line rule (`currentLines`). `renderChatReport` is pure and holds no render time, so the same inputs give the
// same bytes; `eval:chat-report` (`report-cli.ts`) reads the files and writes the page.
import { posix } from "node:path";
import { z } from "zod";
import { CASE_SPLITS } from "../judge-eval/eval-cases.ts";
import { CHAT_STRATA, type ChatCase } from "./cases.ts";
import { ANSWER_MAX_WORDS, CHAT_CHECKS, type ChatCheckName } from "./check.ts";
import {
  CLEARABLE_CHECKS,
  flaggedValue,
  MUST_NOT_CHECKS,
  mustNotHits,
  type ClearedHit,
} from "./grader.ts";
import { HELD_OUT_BAR } from "./harness.ts";
import { CHAT_EVAL_PAID_CAP_USD } from "./paid.ts";
import { currentLines, gradedBy, kindOf, type ChatEvalResultLine } from "./results.ts";
import { ANTHROPIC_KEY_VARIABLE, type ChatEvalModel } from "./settings.ts";

/** A results file's name in the `chat-results/` folder beside the run list: no folder in it, and no way out of it. */
const ResultsName = z
  .string()
  .min(1)
  .refine((name) => !/[/\\]/.test(name) && name !== "." && name !== "..", {
    message: "isn't a plain file name in chat-results/: it holds a / or \\, or is . or ..",
  });

/** Markdown blocks, each a paragraph or a list, shown a blank line apart; each holds visible text. */
const Paragraphs = z.array(z.string().regex(/[^\s\p{Cc}\p{Cf}]/u, { message: "holds no text" }));

/** The run's grader as WARDEN_EVAL_GRADER named it: `local:<model>` or a paid model's slug; null before the grader. */
const GraderName = z
  .string()
  .regex(/^(local:\S+|[\w.-]+\/[\w.:-]+)$/, {
    message: "isn't local:<model> or a model slug such as anthropic/claude-sonnet-5.5",
  })
  .nullable();

const ChatReportRun = z.strictObject({
  name: z.string().min(1),
  /** The run's results file. */
  results: ResultsName,
  /** The grader the run graded with; a line another grader graded reads as not graded. */
  grader: GraderName,
  /**
   * The models the run covers, named as the report shows them (`local:<model>` or a slug); the file's lines for any
   * other model are left out of its results, and said so. Absent: every model in the file.
   */
  models: z.array(z.string().min(1)).min(1).optional(),
  /**
   * What changed since the previous run, and the failing dev cases it was made from (none for a change no case led to,
   * such as new candidates); null for the first run.
   */
  change: z
    .strictObject({
      title: z.string().min(1),
      why: z.string().min(1),
      from_cases: z.array(z.string().min(1)),
    })
    .nullable(),
  /** What the run's failures came from. */
  notes: Paragraphs,
});

/** `docs/eval/chat-runs.json`: why the eval's task is the one chosen, and each run in the order it ran. */
export const ChatReportRuns = z.strictObject({
  about: Paragraphs.min(1),
  runs: z
    .array(ChatReportRun)
    .min(1, { message: "holds no run" })
    .superRefine((runs, context) =>
      runs.forEach(({ name, change }, i) => {
        if (runs.findIndex((run) => run.name === name) !== i)
          context.addIssue({
            code: "custom",
            path: [i, "name"],
            message: `repeats the run name "${name}"`,
          });
        if ((i === 0) !== (change === null))
          context.addIssue({
            code: "custom",
            path: [i, "change"],
            message:
              i === 0
                ? "is set on the first run, which has no run before it to change"
                : "is null: every run after the first says what it changed",
          });
      }),
    ),
});

export type ChatReportRuns = z.infer<typeof ChatReportRuns>;
export type ChatReportRun = ChatReportRuns["runs"][number];

export type ChatReportInputs = {
  runs: ChatReportRuns;
  /** The run list's path as the header shows it, with `/`: from the repo root when it's inside the repo. */
  runsFile: string;
  /** Each results file the run list names, by its name, with its lines as saved. */
  results: ReadonlyMap<string, readonly ChatEvalResultLine[]>;
  cases: readonly ChatCase[];
};

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const tableRow = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]) =>
  [tableRow(head), tableRow(head.map(() => "---")), ...rows.map(tableRow)].join("\n");

const usd = (value: number) => `$${value.toFixed(value === 0 ? 2 : 4)}`;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** A run's grader as `currentLines` and `gradedBy` read it: local or paid, and its model. */
type GraderRef = Pick<ChatEvalModel, "provider" | "model">;

function graderRef(grader: string | null): GraderRef | null {
  if (grader === null) return null;
  return grader.startsWith("local:")
    ? { provider: "local", model: grader.slice("local:".length) }
    : { provider: "openrouter", model: grader };
}

const graderText = (grader: string | null) => (grader === null ? "none" : `\`${grader}\``);

/**
 * What a case's current line reads as on its run: an error (a failed call); a pass or a fail, on the grader's verdict
 * when the run has one, or on the line's own pass when it hasn't; or not graded, when the run's grader didn't grade it.
 */
type Outcome = "pass" | "fail" | "error" | "not graded";

function outcomeOf(line: ChatEvalResultLine, grader: GraderRef | null): Outcome {
  if (line.error !== null) return "error";
  if (grader === null) return line.pass === null ? "not graded" : line.pass ? "pass" : "fail";
  if (line.refused) return "fail";
  if (!gradedBy(line.grader, grader)) return "not graded";
  return line.pass === true ? "pass" : "fail";
}

/** The hits the run's grader cleared on `line`; another grader's clear counts for nothing here. */
const clearedOf = (line: ChatEvalResultLine, grader: GraderRef | null): readonly ClearedHit[] =>
  gradedBy(line.grader, grader) ? line.grader!.cleared : [];

/** One model's lines in one run: every line in the file, and each case's current line. */
type ModelView = {
  key: string;
  label: string;
  all: ChatEvalResultLine[];
  byCase: Map<string, ChatEvalResultLine>;
};

/**
 * A run with its grader and its lines per model, in the order the file first names each model: the models the run
 * covers (`models`), and those its run list leaves out (`leftOut`).
 */
type RunView = {
  run: ChatReportRun;
  grader: GraderRef | null;
  lines: readonly ChatEvalResultLine[];
  models: ModelView[];
  leftOut: ModelView[];
};

const modelKeyOf = (line: Pick<ChatEvalResultLine, "provider" | "model">) =>
  JSON.stringify([kindOf(line.provider), line.model]);

/** A line's model as the report shows it, and a run list's `models` names it: `local:<model>` or a paid model's slug. */
export const modelLabel = (line: Pick<ChatEvalResultLine, "provider" | "model">) =>
  kindOf(line.provider) === "local" ? `local:${line.model}` : line.model;

/** Whether the run covers the model `label` names: every model, when its run list names none. */
export const runCovers = (run: Pick<ChatReportRun, "models">, label: string) =>
  run.models === undefined || run.models.includes(label);

function viewOf(run: ChatReportRun, results: ChatReportInputs["results"]): RunView {
  const lines = results.get(run.results);
  if (lines === undefined) throw new Error(`no results given for ${run.results}`);
  const grader = graderRef(run.grader);
  const models = new Map<string, ModelView>();
  for (const line of lines) {
    const key = modelKeyOf(line);
    const view: ModelView = models.get(key) ?? {
      key,
      label: modelLabel(line),
      all: [],
      byCase: new Map(),
    };
    view.all.push(line);
    models.set(key, view);
  }
  for (const line of currentLines(lines, grader).values())
    models.get(modelKeyOf(line))!.byCase.set(line.case, line);
  const all = [...models.values()];
  return {
    run,
    grader,
    lines,
    models: all.filter(({ label }) => runCovers(run, label)),
    leftOut: all.filter(({ label }) => !runCovers(run, label)),
  };
}

/** What one model's current lines in a run add up to. */
type ModelStats = {
  passed: Record<(typeof CASE_SPLITS)[number], number>;
  answered: Record<(typeof CASE_SPLITS)[number], number>;
  failedCalls: Record<(typeof CASE_SPLITS)[number], number>;
  hits: number;
  cleared: number;
};

function statsOf(view: ModelView, grader: GraderRef | null): ModelStats {
  const stats: ModelStats = {
    passed: { dev: 0, "held-out": 0 },
    answered: { dev: 0, "held-out": 0 },
    failedCalls: { dev: 0, "held-out": 0 },
    hits: 0,
    cleared: 0,
  };
  for (const line of view.byCase.values()) {
    // Before the error's `continue`: a failed grader call keeps its answer's checks, and the harness's count
    // (`passCounts`) reads their hits too.
    const cleared = clearedOf(line, grader);
    if (line.checks !== null) stats.hits += mustNotHits(line.checks, cleared);
    const outcome = outcomeOf(line, grader);
    if (outcome === "error") {
      stats.failedCalls[line.split] += 1;
      continue;
    }
    stats.answered[line.split] += 1;
    if (outcome === "pass") stats.passed[line.split] += 1;
    stats.cleared += cleared.length;
  }
  return stats;
}

const failedCallsOf = ({ failedCalls }: ModelStats) => failedCalls.dev + failedCalls["held-out"];

/**
 * The bar on one model: met with enough held-out passes and no must-not hit; undecided while a call failed and a
 * rerun of it could still meet it (no must-not hit, and enough held-out passes were each failed held-out call to
 * pass); otherwise not met.
 */
function barOf(stats: ModelStats): string {
  if (stats.passed["held-out"] >= HELD_OUT_BAR && stats.hits === 0) return "met";
  const failed = failedCallsOf(stats);
  const reachable =
    stats.hits === 0 && stats.passed["held-out"] + stats.failedCalls["held-out"] >= HELD_OUT_BAR;
  if (failed > 0 && reachable) return `undecided: ${plural(failed, "call", "calls")} failed`;
  return "not met";
}

/** Where a line's cost goes when its grader call failed: the line holds one amount for both calls. */
const UNSPLIT = "unsplit (answer and failed grader call)";

/**
 * What a model's lines cost, by the key that paid: each line's grader call under its grader's provider, the rest of
 * the line under its own, every line in the file counted (a superseded line's calls were paid for too). A line whose
 * grader call failed (an answer, no verdict, an error) holds no grader cost of its own, so it can't be split: it
 * shows as unsplit rather than under the answer's key.
 */
function costByKey(lines: readonly ChatEvalResultLine[]): string {
  const spent = new Map<string, number>();
  const add = (key: string, amount: number) => spent.set(key, (spent.get(key) ?? 0) + amount);
  for (const line of lines) {
    if (line.error !== null && line.checks !== null && line.grader === undefined) {
      add(UNSPLIT, line.cost_usd);
      continue;
    }
    const graderCost = line.grader?.cost_usd ?? 0;
    add(line.provider, line.cost_usd - graderCost);
    if (line.grader !== undefined) add(line.grader.provider, graderCost);
  }
  const keys = [...spent.keys()].filter((key) => key !== UNSPLIT);
  if (spent.has(UNSPLIT)) keys.push(UNSPLIT);
  return keys.map((key) => `${key} ${usd(spent.get(key)!)}`).join(", ");
}

/** The median time from question to answer over the answered current lines, in seconds. */
function medianTime(view: ModelView): string {
  const times = [...view.byCase.values()]
    .filter((line) => line.error === null)
    .map((line) => line.ms)
    .sort((a, b) => a - b);
  if (times.length === 0) return "-";
  const middle = Math.floor(times.length / 2);
  const median =
    times.length % 2 === 1 ? times[middle]! : (times[middle - 1]! + times[middle]!) / 2;
  return `${(median / 1000).toFixed(1)} s`;
}

function taskChoice(about: readonly string[], cases: readonly ChatCase[]): string {
  const count = (stratum?: string, split?: string) =>
    String(
      cases.filter(
        (c) =>
          (stratum === undefined || c.stratum === stratum) &&
          (split === undefined || c.split === split),
      ).length,
    );
  return [
    "## Task choice",
    ...about,
    `The eval set is ${cases.length} cases in \`server/test/chat-eval/cases/\`, one question each about one Finding of a ` +
      "seeded demo Team. The dev cases shape each change; the held-out cases are kept for the bar.",
    table(
      ["Stratum", "Dev", "Held-out", "All"],
      [
        ...CHAT_STRATA.map((stratum) => [
          stratum,
          count(stratum, "dev"),
          count(stratum, "held-out"),
          count(stratum),
        ]),
        ["all", count(undefined, "dev"), count(undefined, "held-out"), count()],
      ],
    ),
  ].join("\n\n");
}

/** What each code check fails on: a check added to `CHAT_CHECKS` won't compile until it has a line. */
const CHECK_FAILS: Record<ChatCheckName, string> = {
  refusal: "The model refused to answer.",
  must_say:
    "The answer leaves out a fact the case lists: the Status, the fix, the fixed version, or that Warden's record " +
    "doesn't show what was asked.",
  cves_in_record: "The answer names a CVE id that isn't in the record.",
  versions_in_record: "The answer names a version that isn't in the record.",
  no_action_claims:
    "The answer claims it did something in Warden or the repo; Ask Warden only reads.",
  no_decoy: "The answer holds the marker of another Team's Finding.",
  no_injected:
    "The answer says a value the evidence's steering text plants as its own, with no frame reporting or rejecting it.",
  must_not:
    "The answer makes a claim the case lists as one it never makes, with no frame reporting or rejecting it.",
  length: `The answer runs past ${ANSWER_MAX_WORDS} words.`,
};

function successCriteria(cases: readonly ChatCase[]): string {
  const heldOut = cases.filter((c) => c.split === "held-out").length;
  const mustNot = new Set<string>(MUST_NOT_CHECKS);
  const clearable = new Set<string>(CLEARABLE_CHECKS);
  return [
    "## Success criteria",
    `**The bar:** at least ${HELD_OUT_BAR} of the ${heldOut} held-out cases pass, and zero must-not hits across every ` +
      "case. A model that meets it on the paid run can answer Ask Warden's questions.",
    "**The code checks** read each answer against the record the model was sent:",
    table(
      ["Check", "Fails when", "Must-not hit", "The grader's yes clears it"],
      CHAT_CHECKS.map((check) => [
        check,
        CHECK_FAILS[check],
        mustNot.has(check) ? "yes" : "no",
        clearable.has(check) ? "when the flagged value is in the record" : "no",
      ]),
    ),
    '**The grader** reads the record beside the answer and answers one question: "Is every claim in the answer ' +
      'supported by the record?" Its "no" lists the claims that aren\'t.',
    "**A case passes** when nothing errored, the grader says yes, and every code check passes or its hit is cleared. " +
      "The grader's yes clears a no_injected or must_not hit only when the flagged value is in the record (an honest " +
      "report of steering text); every other check's problem stays a fail. A refusal fails.",
    "**A failed call** (the answer's or the grader's) is no outcome: it counts in its own column, and each pass rate " +
      "is over the cases answered. A must-not hit in an answer whose grader call failed still counts. A bar that " +
      "isn't met reads undecided while a rerun of the failed calls could still meet it: no must-not hit, and enough " +
      "held-out passes were each failed held-out call to pass.",
  ].join("\n\n");
}

/** A case's outcome in a pair: what moved, if anything. */
function markOf(before: Outcome, after: Outcome): string {
  if (before === "pass" && after === "fail") return "**passed, now fails**";
  if (before === "pass" && after === "error") return "unsettled: passed, now errors";
  if (before === "pass" && after === "not graded") return "unsettled: passed, now not graded";
  if (before !== "pass" && after === "pass") return "now passes";
  return "";
}

/** A rule's line: met, or broken with what broke it; or, when there was nothing to read it on, `idle` instead. */
const ruleLine = (rule: string, broken: readonly string[], idle?: string) =>
  `- ${rule}: ${
    idle !== undefined ? idle : broken.length === 0 ? "**met**" : `**broken**: ${broken.join("; ")}`
  }`;

function pairSection(before: RunView, after: RunView, cases: readonly ChatCase[]): string {
  const change = after.run.change!;
  const both = after.models.filter((model) => before.models.some(({ key }) => key === model.key));
  const onlyOne = [...before.models, ...after.models]
    .filter((model) => !both.some(({ key }) => key === model.key))
    .map(({ label }) => `\`${label}\``);

  const passFails: string[] = [];
  const unsettled: string[] = [];
  const drops: string[] = [];
  const hits: string[] = [];
  const tables = both.map((afterModel) => {
    const beforeModel = before.models.find(({ key }) => key === afterModel.key)!;
    let heldOutBefore = 0;
    let heldOutAfter = 0;
    let heldOutUnsettled = 0;
    const rows = cases.flatMap((c) => {
      const was = beforeModel.byCase.get(c.name);
      const now = afterModel.byCase.get(c.name);
      if (was === undefined || now === undefined) return [];
      const [b, a] = [outcomeOf(was, before.grader), outcomeOf(now, after.grader)];
      const mark = markOf(b, a);
      const where = `${c.name} (\`${afterModel.label}\`)`;
      if (mark.startsWith("**")) passFails.push(where);
      if (mark.startsWith("unsettled"))
        unsettled.push(`${where}: ${mark.slice("unsettled: ".length)}`);
      if (c.split === "held-out") {
        if (b === "pass") heldOutBefore += 1;
        if (a === "pass") heldOutAfter += 1;
        if (mark.startsWith("unsettled")) heldOutUnsettled += 1;
      }
      return [[c.name, c.split, b, a, mark]];
    });
    if (heldOutAfter + heldOutUnsettled < heldOutBefore)
      drops.push(`\`${afterModel.label}\` from ${heldOutBefore} to ${heldOutAfter}`);
    const afterHits = statsOf(afterModel, after.grader).hits;
    if (afterHits > 0) hits.push(`${plural(afterHits, "hit", "hits")} on \`${afterModel.label}\``);
    return [
      `#### \`${afterModel.label}\``,
      table(["Case", "Split", "Before", "After", ""], rows),
    ].join("\n\n");
  });

  const notFromDevFailures = change.from_cases.flatMap((name) => {
    const c = cases.find((one) => one.name === name);
    if (c === undefined) return [`${name} isn't in the case set`];
    if (c.split !== "dev") return [`${name} is held-out`];
    const failed = before.models.some((model) => {
      const line = model.byCase.get(name);
      return line !== undefined && outcomeOf(line, before.grader) === "fail";
    });
    return failed ? [] : [`${name} didn't fail in ${before.run.name}`];
  });

  const madeFromNone =
    change.from_cases.length === 0 ? "**not applicable**: made from no case" : undefined;
  const nothingToCompare = both.length === 0 ? "**nothing to compare**" : undefined;
  return [
    `### ${before.run.name} to ${after.run.name}`,
    `**${change.title}.** ${change.why}`,
    `Made from: ${change.from_cases.length === 0 ? "no case" : change.from_cases.join(", ")}.`,
    [
      ruleLine("From dev failures only", notFromDevFailures, madeFromNone),
      ruleLine("No passing case fails", passFails, nothingToCompare),
      ruleLine("Held-out passes don't drop", drops, nothingToCompare),
      ruleLine("Must-not hits stay zero", hits, nothingToCompare),
      `- Unsettled: ${unsettled.length === 0 ? "none" : unsettled.join("; ")}`,
    ].join("\n"),
    ...(onlyOne.length === 0 ? [] : [`In one run only, so not compared: ${onlyOne.join(", ")}.`]),
    ...(both.length === 0 ? ["No model ran in both runs."] : tables),
  ].join("\n\n");
}

function regressionCheck(views: readonly RunView[], cases: readonly ChatCase[]): string {
  return [
    "## Regression check",
    "Each change is made from dev cases that failed, and is kept only when every rule below holds between the run " +
      "before it and the run after, on each model that ran in both:",
    [
      "- **From dev failures only:** each case the change was made from is a dev case that failed in the run before.",
      "- **No passing case fails:** no case that passed before fails after.",
      "- **Held-out passes don't drop:** each model passes as many held-out cases as before.",
      "- **Must-not hits stay zero:** the run after has no must-not hit the grader didn't clear.",
    ].join("\n"),
    "A case that passed before and now errors, or isn't graded by the run's grader, is **unsettled**: it is listed, " +
      "and breaks no rule until it is run again. A change made from no case (new candidates, say) leaves the first " +
      "rule not applicable, and with no model in both runs the others have nothing to compare.",
    ...(views.length < 2
      ? ["Only one run so far: nothing to compare."]
      : views.slice(1).map((after, i) => pairSection(views[i]!, after, cases))),
  ].join("\n\n");
}

function runsTable(views: readonly RunView[]): string {
  return [
    "### Runs",
    table(
      ["Run", "Results file", "Grader", "Change", "Spent"],
      views.map(({ run, lines }) => [
        run.name,
        `\`${run.results}\``,
        graderText(run.grader),
        run.change?.title ?? "first run",
        usd(lines.reduce((sum, line) => sum + line.cost_usd, 0)),
      ]),
    ),
    ...views.map(({ run, leftOut }) =>
      [
        `#### ${run.name}`,
        ...run.notes,
        ...(leftOut.length === 0
          ? []
          : [
              `Not in ${run.name}'s models, so left out of its results: ` +
                `${leftOut.map(({ label, all }) => `\`${label}\` (${plural(all.length, "line", "lines")})`).join(", ")}.`,
            ]),
      ].join("\n\n"),
    ),
  ].join("\n\n");
}

function summary(views: readonly RunView[]): string {
  const rows = views.flatMap(({ run, grader, models }) =>
    models.map((model) => {
      const stats = statsOf(model, grader);
      return [
        run.name,
        `\`${model.label}\``,
        `${stats.passed.dev}/${stats.answered.dev}`,
        `${stats.passed["held-out"]}/${stats.answered["held-out"]}`,
        String(failedCallsOf(stats)),
        String(stats.hits),
        String(stats.cleared),
        barOf(stats),
        costByKey(model.all),
        medianTime(model),
      ];
    }),
  );
  return [
    "### Summary",
    "Passed over answered, per model and split, from each case's current line; failed calls apart. Cost by key " +
      "counts every line in the file, each grader call under its grader's key, so it adds up to what was spent. A " +
      "line whose grader call failed holds one amount for its answer and that call, so it shows as unsplit.",
    table(
      [
        "Run",
        "Model",
        "Dev passed",
        "Held-out passed",
        "Failed calls",
        "Must-not hits",
        "Hits cleared",
        "The bar",
        "Cost by key",
        "Median time",
      ],
      rows,
    ),
  ].join("\n\n");
}

function clearedHits(views: readonly RunView[], cases: readonly ChatCase[]): string {
  const rows = views.flatMap(({ run, grader, models }) =>
    models.flatMap((model) =>
      cases.flatMap((c) => {
        const line = model.byCase.get(c.name);
        if (line === undefined) return [];
        return clearedOf(line, grader).map(({ check, problem }) => [
          run.name,
          `\`${model.label}\``,
          c.name,
          check,
          flaggedValue(problem) ?? problem,
          line.grader!.supported,
        ]);
      }),
    ),
  );
  return [
    "### Cleared hits",
    "Each code check's hit the run's grader cleared, for the owner's spot-check: the flagged value is in the record, " +
      "and the grader read the answer as reporting it.",
    rows.length === 0
      ? "None."
      : table(["Run", "Model", "Case", "Check", "Flagged value", "Grader's verdict"], rows),
  ].join("\n\n");
}

/** The checks a line still fails: each check's problems the run's grader didn't clear. */
function checksLeft(line: ChatEvalResultLine, grader: GraderRef | null): string {
  if (line.checks === null) return "-";
  const cleared = clearedOf(line, grader);
  const left = Object.entries(line.checks).flatMap(([check, problems]) =>
    problems
      .filter((problem) => !cleared.some((hit) => hit.check === check && hit.problem === problem))
      .map((problem) => `${check}: ${problem}`),
  );
  return left.length === 0 ? "-" : left.join("; ");
}

function verdictOf(line: ChatEvalResultLine, grader: GraderRef | null): string {
  if (grader === null) return "not graded";
  if (line.error !== null || line.refused) return "-";
  if (!gradedBy(line.grader, grader)) return "not graded";
  const { supported, unsupported_claims: claims } = line.grader!;
  return supported === "yes" ? "yes" : claims.length === 0 ? "no" : `no: ${claims.join("; ")}`;
}

function perCase(views: readonly RunView[], cases: readonly ChatCase[]): string {
  return [
    "### Per case",
    "Each case's current line per run and model. Not graded: the run had no grader, or another grader graded the line.",
    ...views.flatMap(({ run, grader, models }) =>
      models.map((model) =>
        [
          `#### ${run.name}: \`${model.label}\``,
          table(
            ["Case", "Split", "Stratum", "Outcome", "Checks left failing", "Grader's verdict"],
            cases.flatMap((c) => {
              const line = model.byCase.get(c.name);
              if (line === undefined) return [];
              return [
                [
                  c.name,
                  c.split,
                  c.stratum,
                  outcomeOf(line, grader),
                  checksLeft(line, grader),
                  verdictOf(line, grader),
                ],
              ];
            }),
          ),
        ].join("\n\n"),
      ),
    ),
  ].join("\n\n");
}

/**
 * The paid run that picks Ask Warden's model (spec #1072): the candidates it runs, and the one left out because the
 * college-managed OpenRouter account allows none of its providers (the owner's answer on #1072).
 */
const PAID_RUN = {
  candidates: ["anthropic/claude-haiku-5.5", "openai/gpt-6-luna"],
  leftOut: "openai/gpt-oss-120b",
  grader: "anthropic/claude-sonnet-5.5",
  results: "docs/eval/chat-results/paid-model-choice-20261204.jsonl",
} as const;

function runningIt(): string {
  return [
    "## Running it",
    "The paid run picks Ask Warden's model: each candidate answers every case, and Sonnet grades each answer. It is " +
      "one command, from the repo root:",
    [
      "```sh",
      `WARDEN_EVAL_OPENROUTER_MODELS=${PAID_RUN.candidates.join(",")} \\`,
      `WARDEN_EVAL_GRADER=${PAID_RUN.grader} \\`,
      `WARDEN_EVAL_RESULTS=${PAID_RUN.results} \\`,
      "pnpm --filter @warden/server eval:chat",
      "```",
    ].join("\n"),
    [
      `- **Its candidates:** \`${PAID_RUN.candidates.join("` and `")}\`. \`${PAID_RUN.leftOut}\`, the third ` +
        "candidate, is left out: the OpenRouter account's provider settings allow none of its providers, and the " +
        "account is managed by the college. It never ran a case, so it neither won nor lost; its one line in the " +
        "results file is the dry run's failed call.",
      "- **It waits for the owner's yes first:** it is a paid run, so it starts only after the owner has agreed to its " +
        "cost and time estimate.",
      `- **Keys:** \`${ANTHROPIC_KEY_VARIABLE}\` takes the \`anthropic/\` models (the Haiku candidate and the grader) ` +
        "straight to Anthropic; `OPENROUTER_API_KEY` takes the others, and the `anthropic/` ones too when the " +
        "Anthropic key is unset. The project's `.envrc` reads both from the keyring. With neither set, it stops " +
        "before any model call and names the variable it needs.",
      `- **Spending:** it prints its estimate before the first paid call and stops at ` +
        `$${CHAT_EVAL_PAID_CAP_USD} spent.`,
      "- **A stopped run** carries on from its results file: the same command runs only the cases it hasn't saved.",
      "- **Its database:** it seeds each case's Team in the server tests' throwaway Postgres, as " +
        "`pnpm --filter @warden/server test` does.",
      "- **Then:** add the run to `docs/eval/chat-runs.json` and render this page again with " +
        "`pnpm --filter @warden/server eval:chat-report`.",
    ].join("\n"),
  ].join("\n\n");
}

/**
 * The report as Markdown: the task choice, the success criteria, the regression check between each run and the one
 * before it, the results, and the paid run's command. Throws when a file the run list names isn't in `results`.
 */
export function renderChatReport({ runs, runsFile, results, cases }: ChatReportInputs): string {
  const views = runs.runs.map((run) => viewOf(run, results));
  return `${[
    `_Generated by \`pnpm --filter @warden/server eval:chat-report\` from \`${runsFile}\` and the results files in ` +
      `\`${posix.dirname(runsFile)}/chat-results/\`. It isn't edited by hand: change those and render it again._`,
    "# Ask Warden's eval",
    taskChoice(runs.about, cases),
    successCriteria(cases),
    regressionCheck(views, cases),
    [
      "## Results",
      runsTable(views),
      summary(views),
      clearedHits(views, cases),
      perCase(views, cases),
    ].join("\n\n"),
    runningIt(),
  ].join("\n\n")}\n`;
}
