// Writes Ask Warden's eval report (spec #1072, slice 1c-ii-a, #1092) from the run list and the results files it names,
// with no database and no model: `pnpm --filter @warden/server eval:chat-report`, which writes
// `docs/eval/chat-report.md` from `docs/eval/chat-runs.json`, or `eval:chat-report -- <chat-runs.json> <report.md>`,
// and the Pages site's chart data beside it (`chat-report.charts.json`, #1430).
// The results files sit in `chat-results/` beside the run list, and the hand labels in `chat-hand-labels.json` beside
// it (#1110; none when it's missing). Anything wrong in the inputs exits 2, naming it, and writes nothing: so does a
// report path that is one of the files it reads (by any name) or lies inside `chat-results/`, an empty results file, a
// line whose case isn't in the case set or whose split or stratum isn't its case's, a model the run covers missing a
// case (a run's `models` names those it covers; with none named, it covers every model in its file), a case the run
// predates (its `predates`, the cases that joined the set after it) that isn't in the set or that a model it covers
// has a line for, and a hand label with no line its run's grader graded.
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { firstIssue } from "../judge-eval/eval-cases.ts";
import { chartsFileFor, cliArgs, isMain, leavesFolder, sameFile } from "../judge-eval/cli.ts";
import { CHAT_CASES_DIR, loadChatCases, type ChatCase } from "./cases.ts";
import {
  ChatHandLabels,
  ChatReportRuns,
  handLabelProblem,
  modelLabel,
  renderChatReport,
  renderChatReportCharts,
  runCovers,
  type ChatReportInputs,
  type ChatReportRun,
} from "./report.ts";
import { readChatResults, type ChatEvalResultLine } from "./results.ts";

const REPO_DIR = fileURLToPath(new URL("../../../", import.meta.url));
/** The committed run list, and the report rendered from it. */
export const CHAT_RUNS_FILE = join(REPO_DIR, "docs/eval/chat-runs.json");
export const CHAT_REPORT_FILE = join(REPO_DIR, "docs/eval/chat-report.md");
/** The committed report's chart data, which the Pages site draws its case grid from (#1430). */
export const CHAT_CHARTS_FILE = chartsFileFor(CHAT_REPORT_FILE);

const USAGE =
  "usage: pnpm --filter @warden/server eval:chat-report [-- <chat-runs.json> <report.md>]";

/** `runsFile`'s path as the report's header shows it: from the repo root, with `/`, when it's inside the repo. */
function shownPath(runsFile: string): string {
  const resolved = resolve(runsFile);
  const inRepo = relative(REPO_DIR, resolved);
  return inRepo === "" || leavesFolder(inRepo) ? resolved : inRepo.split(sep).join("/");
}

/** What's wrong with `line` against its case in the case set (`c`), or null: a case that isn't there, or a split or
 * stratum the case doesn't have. */
function caseMismatch(line: ChatEvalResultLine, c: ChatCase | undefined): string | null {
  if (c === undefined) return "isn't in the case set";
  if (line.split !== c.split) return `has split ${line.split}, not the case set's ${c.split}`;
  if (line.stratum !== c.stratum)
    return `has stratum ${line.stratum}, not the case set's ${c.stratum}`;
  return null;
}

/**
 * What's wrong with what a model `run` covers holds in `lines`, as a message, or null: a line for a case the run
 * predates, or else the first case in the case set's order, of those it doesn't predate (#1172 review), that a model
 * has no line for. The models are those the run list names for it, or each model with a line when it names none. A
 * run that stopped partway has no line for its last cases, and is refused here unless its run list says it predates
 * them.
 */
function missingCase(
  run: ChatReportRun,
  lines: readonly ChatEvalResultLine[],
  allCases: readonly ChatCase[],
): string | null {
  const predates = new Set(run.predates ?? []);
  const cases = allCases.filter((c) => !predates.has(c.name));
  const byModel = new Map<string, Set<string>>(
    (run.models ?? []).map((label) => [label, new Set<string>()]),
  );
  for (const line of lines) {
    const label = modelLabel(line);
    if (!runCovers(run, label)) continue;
    if (predates.has(line.case))
      return `the run ${run.name} predates case "${line.case}", but ${label} has a line for it`;
    const held = byModel.get(label) ?? new Set<string>();
    held.add(line.case);
    byModel.set(label, held);
  }
  for (const [model, has] of byModel) {
    const missing = cases.find((c) => !has.has(c.name));
    if (missing !== undefined) return `${model} has no line for case "${missing.name}"`;
  }
  return null;
}

/**
 * The run list at `runsFile`, each results file it names (from `chat-results/` beside it) and the cases, with every
 * file read for them (`files`): the run list, the results files and the case files. Throws naming the file and what's
 * wrong in it.
 */
export function readChatReportInputs(runsFile: string): {
  inputs: ChatReportInputs;
  files: string[];
} {
  if (!existsSync(runsFile)) throw new Error(`no run list at ${runsFile}`);
  let text: string;
  try {
    text = readFileSync(runsFile, "utf8");
  } catch (error) {
    throw new Error(`can't read the run list ${runsFile}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${runsFile} isn't JSON`);
  }
  const parsed = ChatReportRuns.safeParse(value);
  if (!parsed.success) throw new Error(`${runsFile}: ${firstIssue(parsed.error)}`);
  const runs = parsed.data;
  const cases = loadChatCases();
  const byName = new Map(cases.map((c) => [c.name, c]));
  for (const run of runs.runs) {
    const stray = run.predates?.find((name) => !byName.has(name));
    if (stray !== undefined)
      throw new Error(
        `${runsFile}: the run ${run.name} predates "${stray}", which isn't in the case set`,
      );
  }
  const caseFiles = readdirSync(CHAT_CASES_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => join(CHAT_CASES_DIR, file));
  const files = [runsFile, ...caseFiles];
  const results = new Map<string, readonly ChatEvalResultLine[]>();
  for (const run of runs.runs) {
    const file = join(dirname(runsFile), "chat-results", run.results);
    let lines = results.get(run.results);
    if (lines === undefined) {
      files.push(file);
      lines = readChatResults(file);
      if (lines.length === 0) throw new Error(`${file} holds no results`);
      for (const line of lines) {
        const mismatch = caseMismatch(line, byName.get(line.case));
        if (mismatch !== null) throw new Error(`${file}: case "${line.case}" ${mismatch}`);
      }
      results.set(run.results, lines);
    }
    const missing = missingCase(run, lines, cases);
    if (missing !== null) throw new Error(`${file}: ${missing}`);
  }
  const labelsFile = join(dirname(runsFile), HAND_LABELS_NAME);
  files.push(labelsFile);
  const inputs: ChatReportInputs = {
    runs,
    runsFile: shownPath(runsFile),
    results,
    cases,
    handLabels: readHandLabels(labelsFile),
  };
  const problem = handLabelProblem(inputs);
  if (problem !== null) throw new Error(`${labelsFile}: ${problem}`);
  return { inputs, files };
}

/** The hand labels' file, beside the run list (#1110). */
const HAND_LABELS_NAME = "chat-hand-labels.json";

/** The hand labels in `file`, or none when it's missing. Throws naming the file when it isn't `ChatHandLabels`. */
function readHandLabels(file: string): ChatHandLabels {
  if (!existsSync(file)) return { labels: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`can't read the hand labels ${file}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${file} isn't JSON`);
  }
  const parsed = ChatHandLabels.safeParse(value);
  if (!parsed.success) throw new Error(`${file}: ${firstIssue(parsed.error)}`);
  return parsed.data;
}

/** Links followed before giving up on a chain of dangling links, as the kernel gives up with ELOOP. */
const MAX_LINKS = 40;

/**
 * The file a write to `path` would land on, with every link resolved: the whole path's when it exists, the target of
 * a dangling link (followed on), or else its folder's, as far as that folder exists. `writeFileSync` follows a link,
 * so a link anywhere on the path, or the path itself as a link, lands on its target.
 */
function writeTarget(path: string, links = 0): string {
  if (existsSync(path)) return realpathSync(path);
  let link = false;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch {
    // Nothing at the path: the write makes it, in its folder.
  }
  if (link && links < MAX_LINKS)
    return writeTarget(resolve(dirname(path), readlinkSync(path)), links + 1);
  const folder = dirname(path);
  return existsSync(folder) ? join(realpathSync(folder), basename(path)) : path;
}

/**
 * Whether `target` (a `writeTarget`) lies inside the `chat-results/` folder beside `runsFile` (#1110): a report
 * written there would sit among the raw results it's rendered from, or overwrite one no run names yet.
 */
function insideResults(target: string, runsFile: string): boolean {
  const folder = join(dirname(runsFile), "chat-results");
  const from = existsSync(folder) ? realpathSync(folder) : folder;
  const inside = relative(from, target);
  return inside !== "" && !leavesFolder(inside);
}

function main(argv: readonly string[]): number {
  const args = cliArgs(argv);
  if (args.length !== 0 && args.length !== 2) {
    console.error(USAGE);
    return 2;
  }
  // `pnpm --filter` runs this in server/: a relative path is taken from where pnpm was run.
  const from = process.env.INIT_CWD ?? process.cwd();
  const [runsFile, reportFile] =
    args.length === 0
      ? [CHAT_RUNS_FILE, CHAT_REPORT_FILE]
      : args.map((given) => resolve(from, given));
  try {
    const { inputs, files } = readChatReportInputs(runsFile!);
    // By the file a write lands on, not its spelling: a symlink (dangling or not) or a hard link to an input is that
    // input. A missing hand-labels file is an input too: the next render would read the report as its labels.
    const outputs = [reportFile!, chartsFileFor(reportFile!)];
    for (const output of outputs) {
      const target = writeTarget(output);
      if (files.some((file) => sameFile(output, file) || target === writeTarget(file)))
        throw new Error(`${output} is one of eval:chat-report's inputs`);
      if (insideResults(target, runsFile!))
        throw new Error(`${output} is inside chat-results/, which holds the raw results`);
    }
    const written = [renderChatReport(inputs), renderChatReportCharts(inputs)];
    outputs.forEach((output, i) => {
      writeFileSync(output, written[i]!);
      console.log(`wrote ${output}`);
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
