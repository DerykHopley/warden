// `eval:chat-report` (spec #1072, slice 1c-ii-a, #1092): Ask Warden's eval report written from the run list and the
// results files it names, with no database and no model. Bad input exits 2, naming the problem, and writes nothing;
// the committed report is checked against a fresh render, so a run list or results file changed without a re-render
// fails.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../child-process.ts";
import { CHAT_CASES_DIR, loadChatCases } from "./cases.ts";
import { fullFile, HAIKU, OSS, writeResults } from "./report-fixtures.ts";
import { CHAT_REPORT_FILE, CHAT_RUNS_FILE, readChatReportInputs } from "./report-cli.ts";
import { renderChatReport } from "./report.ts";
import type { ChatEvalResultLine } from "./results.ts";

const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const CASES = loadChatCases();

const FIRST = {
  name: "first",
  results: "first.jsonl",
  grader: null,
  change: null,
  notes: ["The checks alone."],
};
const SECOND = {
  name: "second",
  results: "second.jsonl",
  grader: "anthropic/claude-sonnet-5.5",
  change: { title: "Add the grader", why: "The checks miss made-up facts.", from_cases: [] },
  notes: ["Graded by Sonnet."],
};
const RUN_LIST = {
  about: ["Ask Warden answers one question about one Finding."],
  runs: [FIRST, SECOND],
};
const FILES: Record<string, ChatEvalResultLine[]> = {
  "first.jsonl": fullFile(CASES, () => ({ grader: undefined })),
  "second.jsonl": fullFile(CASES),
};
/** OSS's lines for every case but the first. */
const ossLines = () => fullFile(CASES.slice(1), () => ({ model: OSS, provider: "openrouter" }));

/** `eval:chat-report` run as the script runs it, from server/, on `args`, with only PATH, HOME and `env`. */
const chatReport = (args: string[], env: Record<string, string> = {}) =>
  runCommand([process.execPath, "test/chat-eval/report-cli.ts", "--", ...args], env, {
    cwd: SERVER_DIR,
    clean: true,
  });

/** The folders `reportFolder` made, removed after each test. */
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new folder holding `chat-runs.json` (`runs`), its `chat-results/` folder (`files`), and a report already there. */
function reportFolder(
  runs: unknown = RUN_LIST,
  files: Record<string, ChatEvalResultLine[] | string> = FILES,
) {
  const folder = mkdtempSync(join(tmpdir(), "warden-chat-report-"));
  folders.push(folder);
  mkdirSync(join(folder, "chat-results"));
  for (const [name, lines] of Object.entries(files)) {
    const file = join(folder, "chat-results", name);
    if (typeof lines === "string") writeFileSync(file, lines);
    else writeResults(file, lines);
  }
  const runsFile = join(folder, "chat-runs.json");
  writeFileSync(runsFile, typeof runs === "string" ? runs : JSON.stringify(runs, null, 2));
  const report = join(folder, "chat-report.md");
  writeFileSync(report, "the old report\n");
  return { folder, runsFile, report };
}

/** Every file under `folder`, by its path there, with its text. */
const folderBytes = (folder: string) =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((path) => statSync(join(folder, path)).isFile())
      .map((path) => [path, readFileSync(join(folder, path), "utf8")]),
  );

describe("eval:chat-report: the report from the run list and its saved results", () => {
  it("writes the report renderChatReport renders from the files, and exits 0", async () => {
    const { runsFile, report } = reportFolder();

    const { code, stdout, stderr } = await chatReport([runsFile, report]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toBe(`wrote ${report}\n`);
    expect(readFileSync(report, "utf8")).toBe(
      renderChatReport(readChatReportInputs(runsFile).inputs),
    );
  });

  it("takes relative paths from where pnpm was run (INIT_CWD)", async () => {
    const { folder, report } = reportFolder();

    const { code, stdout } = await chatReport(["chat-runs.json", "chat-report.md"], {
      INIT_CWD: folder,
    });

    expect(code).toBe(0);
    expect(stdout).toBe(`wrote ${report}\n`);
    expect(readFileSync(report, "utf8")).toContain("# Ask Warden's eval");
  });

  it("reports a run whose models leave out one missing cases, as the paid run leaves out gpt-oss-120b", async () => {
    const { runsFile, report } = reportFolder(
      { ...RUN_LIST, runs: [FIRST, { ...SECOND, models: [HAIKU] }] },
      { ...FILES, "second.jsonl": [...fullFile(CASES), ...ossLines()] },
    );

    const { code, stderr } = await chatReport([runsFile, report]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(report, "utf8")).toContain(
      `Not in second's models, so left out of its results: \`${OSS}\``,
    );
  });
});

describe("eval:chat-report: the committed report", () => {
  it("equals a fresh render of the committed run list, results and cases", () => {
    expect(
      readFileSync(CHAT_REPORT_FILE, "utf8"),
      "docs/eval/chat-report.md is out of date: run `pnpm --filter @warden/server eval:chat-report`",
    ).toBe(renderChatReport(readChatReportInputs(CHAT_RUNS_FILE).inputs));
  });
});

describe("eval:chat-report: refuses bad input with exit 2, naming it and writing nothing", () => {
  const dev = CASES.find((c) => c.split === "dev")!;
  /** The second run's file with `change` laid over `dev`'s line. */
  const secondWith = (change: Partial<ChatEvalResultLine>) => ({
    ...FILES,
    "second.jsonl": fullFile(CASES, (c) => (c === dev ? change : {})),
  });

  const inputs: [string, unknown, Record<string, ChatEvalResultLine[] | string>, string][] = [
    ["a run list that isn't JSON", "not json", FILES, "chat-runs.json isn't JSON"],
    [
      "an invalid run list: a change on the first run",
      { ...RUN_LIST, runs: [{ ...FIRST, change: SECOND.change }, SECOND] },
      FILES,
      "is set on the first run",
    ],
    [
      "an empty results file",
      RUN_LIST,
      { ...FILES, "second.jsonl": "" },
      "second.jsonl holds no results",
    ],
    [
      "a model missing a case",
      RUN_LIST,
      {
        ...FILES,
        "second.jsonl": [...fullFile(CASES), ...ossLines()],
      },
      `${OSS} has no line for case "${CASES[0]!.name}"`,
    ],
    [
      "a model the run names missing a case",
      { ...RUN_LIST, runs: [FIRST, { ...SECOND, models: [HAIKU, OSS] }] },
      { ...FILES, "second.jsonl": [...fullFile(CASES), ...ossLines()] },
      `${OSS} has no line for case "${CASES[0]!.name}"`,
    ],
    [
      "a model the run names with no line",
      { ...RUN_LIST, runs: [FIRST, { ...SECOND, models: [HAIKU, OSS] }] },
      FILES,
      `${OSS} has no line for case "${CASES[0]!.name}"`,
    ],
    [
      "a line whose case isn't in the set",
      RUN_LIST,
      secondWith({ case: "no-such-case" }),
      `case "no-such-case" isn't in the case set`,
    ],
    [
      "a line whose split differs from its case's",
      RUN_LIST,
      secondWith({ split: "held-out" }),
      `case "${dev.name}" has split held-out, not the case set's dev`,
    ],
  ];

  it.each(inputs)("at %s", async (_, runs, files, cause) => {
    const folder = reportFolder(runs, files);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, folder.report]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(cause);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  const folderInputs: [string, string, boolean][] = [
    ["the run list", "chat-runs.json", false],
    ["a results file the run list names", join("chat-results", "second.jsonl"), false],
    ["a link to a results file the run list names", join("chat-results", "second.jsonl"), true],
  ];

  it.each(folderInputs)("at a report path that is %s", async (_, input, linked) => {
    const folder = reportFolder();
    const inputPath = join(folder.folder, input);
    const reportPath = linked ? join(folder.folder, "link.md") : inputPath;
    if (linked) symlinkSync(inputPath, reportPath);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, reportPath]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${reportPath} is one of eval:chat-report's inputs\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a report path that is a case file, which keeps its bytes", async () => {
    const caseFile = join(
      CHAT_CASES_DIR,
      readdirSync(CHAT_CASES_DIR).filter((file) => file.endsWith(".json"))[0]!,
    );
    const bytes = readFileSync(caseFile);
    const { runsFile } = reportFolder();
    try {
      const { code, stderr } = await chatReport([runsFile, caseFile]);

      expect(code).toBe(2);
      expect(stderr).toBe(`${caseFile} is one of eval:chat-report's inputs\n`);
      expect(readFileSync(caseFile).equals(bytes)).toBe(true);
    } finally {
      // A committed case: put its bytes back should the check ever let the report through.
      if (!readFileSync(caseFile).equals(bytes)) writeFileSync(caseFile, bytes);
    }
  });
});
