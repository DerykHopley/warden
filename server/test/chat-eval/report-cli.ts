// Writes Ask Warden's eval report (spec #1072, slice 1c-ii-a, #1092) from the run list and the results files it names,
// with no database and no model: `pnpm --filter @warden/server eval:chat-report`, which writes
// `docs/eval/chat-report.md` from `docs/eval/chat-runs.json`, or `eval:chat-report -- <chat-runs.json> <report.md>`.
// The results files sit in `chat-results/` beside the run list. Anything wrong in the inputs exits 2, naming it, and
// writes nothing: so does a report path that is one of the files it reads (by any name), an empty results file, a
// line whose case isn't in the case set or whose split or stratum isn't its case's, and a model missing a case.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { firstIssue } from "../judge-eval/eval-cases.ts";
import { cliArgs, isMain, sameFile } from "../judge-eval/cli.ts";
import { CHAT_CASES_DIR, loadChatCases, type ChatCase } from "./cases.ts";
import { ChatReportRuns, renderChatReport, type ChatReportInputs } from "./report.ts";
import { kindOf, readChatResults, type ChatEvalResultLine } from "./results.ts";

const REPO_DIR = fileURLToPath(new URL("../../../", import.meta.url));
/** The committed run list, and the report rendered from it. */
export const CHAT_RUNS_FILE = join(REPO_DIR, "docs/eval/chat-runs.json");
export const CHAT_REPORT_FILE = join(REPO_DIR, "docs/eval/chat-report.md");

const USAGE =
  "usage: pnpm --filter @warden/server eval:chat-report [-- <chat-runs.json> <report.md>]";

/** `runsFile`'s path as the report's header shows it: from the repo root, with `/`, when it's inside the repo. */
function shownPath(runsFile: string): string {
  const resolved = resolve(runsFile);
  const inRepo = relative(REPO_DIR, resolved);
  return inRepo === "" || inRepo.startsWith("..") || isAbsolute(inRepo)
    ? resolved
    : inRepo.split(sep).join("/");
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

/** The first case in the case set's order that a model with a line in `lines` has no line for, as a message. */
function missingCase(
  lines: readonly ChatEvalResultLine[],
  cases: readonly ChatCase[],
): string | null {
  const byModel = new Map<string, { model: string; cases: Set<string> }>();
  for (const line of lines) {
    const key = JSON.stringify([kindOf(line.provider), line.model]);
    const held = byModel.get(key) ?? { model: line.model, cases: new Set<string>() };
    held.cases.add(line.case);
    byModel.set(key, held);
  }
  for (const { model, cases: has } of byModel.values()) {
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
  const caseFiles = readdirSync(CHAT_CASES_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => join(CHAT_CASES_DIR, file));
  const files = [runsFile, ...caseFiles];
  const results = new Map<string, readonly ChatEvalResultLine[]>();
  for (const { results: name } of runs.runs) {
    if (results.has(name)) continue;
    const file = join(dirname(runsFile), "chat-results", name);
    files.push(file);
    const lines = readChatResults(file);
    if (lines.length === 0) throw new Error(`${file} holds no results`);
    for (const line of lines) {
      const mismatch = caseMismatch(line, byName.get(line.case));
      if (mismatch !== null) throw new Error(`${file}: case "${line.case}" ${mismatch}`);
    }
    const missing = missingCase(lines, cases);
    if (missing !== null) throw new Error(`${file}: ${missing}`);
    results.set(name, lines);
  }
  return { inputs: { runs, runsFile: shownPath(runsFile), results, cases }, files };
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
    // By the file on disk, not its spelling: a symlink or a hard link to an input is that input.
    if (files.some((file) => sameFile(reportFile!, file)))
      throw new Error(`${reportFile} is one of eval:chat-report's inputs`);
    writeFileSync(reportFile!, renderChatReport(inputs));
    console.log(`wrote ${reportFile}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
