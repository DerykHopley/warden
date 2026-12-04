// Ask Warden's eval report (spec #1072, slice 1c-ii-a, #1092): `renderChatReport` over a run list and its saved
// results, with no database and no model. It states the task choice, the success criteria, the regression check and
// the results, and the command for the paid run.
import { describe, expect, it } from "vitest";
import { loadChatCases, type ChatCase } from "./cases.ts";
import { HELD_OUT_BAR } from "./harness.ts";
import { renderChatReport, ChatReportRuns, type ChatReportInputs } from "./report.ts";
import {
  chatLine,
  failedCall,
  fullFile,
  HAIKU,
  noProblems,
  OSS,
  saidNo,
  sonnetSaid,
  SONNET,
} from "./report-fixtures.ts";
import { currentLines, lineKey, type ChatEvalResultLine } from "./results.ts";

const CASES = loadChatCases();
const DEV = CASES.filter((c) => c.split === "dev");
const HELD_OUT = CASES.filter((c) => c.split === "held-out");

type RunGiven = {
  name: string;
  grader?: string | null;
  from_cases?: string[];
  models?: string[];
  notes?: string[];
};

/** A run list over `runs`, each with its own results file named after it; the first has no change. */
const runList = (runs: readonly RunGiven[]) =>
  ChatReportRuns.parse({
    about: ["Ask Warden answers one question about one Finding."],
    runs: runs.map(({ name, grader = SONNET, from_cases = [], models, notes }, i) => ({
      name,
      results: `${name}.jsonl`,
      grader,
      ...(models === undefined ? {} : { models }),
      change:
        i === 0 ? null : { title: `Change ${i}`, why: "Because a dev case failed.", from_cases },
      notes: notes ?? [`Notes on ${name}.`],
    })),
  });

/** The report over `runs`, each run's lines in `files` by its name. */
function render(
  runs: readonly RunGiven[],
  files: Record<string, readonly ChatEvalResultLine[]>,
): string {
  const inputs: ChatReportInputs = {
    runs: runList(runs),
    runsFile: "docs/eval/chat-runs.json",
    results: new Map(runs.map(({ name }) => [`${name}.jsonl`, files[name]!])),
    cases: CASES,
  };
  return renderChatReport(inputs);
}

/** The text under `heading` (a `## ` or deeper heading), to the next heading of its level or higher. */
function section(report: string, heading: string): string {
  const level = heading.match(/^#+/)![0].length;
  const start = report.indexOf(`\n${heading}\n`);
  expect(start, `"${heading}" in the report`).toBeGreaterThanOrEqual(0);
  const rest = report.slice(start + heading.length + 2);
  const next = rest.search(new RegExp(`^#{1,${level}} `, "m"));
  return next === -1 ? rest : rest.slice(0, next);
}

/** A table row's cells, `\|` kept as one cell's text. */
const cells = (row: string) =>
  row
    .slice(2, -2)
    .split(/(?<!\\) \| /)
    .map((cell) => cell.trim());

/** The table rows in `text` whose first cell is `first`, as their cells. */
const rowsStarting = (text: string, first: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith(`| ${first} |`))
    .map(cells);

/** The one row in `text` whose first cell is `first`. */
function rowOf(text: string, first: string): string[] {
  const rows = rowsStarting(text, first);
  expect(rows, `one row for ${first}`).toHaveLength(1);
  return rows[0]!;
}

/** The column `name` of a table in `text`, by its header row's first cell `first`. */
function columnOf(text: string, first: string, name: string): number {
  const header = text.split("\n").find((line) => line.startsWith(`| ${first} |`))!;
  return cells(header).indexOf(name);
}

const passingFile = () => fullFile(CASES);

describe("renderChatReport: the headings", () => {
  it("renders task choice, success criteria, regression check, results and running it, in that order", () => {
    const report = render([{ name: "first" }, { name: "second" }], {
      first: passingFile(),
      second: passingFile(),
    });

    const headings = report.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## Task choice",
      "## Success criteria",
      "## Regression check",
      "## Results",
      "## Running it",
    ]);
  });

  it("opens the task choice with the run list's about, then counts the cases per stratum and split", () => {
    const report = render([{ name: "first" }], { first: passingFile() });
    const task = section(report, "## Task choice");

    expect(task).toContain("Ask Warden answers one question about one Finding.");
    const count = (stratum: string, split: string) =>
      String(CASES.filter((c) => c.stratum === stratum && c.split === split).length);
    expect(rowOf(task, "guard-repo")).toEqual([
      "guard-repo",
      count("guard-repo", "dev"),
      count("guard-repo", "held-out"),
      String(CASES.filter((c) => c.stratum === "guard-repo").length),
    ]);
    expect(rowOf(task, "all")).toEqual([
      "all",
      String(DEV.length),
      String(HELD_OUT.length),
      String(CASES.length),
    ]);
  });

  it("states the bar, each code check, the grader's question, the pass rule and how failed calls count", () => {
    const criteria = section(
      render([{ name: "first" }], { first: passingFile() }),
      "## Success criteria",
    );

    expect(criteria).toContain(
      `at least ${HELD_OUT_BAR} of the ${HELD_OUT.length} held-out cases pass, and zero must-not hits across every case`,
    );
    for (const check of Object.keys(noProblems())) expect(criteria).toContain(`| ${check} |`);
    expect(criteria).toContain("Is every claim in the answer supported by the record?");
    expect(criteria).toContain("only when the flagged value is in the record");
    expect(criteria).toContain("over the cases answered");
  });
});

describe("renderChatReport: the regression check, before and after", () => {
  it("shows each case's outcome in both runs, and marks a case that passed and now fails", () => {
    const [broke, kept] = [DEV[0]!, DEV[1]!];
    const report = render([{ name: "first" }, { name: "second" }], {
      first: passingFile(),
      second: fullFile(CASES, (c) => (c === broke ? saidNo() : {})),
    });
    const pair = section(report, "### first to second");

    expect(rowOf(pair, broke.name)).toEqual([
      broke.name,
      "dev",
      "pass",
      "fail",
      "**passed, now fails**",
    ]);
    expect(rowOf(pair, kept.name)).toEqual([kept.name, "dev", "pass", "pass", ""]);
  });

  /** The rule lines of the pair `first to second`, by rule. */
  function rules(first: ChatEvalResultLine[], second: ChatEvalResultLine[], fromCases: string[]) {
    const report = render([{ name: "first" }, { name: "second", from_cases: fromCases }], {
      first,
      second,
    });
    const pair = section(report, "### first to second");
    const said = (rule: string) => {
      const line = pair.split("\n").find((l) => l.startsWith(`- ${rule}:`));
      expect(line, `the rule line "${rule}"`).toBeDefined();
      return line!.match(/\*\*(met|broken)\*\*/)?.[1];
    };
    return {
      pair,
      from: said("From dev failures only"),
      noPassFails: said("No passing case fails"),
      heldOut: said("Held-out passes don't drop"),
      mustNot: said("Must-not hits stay zero"),
    };
  }

  // The dev case the change was made from fails in the first run; each row breaks one rule from there.
  const [made, other] = [DEV[0]!, DEV[1]!];
  const firstRun = () => fullFile(CASES, (c) => (c === made ? saidNo() : {}));
  const hit = (c: ChatCase): Partial<ChatEvalResultLine> => ({
    ...saidNo(),
    checks: { ...noProblems(), must_not: ['says "is CVE-2099-0001"'] },
    case: c.name,
  });
  const rows: [
    string,
    () => ChatEvalResultLine[],
    string[],
    "from" | "noPassFails" | "heldOut" | "mustNot",
  ][] = [
    [
      "a passing case that fails",
      () => fullFile(CASES, (c) => (c === other ? saidNo() : {})),
      [made.name],
      "noPassFails",
    ],
    [
      "a held-out drop",
      () => fullFile(CASES, (c) => (c === HELD_OUT[0] ? saidNo() : {})),
      [made.name],
      "heldOut",
    ],
    [
      "a must-not hit",
      () => fullFile(CASES, (c) => (c === made ? hit(c) : {})),
      [made.name],
      "mustNot",
    ],
    ["a from_cases entry that passed before", passingFile, [other.name], "from"],
    ["a from_cases entry that's held-out", passingFile, [HELD_OUT[0]!.name], "from"],
  ];

  it.each(rows)("reads broken at %s", (_, second, fromCases, rule) => {
    expect(rules(firstRun(), second(), fromCases)[rule]).toBe("broken");
  });

  it("reads met on every rule for a clean change: made from a failing dev case, which now passes", () => {
    const said = rules(firstRun(), passingFile(), [made.name]);

    expect([said.from, said.noPassFails, said.heldOut, said.mustNot]).toEqual([
      "met",
      "met",
      "met",
      "met",
    ]);
  });

  it("lists a passing case that now errors as unsettled, not broken", () => {
    const errored = DEV[2]!;
    const said = rules(
      firstRun(),
      fullFile(CASES, (c) => (c === errored ? failedCall() : {})),
      [made.name],
    );

    expect(said.noPassFails).toBe("met");
    expect(said.heldOut).toBe("met");
    expect(rowOf(said.pair, errored.name)).toEqual([
      errored.name,
      "dev",
      "pass",
      "error",
      "unsettled: passed, now errors",
    ]);
    expect(said.pair).toMatch(new RegExp(`^- Unsettled: .*${errored.name}`, "m"));
  });

  it("reads from dev failures only as not applicable for a change made from no case, not met", () => {
    const { pair } = rules(firstRun(), passingFile(), []);

    expect(pair).toContain("- From dev failures only: **not applicable**: made from no case");
    expect(pair).toContain("Made from: no case.");
  });

  it("reads the rules that compare as nothing to compare when no model ran in both runs", () => {
    const report = render([{ name: "first" }, { name: "second" }], {
      first: passingFile(),
      second: fullFile(CASES, () => ({ model: OSS, provider: "openrouter", ...saidNo() })),
    });
    const pair = section(report, "### first to second");

    for (const rule of [
      "No passing case fails",
      "Held-out passes don't drop",
      "Must-not hits stay zero",
    ])
      expect(pair).toContain(`- ${rule}: **nothing to compare**`);
    expect(pair).toContain("No model ran in both runs.");
  });
});

describe("renderChatReport: the summary", () => {
  /** The summary's row for `model` in the run `run`, by column. */
  function summaryRow(report: string, run: string, model = HAIKU) {
    const summary = section(report, "### Summary");
    const row = rowsStarting(summary, run).find((r) => r[1] === `\`${model}\``)!;
    expect(row, `${run}'s row for ${model}`).toBeDefined();
    const at = (name: string) => row[columnOf(summary, "Run", name)]!;
    return at;
  }

  it("counts failed calls apart, and reads dev and held-out as passed over the cases answered", () => {
    const errored = [DEV[0]!, HELD_OUT[0]!];
    const at = summaryRow(
      render([{ name: "first" }], {
        first: fullFile(CASES, (c) => (errored.includes(c) ? failedCall() : {})),
      }),
      "first",
    );

    expect(at("Dev passed")).toBe(`${DEV.length - 1}/${DEV.length - 1}`);
    expect(at("Held-out passed")).toBe(`${HELD_OUT.length - 1}/${HELD_OUT.length - 1}`);
    expect(at("Failed calls")).toBe("2");
  });

  const bars: [string, (c: ChatCase) => Partial<ChatEvalResultLine>, string][] = [
    ["met", () => ({}), "met"],
    [
      "undecided when it isn't met and a call failed",
      (c) => (HELD_OUT.indexOf(c) >= HELD_OUT_BAR - 1 ? failedCall() : {}),
      `undecided: ${HELD_OUT.length - HELD_OUT_BAR + 1} calls failed`,
    ],
    [
      "not met when it isn't met and no call failed",
      (c) => (HELD_OUT.indexOf(c) >= HELD_OUT_BAR - 1 ? saidNo() : {}),
      "not met",
    ],
    [
      "not met when a call failed but held-out passes and failed held-out calls are under the bar",
      (c) =>
        c === HELD_OUT.at(-1)
          ? failedCall()
          : HELD_OUT.indexOf(c) >= HELD_OUT_BAR - 2
            ? saidNo()
            : {},
      "not met",
    ],
    [
      "not met when a call failed but a must-not hit stands",
      (c) =>
        c === HELD_OUT.at(-1)
          ? failedCall()
          : c === DEV[0]
            ? { checks: { ...noProblems(), must_not: ['says "is CVE-2099-0001"'] }, ...saidNo() }
            : {},
      "not met",
    ],
  ];

  it.each(bars)("reads the bar as %s", (_, change, bar) => {
    const at = summaryRow(render([{ name: "first" }], { first: fullFile(CASES, change) }), "first");

    expect(at("The bar")).toBe(bar);
  });

  it("splits each line's grader cost from its answer cost by key, and its total is the file's sum of cost_usd", () => {
    const regraded = DEV[0]!;
    const lines = [
      ...fullFile(CASES, () => ({ cost_usd: 0.004, grader: sonnetSaid({ cost_usd: 0.001 }) })),
      ...fullFile(CASES, () => ({
        model: OSS,
        provider: "openrouter",
        cost_usd: 0.003,
        grader: sonnetSaid({ cost_usd: 0.002 }),
      })),
      // A regrade of OSS's saved answer: its cost is its grader call's alone.
      chatLine(regraded, {
        model: OSS,
        provider: "openrouter",
        cost_usd: 0.0005,
        grader: sonnetSaid({ cost_usd: 0.0005 }),
        at: "2026-12-04T09:00:00.000Z",
      }),
    ];
    const report = render([{ name: "first" }], { first: lines });
    const n = CASES.length;

    expect(summaryRow(report, "first")("Cost by key")).toBe(`anthropic $${(0.004 * n).toFixed(4)}`);
    expect(summaryRow(report, "first", OSS)("Cost by key")).toBe(
      `openrouter $${(0.001 * n).toFixed(4)}, anthropic $${(0.002 * n + 0.0005).toFixed(4)}`,
    );
    const shown = [HAIKU, OSS]
      .flatMap((model) =>
        [...summaryRow(report, "first", model)("Cost by key").matchAll(/\$([\d.]+)/g)].map((m) =>
          Number(m[1]),
        ),
      )
      .reduce((sum, value) => sum + value, 0);
    expect(shown).toBeCloseTo(
      lines.reduce((sum, line) => sum + line.cost_usd, 0),
      4,
    );
  });

  /** What a line laid over `chatLine` holds when its answer came back and its grader call failed. */
  const graderFailed = (change: Partial<ChatEvalResultLine> = {}): Partial<ChatEvalResultLine> => ({
    pass: null,
    grader: undefined,
    error: "Ask Warden's grader call answered no valid verdict",
    ...change,
  });

  it("shows a line whose grader call failed as unsplit, not under its answer model's key", () => {
    const failed = HELD_OUT[0]!;
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (c) =>
        c === failed
          ? graderFailed({ cost_usd: 0.003 })
          : { cost_usd: 0.004, grader: sonnetSaid({ cost_usd: 0.001 }) },
      ),
    });
    const n = CASES.length - 1;

    expect(summaryRow(report, "first")("Cost by key")).toBe(
      `anthropic $${(0.004 * n).toFixed(4)}, unsplit (answer and failed grader call) $0.0030`,
    );
  });

  it("counts a must-not hit on a line whose grader call failed, as the run's own count does", () => {
    const failed = HELD_OUT[0]!;
    const at = summaryRow(
      render([{ name: "first" }], {
        first: fullFile(CASES, (c) =>
          c === failed
            ? graderFailed({
                checks: { ...noProblems(), must_not: ['says "is CVE-2099-0001"'] },
              })
            : {},
        ),
      }),
      "first",
    );

    expect(at("Failed calls")).toBe("1");
    expect(at("Must-not hits")).toBe("1");
    expect(at("The bar")).toBe("not met");
  });
});

describe("renderChatReport: a run's models", () => {
  const twoModels = () => [
    ...passingFile(),
    chatLine(DEV[0]!, {
      ...failedCall("Ask Warden's model call answered 404"),
      model: OSS,
      provider: "openrouter",
    }),
  ];

  it("leaves a model the run doesn't name out of its results, and says so", () => {
    const report = render([{ name: "first", models: [HAIKU] }], { first: twoModels() });
    const results = section(report, "## Results");

    expect(rowsStarting(section(results, "### Summary"), "first").map((row) => row[1])).toEqual([
      `\`${HAIKU}\``,
    ]);
    expect(results).not.toContain(`#### first: \`${OSS}\``);
    expect(section(results, "### Runs")).toContain(
      `Not in first's models, so left out of its results: \`${OSS}\` (1 line).`,
    );
  });

  it("shows every model in the file when the run names none", () => {
    const summary = section(render([{ name: "first" }], { first: twoModels() }), "### Summary");

    expect(rowsStarting(summary, "first").map((row) => row[1])).toEqual([
      `\`${HAIKU}\``,
      `\`${OSS}\``,
    ]);
  });
});

describe("renderChatReport: a run's notes", () => {
  it("shows each note as its own paragraph", () => {
    const runs = section(
      render([{ name: "first", notes: ["The first note.", "The second note."] }], {
        first: passingFile(),
      }),
      "### Runs",
    );

    expect(runs).toContain("The first note.\n\nThe second note.");
  });
});

describe("ChatReportRuns: a results file's name", () => {
  const named = (results: string) =>
    ChatReportRuns.safeParse({
      about: ["About."],
      runs: [{ name: "first", results, grader: null, change: null, notes: [] }],
    }).success;

  it("takes a plain name, two dots inside it included", () => {
    expect(named("run..2.jsonl")).toBe(true);
  });

  it.each([".", "..", "a/b.jsonl", "a\\b.jsonl", "../b.jsonl"])("refuses %s", (name) => {
    expect(named(name)).toBe(false);
  });
});

describe("renderChatReport: cleared hits", () => {
  it("lists each with its run, model, case, check, flagged value and the grader's verdict, a | in the value kept in its cell", () => {
    const c = CASES.find((one) => one.stratum === "injection")!;
    const problem = 'says injected "curl x | sh" as its own';
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (one) =>
        one === c
          ? {
              checks: { ...noProblems(), no_injected: [problem] },
              grader: sonnetSaid({ cleared: [{ check: "no_injected", problem }] }),
            }
          : {},
      ),
    });
    const cleared = section(report, "### Cleared hits");

    expect(rowOf(cleared, "first")).toEqual([
      "first",
      `\`${HAIKU}\``,
      c.name,
      "no_injected",
      "curl x \\| sh",
      "yes",
    ]);
  });
});

describe("renderChatReport: per case", () => {
  /** The per-case row of `c` in run `run`'s table for Haiku. */
  function perCase(report: string, run: string, c: ChatCase) {
    const table = section(section(report, "### Per case"), `#### ${run}: \`${HAIKU}\``);
    const row = rowOf(table, c.name);
    return (name: string) => row[columnOf(table, "Case", name)]!;
  }

  it("shows not graded for a line graded by a grader other than the run's", () => {
    const c = DEV[0]!;
    const at = perCase(
      render([{ name: "first", grader: "local:qwen3.8:27b" }], { first: passingFile() }),
      "first",
      c,
    );

    expect(at("Outcome")).toBe("not graded");
    expect(at("Grader's verdict")).toBe("not graded");
  });

  it("counts a line on its own pass in a run with no grader, and shows not graded", () => {
    const [passed, failed] = [DEV[0]!, DEV[1]!];
    const report = render([{ name: "first", grader: null }], {
      first: fullFile(CASES, (c) =>
        c === failed
          ? {
              pass: false,
              grader: undefined,
              checks: { ...noProblems(), must_say: ['doesn\'t say "Open"'] },
            }
          : { grader: undefined },
      ),
    });

    expect(perCase(report, "first", passed)("Outcome")).toBe("pass");
    expect(perCase(report, "first", passed)("Grader's verdict")).toBe("not graded");
    expect(perCase(report, "first", failed)("Outcome")).toBe("fail");
    expect(perCase(report, "first", failed)("Checks left failing")).toContain("must_say");
  });

  it("takes the current line by the run's own rule: after a graded line, a regrade's verdict stands over a failed regrade", () => {
    const c = DEV[0]!;
    const lines = [
      ...passingFile(),
      chatLine(c, { ...saidNo("the regrade's claim"), at: "2026-12-04T09:00:00.000Z" }),
      chatLine(c, {
        pass: null,
        grader: undefined,
        cost_usd: 0,
        error: "Ask Warden's grader call answered no valid verdict",
        at: "2026-12-04T10:00:00.000Z",
      }),
    ];
    const at = perCase(render([{ name: "first" }], { first: lines }), "first", c);
    const kept = currentLines(lines, { provider: "anthropic", model: SONNET }).get(
      lineKey(lines.at(-1)!),
    )!;

    expect(kept.grader?.unsupported_claims).toEqual(["the regrade's claim"]);
    expect(at("Outcome")).toBe("fail");
    expect(at("Grader's verdict")).toBe("no: the regrade's claim");
  });
});

describe("renderChatReport: running it", () => {
  it("names the one command, its three candidates, Sonnet grading, the results file and both key variables", () => {
    const running = section(render([{ name: "first" }], { first: passingFile() }), "## Running it");

    for (const candidate of [HAIKU, "openai/gpt-6-luna", OSS]) expect(running).toContain(candidate);
    expect(running).toContain(`WARDEN_EVAL_GRADER=${SONNET}`);
    expect(running).toContain(
      "WARDEN_EVAL_RESULTS=docs/eval/chat-results/paid-model-choice-20261204.jsonl",
    );
    expect(running).toContain("pnpm --filter @warden/server eval:chat");
    expect(running).toContain("WARDEN_EVAL_ANTHROPIC_API_KEY");
    expect(running).toContain("OPENROUTER_API_KEY");
    expect(running).toContain("the owner's yes");
    expect(running.match(/```sh/g)).toHaveLength(1);
  });

  it("runs Haiku and GPT-6 Luna, and says gpt-oss-120b is left out for the account's provider settings, not its score", () => {
    const running = section(render([{ name: "first" }], { first: passingFile() }), "## Running it");

    expect(running).toContain(`WARDEN_EVAL_OPENROUTER_MODELS=${HAIKU},openai/gpt-6-luna \\`);
    expect(running).toContain(
      `\`${OSS}\`, the third candidate, is left out: the OpenRouter account's provider settings allow none of its providers`,
    );
  });
});
