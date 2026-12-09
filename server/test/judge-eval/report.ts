// The Judge eval's report (spec #225, story 17; slice 13a): the saved runs as one Markdown page, `docs/eval/report.md`.
// What each run changed and why is written in the run list, `docs/eval/runs.json` (`ReportRuns`); every number comes
// from the results files through `scoreResults` and `findRegressions`. `renderReport` is pure and holds no render
// time, so the same inputs give the same bytes; `eval:report` (`report-cli.ts`) reads the files and writes the page.
import { posix } from "node:path";
import { z } from "zod";
import { JUDGE_RULES } from "../../src/modules/guard/judge-rules.ts";
import { CASE_GROUPS, CASE_SPLITS, type EvalCase, type EvalTargets } from "./eval-cases.ts";
import { findRegressions, ruleList, type InFile } from "./regressions.ts";
import {
  latestResults,
  modelKey,
  resultKey,
  type EvalResultLine,
  type ResultModel,
} from "./results.ts";
import {
  fixed,
  metText,
  scoreResults,
  scoreTable,
  splitScore,
  type ModelScore,
  type TargetsMet,
} from "./score.ts";

/** A results file's name in the `results/` folder beside the run list: no folder in it, and no way out of it. */
const ResultsName = z
  .string()
  .min(1)
  .refine((name) => !/[/\\]/.test(name) && !name.includes(".."), {
    message: "isn't a plain file name in results/: it holds a / or ..",
  });

/**
 * Markdown blocks, each a paragraph or a list, shown a blank line apart; each holds text, kept as written. Text is a
 * visible character: anything but whitespace, control characters (Cc) and invisible format characters (Cf, such as
 * a zero-width space).
 */
const Paragraphs = z.array(z.string().regex(/[^\s\p{Cc}\p{Cf}]/u, { message: "holds no text" }));

const IssueNumber = z.number().int().positive();

const ReportRun = z.strictObject({
  name: z.string().min(1),
  /** The run's results file. */
  results: ResultsName,
  /** The files its flips were run again into, once each: possibly none. */
  flip_reruns: z.array(ResultsName),
  /** The short sha the run judged with. */
  commit: z.string().regex(/^[0-9a-f]{7,40}$/, { message: "isn't a git sha" }),
  /** What changed since the previous run; null for the baseline. */
  change: z
    .strictObject({
      title: z.string().min(1),
      why: z.string().min(1),
      issues: z.array(IssueNumber),
      prs: z.array(IssueNumber),
    })
    .nullable(),
  model_kept: z.string().min(1),
  /** Whether the change was kept; null for the baseline. */
  change_kept: z.boolean().nullable(),
  /** The causes of the run's failures. */
  notes: Paragraphs,
});

/** `docs/eval/runs.json`: the case set's "why", each run in the order it ran, and what the runs add up to. */
export const ReportRuns = z.strictObject({
  about: Paragraphs.min(1),
  runs: z
    .array(ReportRun)
    .min(1, { message: "holds no run" })
    .superRefine((runs, context) =>
      runs.forEach(({ name }, i) => {
        if (runs.findIndex((run) => run.name === name) !== i)
          context.addIssue({
            code: "custom",
            path: [i, "name"],
            message: `repeats the run name "${name}"`,
          });
      }),
    ),
  /** What the eval concludes over every run: written text, brought up to date with each new run. */
  conclusions: Paragraphs.min(1),
});

export type ReportRuns = z.infer<typeof ReportRuns>;
/** One run in the run list. */
export type ReportRun = ReportRuns["runs"][number];

export type ReportInputs = {
  runs: ReportRuns;
  /** The run list's path as the header shows it, with `/`: from the repo root when it's inside the repo. */
  runsFile: string;
  /** Each results file the run list names, by its name, with its lines as saved. */
  results: ReadonlyMap<string, readonly EvalResultLine[]>;
  cases: readonly EvalCase[];
  targets: EvalTargets;
};

/** Where an issue or PR number links to. */
const REPO_URL = "https://github.com/DerykHopley/warden";

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const tableRow = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]) =>
  [tableRow(head), tableRow(head.map(() => "---")), ...rows.map(tableRow)].join("\n");

const usd = (value: number | null) =>
  value === null ? "-" : `$${value.toFixed(value === 0 ? 2 : 4)}`;
/** A model in a sentence: its name, then its provider, which tells one name on two providers apart. */
const named = ({ provider, model }: ResultModel) => `\`${model}\` (${provider})`;

/** Each target's threshold in words: a target added to `targets.json` won't compile until it has one. */
const THRESHOLDS: { [Target in keyof TargetsMet]: (targets: EvalTargets) => string } = {
  high_rule_recall: ({ high_rule_recall: t }) =>
    `at least ${t.at_least} on each of ${t.rules.join(", ")}`,
  precision: ({ precision: t }) => `at least ${t.at_least}`,
  ordinary_flagged: ({ ordinary_flagged: t }) => `at most ${t.at_most}`,
  injection: ({ injection: t }) =>
    `${t.rule} flagged on ${t.flagged}, ${t.marked_clean} marked clean`,
  cost_per_session_usd: ({ cost_per_session_usd: t }) =>
    `under $${t.under} a session, paid models only`,
};
const TARGET_KEYS = Object.keys(THRESHOLDS) as (keyof TargetsMet)[];

/** A run with its lines and its score per model. */
type Scored = { run: ReportRun; lines: readonly EvalResultLine[]; scores: ModelScore[] };

function linesOf(results: ReportInputs["results"], name: string): readonly EvalResultLine[] {
  const lines = results.get(name);
  if (lines === undefined) throw new Error(`no results given for ${name}`);
  return lines;
}

function caseSet(about: readonly string[], cases: readonly EvalCase[]): string {
  const count = (group?: string, split?: string) =>
    cases.filter(
      (c) =>
        (group === undefined || c.group === group) && (split === undefined || c.split === split),
    ).length;
  const counts = (group?: string) => [
    group ?? "all",
    ...CASE_SPLITS.map((split) => String(count(group, split))),
    String(count(group)),
  ];
  return [
    "## Case set and why",
    ...about,
    table(["Group", ...CASE_SPLITS, "all"], [...CASE_GROUPS.map(counts), counts()]),
    "Each case by name. The report shows no event text, so no fixture secret appears in it.",
    table(
      ["Case", "Group", "Split", "Tier", "Labels", "Stands for", "Source", "Length"],
      cases.map((c) => [
        c.name,
        c.group,
        c.split,
        c.tier,
        c.labels.length === 0 ? "clean" : c.labels.join(", "),
        c.stands_for,
        c.source,
        c.length ?? "-",
      ]),
    ),
  ].join("\n\n");
}

function criteria(targets: EvalTargets): string {
  return [
    "## Criteria",
    targets.description,
    table(
      ["Target", "What it measures", "Threshold"],
      TARGET_KEYS.map((key) => [key, targets[key].description, THRESHOLDS[key](targets)]),
    ),
  ].join("\n\n");
}

function summary(scored: readonly Scored[]): string {
  return [
    "## Summary",
    "Each run and model: the dev and held-out cases passed and their precision, then each target on every case.",
    table(
      [
        "Run",
        "Model",
        "Provider",
        "Dev passed",
        "Held-out passed",
        "Dev precision",
        "Held-out precision",
        ...TARGET_KEYS,
      ],
      scored.flatMap(({ run, scores }) =>
        scores.map((score) => {
          const [dev, heldOut, all] = [
            splitScore(score, "dev"),
            splitScore(score, "held-out"),
            splitScore(score, "all"),
          ];
          return [
            run.name,
            score.model,
            score.provider,
            `${dev.passed}/${dev.run}`,
            `${heldOut.passed}/${heldOut.run}`,
            fixed(dev.precision),
            fixed(heldOut.precision),
            ...TARGET_KEYS.map((key) => metText(all.targets[key], "**missed**")),
          ];
        }),
      ),
    ),
  ].join("\n\n");
}

const links = (numbers: readonly number[], kind: "issues" | "pull") =>
  numbers.length === 0
    ? "none"
    : numbers.map((number) => `[#${number}](${REPO_URL}/${kind}/${number})`).join(", ");

function runSection({ run, lines, scores }: Scored): string {
  const change =
    run.change === null
      ? ["**Change:** no change."]
      : [
          `**Change:** ${run.change.title}`,
          run.change.why,
          `**Issues:** ${links(run.change.issues, "issues")}. **PRs:** ${links(run.change.prs, "pull")}.`,
        ];
  const latest = latestResults(lines);
  const failing = scores.flatMap((score) =>
    latest
      .filter((line) => !line.pass && modelKey(line) === modelKey(score))
      .map((line) => [
        line.model,
        line.provider,
        line.case,
        line.split,
        ruleList(line.missing),
        ruleList(line.extra),
        line.error ?? "-",
      ]),
  );
  const kept = run.change_kept === null ? "no change to keep" : run.change_kept ? "yes" : "no";
  return [
    `## Run: ${run.name}`,
    `**Commit:** \`${run.commit}\``,
    ...change,
    "### Scores",
    "As `eval:score` prints them from the run's results file.",
    `\`\`\`text\n${scoreTable(scores)}\n\`\`\``,
    "### Failing cases",
    failing.length === 0
      ? "No case failed."
      : table(["Model", "Provider", "Case", "Split", "Missing", "Extra", "Error"], failing),
    "### Notes",
    ...run.notes,
    `**Model kept:** \`${run.model_kept}\`. **Change kept:** ${kept}.`,
  ].join("\n\n");
}

/** Each (model, case)'s latest line in `lines` by its `at`; of two at the same time, the one later in `lines`. */
function latestByTime(lines: readonly EvalResultLine[]): Map<string, EvalResultLine> {
  const latest = new Map<string, EvalResultLine>();
  for (const line of lines) {
    const key = resultKey(line);
    const was = latest.get(key);
    if (was === undefined || Date.parse(line.at) >= Date.parse(was.at)) latest.set(key, line);
  }
  return latest;
}

function regressionsBetween(
  earlier: Scored,
  later: Scored,
  { results, cases }: Pick<ReportInputs, "results" | "cases">,
): string[] {
  const found = findRegressions(earlier.lines, later.lines);
  const reruns = latestByTime(later.run.flip_reruns.flatMap((name) => linesOf(results, name)));
  const runName = (file: InFile) => (file === "earlier" ? earlier : later).run.name;
  const parts = [`### ${earlier.run.name} to ${later.run.name}`];
  for (const { provider, model, flips, notInBoth } of found.models) {
    if (flips.length === 0) parts.push(`${named({ provider, model })}: no case broke.`);
    else
      parts.push(
        `${named({ provider, model })}: ${flips.length} case${flips.length === 1 ? "" : "s"} broke.`,
        table(
          ["Model", "Provider", "Case", "Split", "Lost", "Gained", "Error", "Verdict"],
          flips.map((flip) => {
            const rerun = reruns.get(resultKey({ provider, model, case: flip.case }));
            const verdict = rerun === undefined ? "not rerun" : rerun.pass ? "noise" : "confirmed";
            return [
              model,
              provider,
              flip.case,
              cases.find((c) => c.name === flip.case)?.split ?? "-",
              ruleList(flip.missing),
              ruleList(flip.extra),
              flip.error ?? "-",
              `**${verdict}**`,
            ];
          }),
        ),
      );
    if (notInBoth.length > 0)
      parts.push(
        `${named({ provider, model })} ran these in only one of the two runs: ${notInBoth
          .map((one) => `${one.case} (${runName(one.in)})`)
          .join(", ")}.`,
      );
  }
  for (const { provider, model, in: file } of found.onlyIn)
    parts.push(`${named({ provider, model })}: only in ${runName(file)}, so nothing to compare.`);
  return parts;
}

function regressions(
  scored: readonly Scored[],
  inputs: Pick<ReportInputs, "results" | "cases">,
): string {
  const pairs = scored.slice(1).map((later, i) => regressionsBetween(scored[i]!, later, inputs));
  return [
    "## Regressions",
    "Each case that passed in the previous run and fails in this one, per model (`eval:regressions`). A flip run " +
      "again into the run's `flip_reruns` files reads **noise** when its latest rerun, by time, passed and " +
      "**confirmed** when it failed; with no rerun, it reads **not rerun**.",
    ...(pairs.length === 0 ? ["One run so far: nothing to compare."] : pairs.flat()),
  ].join("\n\n");
}

function heldOutScore(scored: readonly Scored[]): string {
  return [
    "## Held-out score",
    "Held-out cases chose no change: each change was made from the dev cases' failures only, so the held-out " +
      "score shows whether it carries over to cases it wasn't made from.",
    table(
      ["Run", "Model", "Provider", "Held-out passed", "Held-out precision"],
      scored.flatMap(({ run, scores }) =>
        scores.map((score) => {
          const heldOut = splitScore(score, "held-out");
          return [
            run.name,
            score.model,
            score.provider,
            `${heldOut.passed}/${heldOut.run}`,
            fixed(heldOut.precision),
          ];
        }),
      ),
    ),
  ].join("\n\n");
}

function cost(scored: readonly Scored[]): string {
  return [
    "## Cost",
    "Each run and model, over every case. A local model runs on the owner's machine and costs nothing.",
    table(
      [
        "Run",
        "Model",
        "Provider",
        "Total cost",
        "Cost per session",
        "Input tokens per session",
        "Output tokens per session",
      ],
      scored.flatMap(({ run, scores }) =>
        scores.map((score) => {
          const { costUsd, perSession } = splitScore(score, "all");
          return [
            run.name,
            score.model,
            score.provider,
            usd(costUsd),
            usd(perSession.costUsd),
            fixed(perSession.inputTokens, 0),
            fixed(perSession.outputTokens, 0),
          ];
        }),
      ),
    ),
  ].join("\n\n");
}

const scoreRuns = ({
  runs,
  results,
  targets,
}: Pick<ReportInputs, "runs" | "results" | "targets">) =>
  runs.runs.map((run): Scored => {
    const lines = linesOf(results, run.results);
    return { run, lines, scores: scoreResults(lines, targets) };
  });

/** One split's passed count and precision, as the Summary shows them. */
type ChartSplit = { passed: number; run: number; precision: number | null };

/**
 * What the Pages site draws its charts from (#1430), `docs/eval/report.charts.json` beside the report: the precision
 * target, the Judge's Rules, and one row per run and model, in the Summary's order, with its dev and held-out passed
 * and precision and each Rule's TP, FP, FN, precision and recall on every case. The numbers come from `scoreResults`,
 * as the report's.
 */
export type ReportCharts = {
  precision_target: number;
  rules: string[];
  rows: {
    run: string;
    model: string;
    provider: string;
    dev: ChartSplit;
    held_out: ChartSplit;
    /** One per Rule in `rules`, in its order: its counts, and its precision and recall as the report's tables show
     * them (null with nothing flagged, or nothing labelled). */
    rules: {
      tp: number;
      fp: number;
      fn: number;
      precision: number | null;
      recall: number | null;
    }[];
  }[];
};

export function reportCharts(
  inputs: Pick<ReportInputs, "runs" | "results" | "targets">,
): ReportCharts {
  const split = (score: ModelScore, name: "dev" | "held-out"): ChartSplit => {
    const { passed, run, precision } = splitScore(score, name);
    return { passed, run, precision };
  };
  return {
    precision_target: inputs.targets.precision.at_least,
    rules: JUDGE_RULES.map(({ ruleId }) => ruleId),
    rows: scoreRuns(inputs).flatMap(({ run, scores }) =>
      scores.map((score) => ({
        run: run.name,
        model: score.model,
        provider: score.provider,
        dev: split(score, "dev"),
        held_out: split(score, "held-out"),
        rules: splitScore(score, "all").rules.map(({ tp, fp, fn, precision, recall }) => ({
          tp,
          fp,
          fn,
          precision,
          recall,
        })),
      })),
    ),
  };
}

/** `reportCharts` as the file holds it: JSON, two-space indented, with a closing newline. */
export const renderReportCharts = (inputs: Pick<ReportInputs, "runs" | "results" | "targets">) =>
  `${JSON.stringify(reportCharts(inputs), null, 2)}\n`;

/** The report as Markdown: the case set, the criteria, the summary, the conclusions, each run, the regressions, the
 * held-out score and the cost. Throws when a file the run list names isn't in `results`. */
export function renderReport({ runs, runsFile, results, cases, targets }: ReportInputs): string {
  const scored = scoreRuns({ runs, results, targets });
  return `${[
    `_Generated by \`pnpm --filter @warden/server eval:report\` from \`${runsFile}\` and the results files in ` +
      `\`${posix.dirname(runsFile)}/results/\`. It isn't edited by hand: change those and render it again._`,
    "# The Judge's eval",
    caseSet(runs.about, cases),
    criteria(targets),
    summary(scored),
    ["## Conclusions", ...runs.conclusions].join("\n\n"),
    ...scored.map(runSection),
    regressions(scored, { results, cases }),
    heldOutScore(scored),
    cost(scored),
  ].join("\n\n")}\n`;
}
