// `eval:chat-report` (spec #1072, slice 1c-ii-a, #1092): Ask Warden's eval report written from the run list and the
// results files it names, with no database and no model. Bad input exits 2, naming the problem, and writes nothing;
// the committed report is checked against a fresh render, so a run list or results file changed without a re-render
// fails.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "../child-process.ts";
import { leavesFolder } from "../judge-eval/cli.ts";
import { CHAT_CASES_DIR, loadChatCases } from "./cases.ts";
import { fullFile, HAIKU, OSS, writeResults } from "./report-fixtures.ts";
import { CHAT_REPORT_FILE, CHAT_RUNS_FILE, readChatReportInputs } from "./report-cli.ts";
import { renderChatReport } from "./report.ts";
import type { ChatEvalResultLine } from "./results.ts";

const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const REPO_DIR = fileURLToPath(new URL("../../../", import.meta.url));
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

/**
 * A new folder (at `prefix`, a temp folder's by default) holding `chat-runs.json` (`runs`), its `chat-results/` folder
 * (`files`), `chat-hand-labels.json` (`labels`; none when null), and a report already there.
 */
function reportFolder(
  runs: unknown = RUN_LIST,
  files: Record<string, ChatEvalResultLine[] | string> = FILES,
  labels: unknown = { labels: [] },
  prefix = join(tmpdir(), "warden-chat-report-"),
) {
  const folder = mkdtempSync(prefix);
  folders.push(folder);
  mkdirSync(join(folder, "chat-results"));
  for (const [name, lines] of Object.entries(files)) {
    const file = join(folder, "chat-results", name);
    if (typeof lines === "string") writeFileSync(file, lines);
    else writeResults(file, lines);
  }
  const runsFile = join(folder, "chat-runs.json");
  writeFileSync(runsFile, typeof runs === "string" ? runs : JSON.stringify(runs, null, 2));
  if (labels !== null)
    writeFileSync(
      join(folder, "chat-hand-labels.json"),
      typeof labels === "string" ? labels : JSON.stringify(labels, null, 2),
    );
  const report = join(folder, "chat-report.md");
  writeFileSync(report, "the old report\n");
  return { folder, runsFile, report };
}

/** Every file under `folder`, by its path there, with its text. */
const folderBytes = (folder: string) =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((path) => lstatSync(join(folder, path)).isFile())
      .map((path) => [path, readFileSync(join(folder, path), "utf8")]),
  );

describe("leavesFolder: whether a path relative to a folder leaves it (#1115)", () => {
  it.each([
    ["..", true],
    [`..${sep}x`, true],
    [resolve("/x"), true],
    ["..old.jsonl", false],
    [join("..x", "chat-runs.json"), false],
    [join("x", "..y"), false],
    ["x", false],
  ])("%s: %s", (path, leaves) => {
    expect(leavesFolder(path)).toBe(leaves);
  });
});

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

  it("renders with no hand labels when the hand-labels file is missing, and exits 0", async () => {
    const { runsFile, report } = reportFolder(RUN_LIST, FILES, null);

    const { code, stderr } = await chatReport([runsFile, report]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(report, "utf8")).toContain("No hand labels yet.");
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

  it("shows a run list inside the repo, in a folder whose name starts with .., by its repo path (#1115)", async () => {
    const { folder, runsFile, report } = reportFolder(
      RUN_LIST,
      FILES,
      { labels: [] },
      join(realpathSync(REPO_DIR), "..chat-report-"),
    );
    const name = basename(folder);

    const { code, stderr } = await chatReport([runsFile, report]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(report, "utf8")).toContain(
      `from \`${name}/chat-runs.json\`, the results files in \`${name}/chat-results/\``,
    );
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

  // A case added after a run (#1172) has no line in its file: the run list names it in the run's `predates`, and the
  // run still renders, naming it. A run missing a case it doesn't predate (one that stopped partway) is refused (below).
  it("renders a run whose file has no line for a newer case its run predates, naming it, and exits 0", async () => {
    const newer = CASES.find((c) => c.name === "patch-cve-why-fixed")!;
    const older = CASES.filter((c) => c !== newer);
    const { runsFile, report } = reportFolder(
      {
        ...RUN_LIST,
        runs: [FIRST, SECOND].map((run) => ({ ...run, predates: [newer.name] })),
      },
      {
        "first.jsonl": fullFile(older, () => ({ grader: undefined })),
        "second.jsonl": [
          ...fullFile(older),
          ...fullFile(older, () => ({ model: OSS, provider: "openrouter" })),
        ],
      },
    );

    const { code, stderr } = await chatReport([runsFile, report]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(report, "utf8")).toContain(`Predates: \`${newer.name}\`.`);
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
    // #1172 review: a run that stopped partway (a cap hit, a key out of credit) has no line for its last cases on any
    // model, and isn't taken as one that predates them.
    [
      "a run that stopped before its last case, on every model",
      RUN_LIST,
      {
        ...FILES,
        "second.jsonl": [
          ...fullFile(CASES.slice(0, -1)),
          ...fullFile(CASES.slice(0, -1), () => ({ model: OSS, provider: "openrouter" })),
        ],
      },
      `second.jsonl: ${HAIKU} has no line for case "${CASES.at(-1)!.name}"`,
    ],
    [
      "a run that predates a case its file answers",
      { ...RUN_LIST, runs: [FIRST, { ...SECOND, predates: [dev.name] }] },
      FILES,
      `second.jsonl: the run second predates case "${dev.name}", but ${HAIKU} has a line for it`,
    ],
    [
      "a run that predates a case not in the set",
      { ...RUN_LIST, runs: [FIRST, { ...SECOND, predates: ["no-such-case"] }] },
      FILES,
      `chat-runs.json: the run second predates "no-such-case", which isn't in the case set`,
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

  const label = (change: Record<string, unknown> = {}) => ({
    run: "second",
    model: HAIKU,
    case: dev.name,
    supported: "yes",
    note: "Every fact is in the record.",
    ...change,
  });
  const labelInputs: [string, unknown, Record<string, ChatEvalResultLine[] | string>, string][] = [
    ["a hand-labels file that isn't JSON", "not json", FILES, "chat-hand-labels.json isn't JSON"],
    [
      "a hand-labels file that isn't ChatHandLabels",
      { labels: [label({ supported: "maybe" })] },
      FILES,
      "chat-hand-labels.json: labels.0.supported",
    ],
    [
      "a label on a run not in the run list",
      { labels: [label({ run: "third" })] },
      FILES,
      'chat-hand-labels.json: label 1 names the run "third", which isn\'t in the run list',
    ],
    [
      "a label on a line its run's grader didn't grade: a failed grader call",
      { labels: [label()] },
      secondWith({
        pass: null,
        grader: undefined,
        error: "Ask Warden's grader call answered no valid verdict",
      }),
      `chat-hand-labels.json: label 1 has no line graded by second's grader for ${HAIKU} on case "${dev.name}"`,
    ],
    [
      "two labels for the same run, model and case",
      { labels: [label(), label({ supported: "no" })] },
      FILES,
      `chat-hand-labels.json: labels.1 repeats the label on second, ${HAIKU}, case "${dev.name}"`,
    ],
  ];

  it.each(labelInputs)("at %s", async (_, labels, files, cause) => {
    const folder = reportFolder(RUN_LIST, files, labels);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, folder.report]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(cause);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a report path that is the hand-labels file", async () => {
    const folder = reportFolder();
    const labelsFile = join(folder.folder, "chat-hand-labels.json");
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, labelsFile]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${labelsFile} is one of eval:chat-report's inputs\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a hand-labels file it can't read, naming the read error", async () => {
    const folder = reportFolder(RUN_LIST, FILES, null);
    const labelsFile = join(folder.folder, "chat-hand-labels.json");
    mkdirSync(labelsFile);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, folder.report]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain(`can't read the hand labels ${labelsFile}: EISDIR`);
    expect(stderr).not.toContain("isn't JSON");
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a report path linked to a results file no run names, which keeps its bytes", async () => {
    const folder = reportFolder(RUN_LIST, { ...FILES, "other.jsonl": fullFile(CASES) });
    const link = join(folder.folder, "link.md");
    symlinkSync(join(folder.folder, "chat-results", "other.jsonl"), link);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, link]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${link} is inside chat-results/, which holds the raw results\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a report path that is a dangling link to the missing hand-labels file, which stays missing", async () => {
    const folder = reportFolder(RUN_LIST, FILES, null);
    const link = join(folder.folder, "link.md");
    symlinkSync("chat-hand-labels.json", link);
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, link]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${link} is one of eval:chat-report's inputs\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
    expect(existsSync(join(folder.folder, "chat-hand-labels.json"))).toBe(false);
  });

  it("at a report path inside chat-results/ that no run names, which keeps its bytes", async () => {
    const folder = reportFolder(RUN_LIST, { ...FILES, "other.jsonl": fullFile(CASES) });
    const other = join(folder.folder, "chat-results", "other.jsonl");
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, other]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${other} is inside chat-results/, which holds the raw results\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  // A name starting with `..` stays inside the folder (#1115): only a first segment of `..` leaves it.
  it("at a report path inside chat-results/ whose name starts with .., which keeps its bytes", async () => {
    const folder = reportFolder(RUN_LIST, { ...FILES, "..old.jsonl": fullFile(CASES) });
    const old = join(folder.folder, "chat-results", "..old.jsonl");
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, old]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${old} is inside chat-results/, which holds the raw results\n`);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

  it("at a new report path inside chat-results/ whose name starts with .., which isn't made", async () => {
    const folder = reportFolder();
    const report = join(folder.folder, "chat-results", "..report.md");
    const before = folderBytes(folder.folder);

    const { code, stdout, stderr } = await chatReport([folder.runsFile, report]);

    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toBe(`${report} is inside chat-results/, which holds the raw results\n`);
    expect(existsSync(report)).toBe(false);
    expect(folderBytes(folder.folder)).toEqual(before);
  });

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
