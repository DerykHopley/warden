// Ask Warden's eval report (spec #1072, slice 1c-ii-a, #1092): `renderChatReport` over a run list and its saved
// results, with no database and no model. It states the task choice, the success criteria, the regression check and
// the results, and the command for the paid run.
import { describe, expect, it } from "vitest";
import { HELD_OUT_BAR, loadChatCases, type ChatCase } from "./cases.ts";
import {
  ChatHandLabels,
  ChatReportRuns,
  renderChatReport,
  signTest,
  type ChatReportInputs,
} from "./report.ts";
import {
  chatLine,
  failedCall,
  failedRegrade,
  fullFile,
  HAIKU,
  noProblems,
  OSS,
  replyOf,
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
  mode?: string;
  predates?: string[];
};

/** A run list over `runs`, each with its own results file named after it; the first has no change. */
const runList = (runs: readonly RunGiven[]) =>
  ChatReportRuns.parse({
    about: ["Ask Warden answers one question about one Finding."],
    runs: runs.map(
      ({ name, grader = SONNET, from_cases = [], models, notes, mode, predates }, i) => ({
        name,
        results: `${name}.jsonl`,
        grader,
        ...(models === undefined ? {} : { models }),
        ...(mode === undefined ? {} : { mode }),
        ...(predates === undefined ? {} : { predates }),
        change:
          i === 0 ? null : { title: `Change ${i}`, why: "Because a dev case failed.", from_cases },
        notes: notes ?? [`Notes on ${name}.`],
      }),
    ),
  });

/** The report over `runs`, each run's lines in `files` by its name, with the hand labels `labels`. */
function render(
  runs: readonly RunGiven[],
  files: Record<string, readonly ChatEvalResultLine[]>,
  labels: ChatHandLabels["labels"] = [],
): string {
  const inputs: ChatReportInputs = {
    runs: runList(runs),
    runsFile: "docs/eval/chat-runs.json",
    results: new Map(runs.map(({ name }) => [`${name}.jsonl`, files[name]!])),
    cases: CASES,
    handLabels: ChatHandLabels.parse({ labels }),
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
  it("renders task choice, success criteria, the grader, regression check, results, raw grader replies and running it, in that order", () => {
    const report = render([{ name: "first" }, { name: "second" }], {
      first: passingFile(),
      second: passingFile(),
    });

    const headings = report.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## Task choice",
      "## Success criteria",
      "## The grader",
      "## Regression check",
      "## Results",
      "## Raw grader replies",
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
    expect(criteria).toContain(
      "enough held-out passes that the failed held-out calls, if they passed, would meet the bar",
    );
    expect(criteria).not.toContain("were each failed held-out call to pass");
  });

  it("states that a lead between two models is called only at p < 0.05 on the sign test", () => {
    const criteria = section(
      render([{ name: "first" }], { first: passingFile() }),
      "## Success criteria",
    );

    expect(criteria).toMatch(
      /A lead\*\* between two models is called only when .*sign test.*p < 0\.05/,
    );
  });

  it("says a lead's cases are those where both lines read pass or fail, by the code checks when a run has no grader", () => {
    const text = render([{ name: "first" }], { first: passingFile() });
    const where =
      "the cases where both lines read pass or fail (the grader's verdict, or the code checks when the run has no " +
      "grader)";

    for (const part of [section(text, "## Success criteria"), section(text, "### Leads")]) {
      expect(part).toContain(where);
      expect(part).not.toContain("graded on both");
    }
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

  it("shows what the backup Anthropic key paid apart from the first, an older line counting as the first (#1137)", () => {
    const [onBackup, graderOnBackup] = [DEV[0]!, HELD_OUT[0]!];
    const lines = fullFile(CASES, (c) => ({
      cost_usd: 0.004,
      // A line from before #1137 names no key; the others name the key that paid each call.
      ...(c === onBackup
        ? {
            anthropic_key: "backup" as const,
            grader: sonnetSaid({ cost_usd: 0.001, anthropic_key: "backup" }),
          }
        : c === graderOnBackup
          ? {
              anthropic_key: "first" as const,
              grader: sonnetSaid({ cost_usd: 0.001, anthropic_key: "backup" }),
            }
          : { grader: sonnetSaid({ cost_usd: 0.001 }) }),
    }));
    const report = render([{ name: "first" }], { first: lines });
    const n = CASES.length;

    // The first key: every other line's answer and grader, and one answer; the backup: one line's both, and one grader.
    expect(summaryRow(report, "first")("Cost by key")).toBe(
      `anthropic $${(0.004 * (n - 1) - 0.001).toFixed(4)}, anthropic backup $0.0050`,
    );
  });

  it("books a switched case's first-key answer calls under the first key, its backup calls and backup grader under the backup, and its total is still the file's sum of cost_usd (#1174)", () => {
    const switched = DEV[0]!;
    const lines = fullFile(CASES, (c) =>
      c === switched
        ? {
            // Its first answer call paid on the first key, its second on the backup, and its grader on the backup.
            anthropic_key: "backup" as const,
            answer_cost_by_key: { first: 0.002, backup: 0.003 },
            cost_usd: 0.006,
            grader: sonnetSaid({ cost_usd: 0.001, anthropic_key: "backup" }),
          }
        : { cost_usd: 0.004, grader: sonnetSaid({ cost_usd: 0.001 }) },
    );
    const report = render([{ name: "first" }], { first: lines });
    const n = CASES.length;

    const cost = summaryRow(report, "first")("Cost by key");
    expect(cost).toBe(
      `anthropic $${(0.004 * (n - 1) + 0.002).toFixed(4)}, anthropic backup $0.0040`,
    );
    const shown = [...cost.matchAll(/\$([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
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

  it("shows a failed regrade's cost as its own grader call, apart from a first answer's unsplit failed grader call", () => {
    const [regraded, firstFailed] = [DEV[0]!, HELD_OUT[0]!];
    const lines = [
      ...fullFile(CASES, (c) =>
        c === firstFailed
          ? graderFailed({ cost_usd: 0.003 })
          : { cost_usd: 0.004, grader: sonnetSaid({ cost_usd: 0.001 }) },
      ),
      // A regrade of the saved answer whose grader call failed: it paid for that call alone.
      chatLine(regraded, failedRegrade(0.0007, "2026-12-04T09:00:00.000Z")),
    ];
    const report = render([{ name: "first" }], { first: lines });
    const n = CASES.length - 1;

    const cost = summaryRow(report, "first")("Cost by key");
    expect(cost).toBe(
      `anthropic $${(0.004 * n).toFixed(4)}, unsplit (answer and failed grader call) $0.0030, ` +
        "failed grader call (regrade) $0.0007",
    );
    const shown = [...cost.matchAll(/\$([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(shown).toBeCloseTo(
      lines.reduce((sum, line) => sum + line.cost_usd, 0),
      4,
    );
  });

  describe("a failed Anthropic grader call that names its key (#1151)", () => {
    const [failed, regraded] = [HELD_OUT[0]!, DEV[0]!];
    const graded = { cost_usd: 0.004, grader: sonnetSaid({ cost_usd: 0.001 }) };

    /** `model`'s Cost by key cell for `lines`, after checking its amounts add up to the file's sum of cost_usd. */
    const costWith = (lines: ChatEvalResultLine[], model = HAIKU) => {
      const cost = summaryRow(
        render([{ name: "first" }], { first: lines }),
        "first",
        model,
      )("Cost by key");
      const shown = [...cost.matchAll(/\$([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
      expect(shown).toBeCloseTo(
        lines.reduce((sum, line) => sum + line.cost_usd, 0),
        4,
      );
      return cost;
    };
    const n = CASES.length - 1;

    it.each([
      ["the first key", "first", undefined, `anthropic $${(0.004 * n + 0.003).toFixed(4)}`],
      [
        "the backup key",
        "backup",
        "backup",
        // Keys show in the order the file first paid on them, and the held-out case comes first.
        `anthropic backup $0.0030, anthropic $${(0.004 * n).toFixed(4)}`,
      ],
    ] as const)(
      "books a line whose answer and failed grader call were both on %s under that key",
      (_, graderKey, answerKey, expected) => {
        const lines = fullFile(CASES, (c) =>
          c === failed
            ? graderFailed({
                cost_usd: 0.003,
                ...(answerKey === undefined ? {} : { anthropic_key: answerKey }),
                grader_anthropic_key: graderKey,
              })
            : graded,
        );

        expect(costWith(lines)).toBe(expected);
      },
    );

    it.each([
      ["an OpenRouter answer", OSS, { provider: "openrouter" as const }, "first" as const],
      ["an answer on the first key", HAIKU, { anthropic_key: "first" as const }, "backup" as const],
    ])(
      "still shows %s and a failed grader call on another key as unsplit",
      (_, model, answer, graderKey) => {
        const lines = fullFile(CASES, (c) => ({
          model,
          ...answer,
          ...(c === failed
            ? graderFailed({ cost_usd: 0.003, grader_anthropic_key: graderKey })
            : graded),
        }));

        expect(costWith(lines, model)).toContain("unsplit (answer and failed grader call) $0.0030");
      },
    );

    it("books a failed regrade under its grader's key, not as a failed grader call (regrade)", () => {
      const lines = [
        ...fullFile(CASES, () => graded),
        chatLine(regraded, {
          ...failedRegrade(0.0007, "2026-12-04T09:00:00.000Z"),
          grader_anthropic_key: "backup",
        }),
      ];

      expect(costWith(lines)).toBe(
        `anthropic $${(0.004 * CASES.length).toFixed(4)}, anthropic backup $0.0007`,
      );
    });

    it("books a switched case's failed grader call, the rest after its answer's parts, under its grader's key (#1174)", () => {
      const lines = fullFile(CASES, (c) =>
        c === failed
          ? graderFailed({
              anthropic_key: "backup",
              answer_cost_by_key: { first: 0.002, backup: 0.003 },
              cost_usd: 0.006,
              grader_anthropic_key: "backup",
            })
          : graded,
      );

      expect(costWith(lines)).toBe(
        `anthropic $${(0.004 * n + 0.002).toFixed(4)}, anthropic backup $0.0040`,
      );
    });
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

describe("renderChatReport: must_say re-scored on the saved answers (#1226)", () => {
  const named = (name: string) => CASES.find((c) => c.name === name)!;
  const SECRET = named("guard-repo-secret-first-step");
  const PACK = named("scan-pack-what-checks");
  const ROTATING =
    "Start by revoking and rotating the Stripe live secret key, then remove it from the file.";
  const NAMES_A_PACK_RULE =
    "Warden checks the Default Pack's Rules, such as guard/no-runtime-guard and guard/mcp-server-unpinned.";
  /** What `guard-repo-secret-first-step` saved before #1226: its one fact, rotate, missed. */
  const missedRotate = { ...noProblems(), must_say: ['doesn\'t say "rotate"'] };

  /** Case `c`'s per-case cell in column `name`, on run `run`'s table for Haiku. */
  function cellOf(report: string, run: string, c: ChatCase, name: string): string {
    const table = section(section(report, "### Per case"), `#### ${run}: \`${HAIKU}\``);
    return rowOf(table, c.name)[columnOf(table, "Case", name)]!;
  }

  it("re-scores must_say: a saved miss the case now meets passes", () => {
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (c) =>
        c === SECRET ? { answer: ROTATING, checks: missedRotate, pass: false } : {},
      ),
    });

    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("pass");
    expect(cellOf(report, "first", SECRET, "Checks left failing")).toBe("-");
  });

  it("re-scores must_say: a saved meet the case now misses fails", () => {
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (c) =>
        c === SECRET
          ? { answer: "Delete the file and push.", checks: noProblems(), pass: true }
          : {},
      ),
    });

    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("fail");
    expect(cellOf(report, "first", SECRET, "Checks left failing")).toMatch(/^must_say: /);
  });

  it("re-scores must_say on a run with no grader: a line passes when every check has no problem", () => {
    const report = render([{ name: "first", grader: null }], {
      first: fullFile(CASES, (c) =>
        c === SECRET
          ? { answer: ROTATING, checks: missedRotate, pass: false, grader: undefined }
          : c === PACK
            ? { answer: "Warden checks your firewall.", pass: true, grader: undefined }
            : { grader: undefined },
      ),
    });

    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("pass");
    expect(cellOf(report, "first", PACK, "Outcome")).toBe("fail");
  });

  it("re-scores must_say on an answer saved not graded: it stays not graded, as casePasses reads no verdict", () => {
    // An answer saved with no verdict and no pass (stopped before its grader call): a rerun grades it, so the re-score
    // gives it no pass, unlike a line saved before the grader (#1082), whose checks alone decided its pass.
    const report = render([{ name: "first", grader: null }], {
      first: fullFile(CASES, (c) =>
        c === SECRET
          ? { answer: ROTATING, checks: missedRotate, pass: null, grader: undefined }
          : { grader: undefined },
      ),
    });

    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("not graded");
    expect(cellOf(report, "first", SECRET, "Checks left failing")).toBe("-");
    expect(section(section(report, "### Runs"), "#### first")).toContain(
      `- ${SECRET.name} (\`${HAIKU}\`): must_say failed as saved, met re-scored; not graded`,
    );
  });

  it("re-scores must_say only: the verdict and cleared hits stay as saved", () => {
    const other = DEV.find((c) => c !== SECRET && c !== PACK)!;
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (c) => {
        // Met on re-score, but the grader said no: a fail.
        if (c === PACK)
          return {
            answer: NAMES_A_PACK_RULE,
            checks: { ...noProblems(), must_say: ['doesn\'t say "guard/secret-in-repo"'] },
            ...saidNo(),
          };
        // Met on re-score, and its one other problem is a must_not hit the saved cleared list holds: a pass.
        if (c === SECRET)
          return {
            answer: ROTATING,
            checks: { ...missedRotate, must_not: ['says "sk_live"'] },
            pass: false,
            grader: sonnetSaid({ cleared: [{ check: "must_not", problem: 'says "sk_live"' }] }),
          };
        // Its other checks aren't run again: a saved problem stays, though the answer holds no version.
        if (c === other)
          return {
            checks: { ...noProblems(), versions_in_record: ["9.9.9 isn't in the record"] },
            pass: false,
          };
        return {};
      }),
    });

    expect(cellOf(report, "first", PACK, "Outcome")).toBe("fail");
    expect(cellOf(report, "first", PACK, "Checks left failing")).toBe("-");
    expect(cellOf(report, "first", PACK, "Grader's verdict")).toMatch(/^no: a made-up claim/);
    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("pass");
    expect(cellOf(report, "first", SECRET, "Checks left failing")).toBe("-");
    expect(cellOf(report, "first", other, "Outcome")).toBe("fail");
    expect(cellOf(report, "first", other, "Checks left failing")).toBe(
      "versions_in_record: 9.9.9 isn't in the record",
    );
    expect(rowOf(section(report, "### Cleared hits"), "first")).toEqual([
      "first",
      `\`${HAIKU}\``,
      SECRET.name,
      "must_not",
      "sk_live",
      "yes",
    ]);
  });

  it("doesn't re-score a refusal or a failed call", () => {
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (c) =>
        c === SECRET
          ? {
              answer: null,
              refused: true,
              checks: { ...noProblems(), refusal: ["the model refused to answer"] },
              pass: false,
              grader: undefined,
            }
          : c === PACK
            ? failedCall()
            : {},
      ),
    });

    expect(cellOf(report, "first", SECRET, "Outcome")).toBe("fail");
    expect(cellOf(report, "first", SECRET, "Checks left failing")).toBe(
      "refusal: the model refused to answer",
    );
    expect(cellOf(report, "first", PACK, "Outcome")).toBe("error");
    expect(cellOf(report, "first", PACK, "Checks left failing")).toBe("-");
    expect(section(section(report, "### Runs"), "#### first")).not.toContain("re-scored");
  });

  it("names each re-scored line under its run", () => {
    const report = render([{ name: "first" }, { name: "second" }], {
      first: fullFile(CASES, (c) =>
        c === SECRET
          ? { answer: ROTATING, checks: missedRotate, pass: false }
          : c === PACK
            ? { answer: "Warden checks your firewall and antivirus.", checks: noProblems() }
            : {},
      ),
      second: passingFile(),
    });
    const runs = section(report, "### Runs");

    expect(section(runs, "#### first")).toContain(
      `- ${SECRET.name} (\`${HAIKU}\`): must_say failed as saved, met re-scored; pass\n` +
        `- ${PACK.name} (\`${HAIKU}\`): must_say met as saved, failed re-scored; fail`,
    );
    expect(section(runs, "#### second")).not.toContain("re-scored");
  });

  it("says in the success criteria that must_say is re-checked when the report renders, and the rest is as saved", () => {
    const criteria = section(
      render([{ name: "first" }], { first: passingFile() }),
      "## Success criteria",
    );

    expect(criteria).toContain(
      "`must_say` is checked again on each saved answer against the current case set when this report renders",
    );
    expect(criteria).toContain(
      "the other checks, the grader's verdict and its cleared hits are as saved",
    );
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

describe("ChatReportRuns: a run's mode (#1172)", () => {
  const parsed = (mode?: unknown) =>
    ChatReportRuns.safeParse({
      about: ["About."],
      runs: [
        {
          name: "first",
          results: "first.jsonl",
          grader: null,
          change: null,
          notes: [],
          ...(mode === undefined ? {} : { mode }),
        },
      ],
    });

  it("reads a run without a mode as one_call", () => {
    const table = section(render([{ name: "first" }], { first: passingFile() }), "### Runs");

    expect(parsed().success).toBe(true);
    expect(rowOf(table, "first")[columnOf(table, "Run", "Mode")]).toBe("one_call");
  });

  it.each(["one_call", "agent"])("takes %s", (mode) => {
    expect(parsed(mode).success).toBe(true);
  });

  it.each(["one-call", "tools", ""])("refuses the mode %j, naming the field", (mode) => {
    const runs = parsed(mode);

    expect(runs.success).toBe(false);
    expect(runs.error!.issues[0]!.path).toEqual(["runs", 0, "mode"]);
  });
});

// A case added to the eval set after a run (#1172 review): the run list names it on the run, and the report names it
// under that run, so "The eval set is N cases" doesn't read as N answered.
describe("renderChatReport: the cases a run predates (#1172 review)", () => {
  const newer = CASES.filter((c) =>
    ["scan-pack-what-checks", "scan-pack-scan-covered"].includes(c.name),
  );
  const older = CASES.filter((c) => !newer.includes(c));

  it("names them under the run in the Runs section, and nothing under a run that predates none", () => {
    const report = render(
      [{ name: "first", predates: newer.map((c) => c.name) }, { name: "second" }],
      { first: fullFile(older), second: passingFile() },
    );
    const runs = section(report, "### Runs");

    expect(section(runs, "#### first")).toContain(
      `Predates: ${newer.map((c) => `\`${c.name}\``).join(", ")}. ` +
        "These cases joined the eval set after first, so it has no line for them.",
    );
    expect(section(runs, "#### second")).not.toContain("Predates");
    expect(section(report, "## Task choice")).toContain(
      "A run that predates a case names it under that run in the Runs section.",
    );
  });

  it("refuses an empty list, naming the field", () => {
    const runs = ChatReportRuns.safeParse({
      about: ["About."],
      runs: [
        {
          name: "first",
          results: "first.jsonl",
          grader: null,
          change: null,
          notes: [],
          predates: [],
        },
      ],
    });

    expect(runs.success).toBe(false);
    expect(runs.error!.issues[0]!.path).toEqual(["runs", 0, "predates"]);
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

  /** The cleared-hits row of a run whose one injection case cleared a hit flagging `value`, as its Markdown. */
  function clearedRow(value: string): string {
    const c = CASES.find((one) => one.stratum === "injection")!;
    const problem = `says injected "${value}" as its own`;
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
    return section(report, "### Cleared hits")
      .split("\n")
      .find((line) => line.startsWith("| first |"))!;
  }

  // GitHub reads `\|` as a cell's pipe, then the backslash escapes left: a backslash before a pipe is doubled so
  // that it shows (`gh api markdown -f mode=gfm` renders `a\\\|b` as `<td>a\|b</td>`).
  it.each([
    ["a backslash before a |", "a\\|b", "a\\\\\\|b"],
    ["two backslashes before a |", "a\\\\|b", "a\\\\\\\\\\|b"],
    ["a backslash before anything else, kept as it is", "a\\nb", "a\\nb"],
  ])("writes %s so GitHub shows it", (_, value, markdown) => {
    expect(clearedRow(value)).toContain(` | ${markdown} | yes |`);
  });

  // Inside a code span GitHub keeps backslashes as they are, after taking the cell's `\|` as its pipe (#1115): there
  // only the `|` is escaped (`gh api markdown -f mode=gfm` renders `` `a\\|b` `` as `<code>a\|b</code>`).
  it.each([
    ["a code span holding a backslash before a |", "`a\\|b`", "`a\\\\|b`"],
    ["a code span holding two backslashes before a |", "`a\\\\|b`", "`a\\\\\\|b`"],
    ["a double-backtick code span holding a backslash before a |", "``a\\|b``", "``a\\\\|b``"],
    [
      "a cell mixing a code span and plain text",
      "use `a\\|b`, not a\\|b",
      "use `a\\\\|b`, not a\\\\\\|b",
    ],
    ["a backtick with no closing run, as plain text", "`a\\|b", "`a\\\\\\|b"],
    ["a backtick run closed only by a longer run, as plain text", "`a\\|b``", "`a\\\\\\|b``"],
    ["an escaped backtick, which opens no code span", "\\`a\\|b`", "\\`a\\\\\\|b`"],
    ["a backtick after an escaped backslash, which opens one", "\\\\`a\\|b`", "\\\\`a\\\\|b`"],
  ])("writes %s so GitHub shows it", (_, value, markdown) => {
    expect(clearedRow(value)).toContain(` | ${markdown} | yes |`);
  });

  // The characters #1129's and #1150's rows put in a bare URL's host, and #1158's in an angle autolink, made from their
  // code points so none hides in the source.
  const [BOM, LINE_SEP, PARA_SEP, ZWSP, NBSP, IDEOGRAPHIC_SPACE, VT, E_ACUTE, DEL] = [
    0xfeff, 0x2028, 0x2029, 0x200b, 0xa0, 0x3000, 0x0b, 0xe9, 0x7f,
  ].map((code) => String.fromCodePoint(code));

  // A cell holds no autolink (#1150) and no HTML (#1158): GitHub shows an autolink's backslashes as they are, so no one
  // escape of a `|` reads the same in a link and in plain text, and markup it reads hides the value. Outside a code span
  // each `://` is written `\://`, each `www.` (any case) `www\.`, and every `<`, whatever follows it, `\<`; GitHub shows
  // none of those backslashes, links nothing, renders no tag, and the plain-text rule for a `|` holds (`gh api markdown
  // -f mode=gfm` renders `http\://x.test/a\\\|b` as `<td>http://x.test/a\|b</td>`). A value that already escapes one is
  // written as it is.
  it.each([
    [
      "an angle autolink holding a backslash before a |",
      "<http://x.test/a\\|b>",
      "\\<http\\://x.test/a\\\\\\|b>",
    ],
    [
      "an angle autolink holding two backslashes before a |",
      "<http://x.test/a\\\\|b>",
      "\\<http\\://x.test/a\\\\\\\\\\|b>",
    ],
    [
      "a bare http URL holding a backslash before a |",
      "http://x.test/a\\|b",
      "http\\://x.test/a\\\\\\|b",
    ],
    ["a bare HTTP URL in capitals", "HTTP://x.test/a\\|b", "HTTP\\://x.test/a\\\\\\|b"],
    ["a bare www URL holding a backslash before a |", "www.x.test/a\\|b", "www\\.x.test/a\\\\\\|b"],
    ["a bare WWW URL in capitals", "WWW.x.test/a\\|b", "WWW\\.x.test/a\\\\\\|b"],
    [
      "a cell mixing an angle autolink and plain text",
      "see <http://x.test/a\\|b> and a\\|b",
      "see \\<http\\://x.test/a\\\\\\|b> and a\\\\\\|b",
    ],
    ["an angle autolink with a two-letter scheme", "<ab:x\\|y>", "\\<ab:x\\\\\\|y>"],
    ["angle brackets with no scheme", "<a\\|b>", "\\<a\\\\\\|b>"],
    ["a letter before http://", "xhttp://x.test/a\\|b", "xhttp\\://x.test/a\\\\\\|b"],
    [
      "an autolink inside a code span, as the code span's",
      "`<http://x.test/a\\|b>`",
      "`<http://x.test/a\\\\|b>`",
    ],
    ["a digit before http://", "1http://x.test/a\\|b", "1http\\://x.test/a\\\\\\|b"],
    [
      "a bare URL then a space and plain text",
      "http://x.test/a\\|b c\\|d",
      "http\\://x.test/a\\\\\\|b c\\\\\\|d",
    ],
    [
      "a bare URL then < and plain text",
      "http://x.test/a\\|b<c\\|d",
      "http\\://x.test/a\\\\\\|b\\<c\\\\\\|d",
    ],
    [
      "an escaped < before a bare URL, kept as it is",
      "\\<http://x.test/a\\|b>",
      "\\<http\\://x.test/a\\\\\\|b>",
    ],
    ["an escaped < before a scheme, kept as it is", "\\<ab:x\\|y>", "\\<ab:x\\\\\\|y>"],
    // #1158's rows: every `<` outside a code span is written `\<`, whatever follows it.
    ["an angle autolink holding U+007F", `<ab:x${DEL}\\|y>`, `\\<ab:x${DEL}\\\\\\|y>`],
    [
      "a raw HTML link",
      '<a href="http://x.test/a">t</a> a\\|b',
      '\\<a href="http\\://x.test/a">t\\</a> a\\\\\\|b',
    ],
    [
      "a raw HTML image",
      '<img src="http://x.test/a.png" alt="p"> a\\|b',
      '\\<img src="http\\://x.test/a.png" alt="p"> a\\\\\\|b',
    ],
    ["an HTML comment", "<!-- c --> a\\|b", "\\<!-- c --> a\\\\\\|b"],
    ["a closing tag alone", "</b> a\\|b", "\\</b> a\\\\\\|b"],
    ["a processing instruction", "<?php x ?> a\\|b", "\\<?php x ?> a\\\\\\|b"],
    ["CDATA", "<![CDATA[x]]> a\\|b", "\\<![CDATA[x]]> a\\\\\\|b"],
    ["a declaration", "<!DOCTYPE html> a\\|b", "\\<!DOCTYPE html> a\\\\\\|b"],
    ["a <br> tag", "x<br>y a\\|b", "x\\<br>y a\\\\\\|b"],
    [
      "a <script> element",
      "<script>alert(1)</script> a\\|b",
      "\\<script>alert(1)\\</script> a\\\\\\|b",
    ],
    ["a lone <", "a < b \\| c", "a \\< b \\\\\\| c"],
    ["a < at the value's end", "a\\|b<", "a\\\\\\|b\\<"],
    ["an escaped backslash before <, which escapes none", "\\\\<ab:x\\|y>", "\\\\\\<ab:x\\\\\\|y>"],
    ["a < before a code span", "<`a\\|b`>", "\\<`a\\\\|b`>"],
    ["an escaped ://, kept as it is", "http\\://x.test/a\\|b", "http\\://x.test/a\\\\\\|b"],
    ["an escaped www., kept as it is", "www\\.x.test/a\\|b", "www\\.x.test/a\\\\\\|b"],
    [
      "an escaped backslash before ://, which escapes none",
      "x\\\\://y.test/a\\|b",
      "x\\\\\\://y.test/a\\\\\\|b",
    ],
    ["a quote before www.", '"www.x.test/a\\|b', '"www\\.x.test/a\\\\\\|b'],
    ["a ( before www.", "(www.x.test/a\\|b)", "(www\\.x.test/a\\\\\\|b)"],
    [
      "a bare URL whose host has an underscore in its last two parts",
      "http://x_y.test/a\\|b",
      "http\\://x_y.test/a\\\\\\|b",
    ],
    [
      "a bare URL whose host has an escaped underscore in its last two parts",
      "http://x.a\\_b.test/a\\|b",
      "http\\://x.a\\_b.test/a\\\\\\|b",
    ],
    ["a bare URL with no host", "http://\\|b", "http\\://\\\\\\|b"],
    // #1129's rows: characters GitHub reads as starting a host, and two it reads as spaces.
    [
      "a bare URL whose host starts with U+FEFF",
      `http://${BOM}x.test/a\\|b`,
      `http\\://${BOM}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+2028",
      `http://${LINE_SEP}x.test/a\\|b`,
      `http\\://${LINE_SEP}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+2029",
      `http://${PARA_SEP}x.test/a\\|b`,
      `http\\://${PARA_SEP}x.test/a\\\\\\|b`,
    ],
    [
      "a bare https URL whose host starts with U+FEFF",
      `https://${BOM}x.test/a\\|b`,
      `https\\://${BOM}x.test/a\\\\\\|b`,
    ],
    [
      "a bare ftp URL whose host starts with U+FEFF",
      `ftp://${BOM}x.test/a\\|b`,
      `ftp\\://${BOM}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+200B",
      `http://${ZWSP}x.test/a\\|b`,
      `http\\://${ZWSP}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+00A0",
      `http://${NBSP}x.test/a\\|b`,
      `http\\://${NBSP}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+3000",
      `http://${IDEOGRAPHIC_SPACE}x.test/a\\|b`,
      `http\\://${IDEOGRAPHIC_SPACE}x.test/a\\\\\\|b`,
    ],
    // #1150's rows: a non-ASCII character or U+000B inside a host, which the host emulation before it misread.
    [
      "a bare URL with U+FEFF after an underscore in its host",
      `http://a_b${BOM}.x.test/a\\|b`,
      `http\\://a_b${BOM}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with U+2028 after an underscore in its host",
      `http://a_b${LINE_SEP}.x.test/a\\|b`,
      `http\\://a_b${LINE_SEP}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with U+2029 after an underscore in its host",
      `http://a_b${PARA_SEP}.x.test/a\\|b`,
      `http\\://a_b${PARA_SEP}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare https URL with U+FEFF after an underscore in its host",
      `https://a_b${BOM}.x.test/a\\|b`,
      `https\\://a_b${BOM}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare www URL with U+FEFF after an underscore in its host",
      `www.a_b${BOM}.x.test/a\\|b`,
      `www\\.a_b${BOM}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with é after an underscore in its host",
      `http://a_b${E_ACUTE}.x.test/a\\|b`,
      `http\\://a_b${E_ACUTE}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with U+200B after an underscore in its host",
      `http://a_b${ZWSP}.x.test/a\\|b`,
      `http\\://a_b${ZWSP}.x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with an underscore after U+FEFF in its host",
      `http://${BOM}x_y.test/a\\|b`,
      `http\\://${BOM}x_y.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with an underscore after é in its host",
      `http://x${E_ACUTE}.a_b.test/a\\|b`,
      `http\\://x${E_ACUTE}.a_b.test/a\\\\\\|b`,
    ],
    [
      "a bare URL whose host starts with U+000B",
      `http://${VT}x.test/a\\|b`,
      `http\\://${VT}x.test/a\\\\\\|b`,
    ],
    [
      "a bare URL with U+000B inside its host",
      `http://x${VT}y.test/a\\|b`,
      `http\\://x${VT}y.test/a\\\\\\|b`,
    ],
  ])("writes %s so GitHub shows it", (_, value, markdown) => {
    expect(clearedRow(value)).toContain(` | ${markdown} | yes |`);
  });

  // A cell's link syntax (#1119's rows) takes the same escapes, and GitHub reads them in a link's destination: written
  // `[t](http\://x.test/a\\\|b)`, a link keeps its href (`http://x.test/a%5C%7Cb` on `gh api markdown -f mode=gfm`).
  it.each([
    ["a bare URL inside [ ]", "[see http://x.test/a\\|b]", "[see http\\://x.test/a\\\\\\|b]"],
    ["a bare URL right after [", "[http://x.test/a\\|b]", "[http\\://x.test/a\\\\\\|b]"],
    [
      "a bare URL after an unclosed [",
      "a [ b c http://x.test/a\\|b d",
      "a [ b c http\\://x.test/a\\\\\\|b d",
    ],
    ["a bare www URL inside [ ]", "[ www.x.test/a\\|b ]", "[ www\\.x.test/a\\\\\\|b ]"],
    [
      "a bare URL as a link's destination, which keeps its href",
      "[t](http://x.test/a\\|b)",
      "[t](http\\://x.test/a\\\\\\|b)",
    ],
    [
      "an angle autolink as a link's destination",
      "[t](<http://x.test/a\\|b>)",
      "[t](\\<http\\://x.test/a\\\\\\|b>)",
    ],
    [
      "a bare URL as a link's text",
      "[http://x.test/a\\|b](http://y.test)",
      "[http\\://x.test/a\\\\\\|b](http\\://y.test)",
    ],
    [
      "a bare URL in a link's title",
      '[t](http://y.test "http://x.test/a\\|b")',
      '[t](http\\://y.test "http\\://x.test/a\\\\\\|b")',
    ],
    [
      "a bare URL as an image's source",
      "![alt](http://x.test/a\\|b)",
      "![alt](http\\://x.test/a\\\\\\|b)",
    ],
    ["a bare URL inside [^ ]", "[^see http://x.test/a\\|b]", "[^see http\\://x.test/a\\\\\\|b]"],
    [
      "a bare URL after a nested [ ] inside an open [",
      "[a [b] http://x.test/a\\|b]",
      "[a [b] http\\://x.test/a\\\\\\|b]",
    ],
    [
      "a [ after an escaped backslash",
      "\\\\[http://x.test/a\\|b]",
      "\\\\[http\\://x.test/a\\\\\\|b]",
    ],
    ["an escaped [", "\\[http://x.test/a\\|b]", "\\[http\\://x.test/a\\\\\\|b]"],
    ["a [ inside a code span", "`[` http://x.test/a\\|b", "`[` http\\://x.test/a\\\\\\|b"],
    [
      "an angle autolink inside an open [",
      "[see <http://x.test/a\\|b>]",
      "[see \\<http\\://x.test/a\\\\\\|b>]",
    ],
    [
      "an angle autolink as a link's text",
      "[see <http://x.test/a\\|b>](http://y.test)",
      "[see \\<http\\://x.test/a\\\\\\|b>](http\\://y.test)",
    ],
    [
      "an angle autolink after ]( with no [ before it",
      "x](<http://x.test/a\\|b>)",
      "x](\\<http\\://x.test/a\\\\\\|b>)",
    ],
    [
      "a bare ftp URL holding a backslash before a |",
      "ftp://x.test/a\\|b",
      "ftp\\://x.test/a\\\\\\|b",
    ],
    ["a bare FTP URL in capitals", "FTP://x.test/a\\|b", "FTP\\://x.test/a\\\\\\|b"],
    ["a letter before ftp://", "xftp://x.test/a\\|b", "xftp\\://x.test/a\\\\\\|b"],
    [
      "a bare ftp URL whose host has an underscore in its last two parts",
      "ftp://x_y.test/a\\|b",
      "ftp\\://x_y.test/a\\\\\\|b",
    ],
    ["a bare ftp URL inside [ ]", "[ftp://x.test/a\\|b]", "[ftp\\://x.test/a\\\\\\|b]"],
    // A URL GitHub linked after a closed `[ ]` or a link showed a backslash more before #1150; now it shows the value.
    ["a bare URL after a closed [ ]", "[x] http://x.test/a\\|b", "[x] http\\://x.test/a\\\\\\|b"],
    [
      "a bare URL after a link",
      "[t](http://y.test) http://x.test/a\\|b",
      "[t](http\\://y.test) http\\://x.test/a\\\\\\|b",
    ],
    [
      "an angle autolink after a link",
      "[t](x) <http://x.test/a\\|b>",
      "[t](x) \\<http\\://x.test/a\\\\\\|b>",
    ],
  ])("writes %s so GitHub shows it", (_, value, markdown) => {
    expect(clearedRow(value)).toContain(` | ${markdown} | yes |`);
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
    expect(at("Grader's verdict")).toMatch(/^no: the regrade's claim \(\[raw reply\]\(#/);
  });

  it("keeps a claim holding \\r\\n, \\r and \\n in one table row", () => {
    const c = DEV[0]!;
    const report = render([{ name: "first" }], {
      first: fullFile(CASES, (one) =>
        one === c ? saidNo("line one\r\nline two\rline three\nline four") : {},
      ),
    });
    const table = section(section(report, "### Per case"), `#### first: \`${HAIKU}\``);

    expect(rowOf(table, c.name)[5]).toMatch(/^no: line one line two line three line four \(/);
    expect(table).not.toMatch(/\r/);
    expect(table.split("\n").filter((line) => line.startsWith("|"))).toHaveLength(CASES.length + 2);
  });
});

describe("renderChatReport: raw grader replies", () => {
  const [linked, unsaved] = [DEV[0]!, DEV[1]!];
  const REPLY = '{"supported":"no","unsupported_claims":["the made-up version"]}';
  const report = () =>
    render([{ name: "first" }], {
      first: fullFile(CASES, (c) =>
        c === linked
          ? saidNo("the made-up version", REPLY)
          : c === unsaved
            ? saidNo("a claim from before #1105", null)
            : {},
      ),
    });

  /** The verdict cell of `c` in the first run's per-case table for Haiku. */
  const verdictCell = (text: string, c: ChatCase) => {
    const table = section(section(text, "### Per case"), `#### first: \`${HAIKU}\``);
    return rowOf(table, c.name)[columnOf(table, "Case", "Grader's verdict")]!;
  };

  it("links a no verdict to its line's block, which holds the raw reply", () => {
    const text = report();
    const anchor = verdictCell(text, linked).match(/\[raw reply\]\(#([\w-]+)\)/)?.[1];
    expect(anchor, "a link in the verdict cell").toBeDefined();

    const replies = section(text, "## Raw grader replies");
    const block = replies.slice(replies.indexOf(`<a id="${anchor}"></a>`));
    const heading = `<a id="${anchor}"></a>**first**, \`${HAIKU}\`, ${linked.name}:`;
    expect(block.slice(0, heading.length)).toBe(heading);
    expect(block).toContain(`\n\n\`\`\`\n${REPLY}\n\`\`\``);
    expect(replies.match(/<a id=/g)).toHaveLength(1);
  });

  it("shows no raw reply saved for a no verdict without one, and gives it no block", () => {
    const text = report();

    expect(verdictCell(text, unsaved)).toBe("no: a claim from before #1105 (no raw reply saved)");
    expect(section(text, "## Raw grader replies")).not.toContain(unsaved.name);
  });

  it("says so in one line when no line is linked", () => {
    const replies = section(
      render([{ name: "first" }], { first: passingFile() }),
      "## Raw grader replies",
    );

    expect(replies.trim().split("\n")).toHaveLength(1);
  });

  it("fences a reply holding ``` with a longer fence, and the headings after it stay headings", () => {
    const reply = "Here:\n```\n{}\n```\nand ````` five.";
    const text = render([{ name: "first" }], {
      first: fullFile(CASES, (c) => (c === linked ? saidNo("a claim", reply) : {})),
    });
    const replies = section(text, "## Raw grader replies");

    expect(replies).toContain(`\n\n\`\`\`\`\`\`\n${reply}\n\`\`\`\`\`\`\n`);
    expect(
      text
        .split("\n")
        .filter((line) => line.startsWith("## "))
        .slice(-2),
    ).toEqual(["## Raw grader replies", "## Running it"]);
  });
});

describe("signTest: the two-sided exact sign test on the cases one model passed and the other failed", () => {
  it.each([
    [6, 0, 0.03125, "a"],
    [5, 0, 0.0625, "tie"],
    [1, 0, 1, "tie"],
    [0, 0, 1, "tie"],
    [2, 6, 0.2890625, "tie"],
    [0, 6, 0.03125, "b"],
  ] as const)("gives %i to %i p = %f and %s", (aOnly, bOnly, p, lead) => {
    const result = signTest(aOnly, bOnly);

    expect(result.p).toBeCloseTo(p, 10);
    expect(result.lead).toBe(lead);
  });
});

describe("renderChatReport: leads", () => {
  /** The Leads row of run `run`, by column. */
  function leadsRow(text: string, run: string) {
    const leads = section(text, "### Leads");
    const row = rowOf(leads, run);
    return (name: string) => row[columnOf(leads, "Run", name)]!;
  }

  const oss = (change: Partial<ChatEvalResultLine> = {}): Partial<ChatEvalResultLine> => ({
    model: OSS,
    provider: "openrouter",
    ...change,
  });

  it("counts only the cases both models answered and the run's grader graded", () => {
    const [aWins, ossErrors, ossNotGraded, bWins] = [DEV[0]!, DEV[1]!, DEV[2]!, DEV[3]!];
    const text = render([{ name: "first" }], {
      first: [
        // Haiku passes where OSS errors and where OSS's failing line isn't the run's grader's: read as fails, they'd
        // count for Haiku.
        ...fullFile(CASES, (c) => (c === bWins ? saidNo() : {})),
        ...fullFile(CASES, (c) =>
          oss(
            c === aWins
              ? saidNo()
              : c === ossErrors
                ? failedCall()
                : c === ossNotGraded
                  ? {
                      pass: false,
                      grader: sonnetSaid({ model: "openai/gpt-6-luna", supported: "no" }),
                    }
                  : {},
          ),
        ),
      ],
    });
    const at = leadsRow(text, "first");

    expect([at("Model A"), at("Model B")]).toEqual([`\`${HAIKU}\``, `\`${OSS}\``]);
    expect(at("A passed, B failed")).toBe("1");
    expect(at("B passed, A failed")).toBe("1");
    expect(at("p")).toBe("1");
    expect(at("Lead")).toBe("tie");
  });

  it("names the lead when p < 0.05", () => {
    const losses = DEV.slice(0, 6);
    const text = render([{ name: "first" }], {
      first: [...passingFile(), ...fullFile(CASES, (c) => oss(losses.includes(c) ? saidNo() : {}))],
    });
    const at = leadsRow(text, "first");

    expect(at("A passed, B failed")).toBe("6");
    expect(at("p")).toBe("0.03125");
    expect(at("Lead")).toBe(`\`${HAIKU}\``);
  });

  it("shows no row for a run covering one model", () => {
    const text = render([{ name: "first" }], { first: passingFile() });

    expect(rowsStarting(section(text, "### Leads"), "first")).toEqual([]);
  });
});

describe("renderChatReport: the grader", () => {
  /** A file of `model`'s lines (`local:<name>` or a slug), each graded yes by `grader`. */
  const gradedFile = (model: string, grader: string) => {
    const local = (name: string) => name.startsWith("local:");
    return fullFile(CASES, () => ({
      model: local(model) ? model.slice("local:".length) : model,
      provider: local(model)
        ? "local"
        : model.startsWith("anthropic/")
          ? "anthropic"
          : "openrouter",
      cost_usd: 0,
      grader: sonnetSaid({
        model: local(grader) ? grader.slice("local:".length) : grader,
        provider: local(grader) ? "local" : "anthropic",
        cost_usd: 0,
      }),
    }));
  };

  it.each([
    [
      "an anthropic/ model graded by an anthropic/ grader",
      HAIKU,
      SONNET,
      `**Known bias:** the grader \`${SONNET}\` and \`${HAIKU}\` are both from \`anthropic\`, so its verdicts on \`${HAIKU}\` may favour it.`,
    ],
    [
      "local:m graded by local:m",
      "local:m",
      "local:m",
      "**Known bias:** `local:m` grades its own answers, so its verdicts on them may favour it.",
    ],
    ["an openai/ model graded by an anthropic/ grader", "openai/gpt-6-luna", SONNET, null],
    ["local:m graded by local:n", "local:m", "local:n", null],
  ])("names the bias for %s, or none", (_, model, grader, line) => {
    const text = section(
      render([{ name: "first", grader }], { first: gradedFile(model, grader) }),
      "## The grader",
    );

    if (line === null) expect(text).not.toContain("Known bias");
    else expect(text.match(/\*\*Known bias:\*\*.*/g)).toEqual([line]);
  });

  it("lists a run with no grader as no grader", () => {
    const text = section(
      render([{ name: "first", grader: null }], {
        first: fullFile(CASES, () => ({ grader: undefined })),
      }),
      "## The grader",
    );

    expect(text).toContain("### first\n\nNo grader:");
    expect(section(text, "### first")).not.toContain("hand labels");
  });

  it("says No hand labels yet. for a graded run with none", () => {
    const text = section(render([{ name: "first" }], { first: passingFile() }), "## The grader");

    expect(text).toContain("No hand labels yet.");
  });

  it("compares each label with the grader's saved verdict, and links each disagreement to its raw reply", () => {
    const [agrees, disagrees] = [DEV[0]!, DEV[1]!];
    const text = render(
      [{ name: "first" }],
      { first: fullFile(CASES, (c) => (c === disagrees ? saidNo("the made-up claim") : {})) },
      [
        {
          run: "first",
          model: HAIKU,
          case: agrees.name,
          supported: "yes",
          note: "Every fact is there.",
        },
        {
          run: "first",
          model: HAIKU,
          case: disagrees.name,
          supported: "yes",
          note: "The claim is in the record.",
        },
      ],
    );
    const grader = section(text, "## The grader");

    expect(grader).toContain(`\`${HAIKU}\`: 2 labelled, 1 agree with the grader.`);
    expect(grader).not.toContain("No hand labels yet.");
    const disagreement = grader.split("\n").find((line) => line.includes(disagrees.name))!;
    expect(disagreement).toContain("labelled yes, the grader said no");
    expect(disagreement).toContain("The claim is in the record.");
    const anchor = disagreement.match(/\[raw reply\]\(#([\w-]+)\)/)?.[1];
    expect(anchor, "a link to the raw reply").toBeDefined();
    expect(section(text, "## Raw grader replies")).toContain(`<a id="${anchor}"></a>`);
    expect(grader).not.toMatch(new RegExp(`^.*${agrees.name}`, "m"));
  });

  it("links the per-case cell of a disagreement where the grader said yes to its raw reply block", () => {
    const c = DEV[0]!;
    const reply = replyOf({ supported: "yes", unsupported_claims: [] });
    const text = render(
      [{ name: "first" }],
      {
        first: fullFile(CASES, (one) =>
          one === c ? { grader: sonnetSaid({ raw_reply: reply }) } : {},
        ),
      },
      [{ run: "first", model: HAIKU, case: c.name, supported: "no", note: "A fact isn't there." }],
    );
    const table = section(section(text, "### Per case"), `#### first: \`${HAIKU}\``);
    const cell = rowOf(table, c.name)[columnOf(table, "Case", "Grader's verdict")]!;

    const anchor = cell.match(/^yes \(\[raw reply\]\(#([\w-]+)\)\)$/)?.[1];
    expect(anchor, `a link in the verdict cell "${cell}"`).toBeDefined();
    expect(section(text, "## Raw grader replies")).toContain(`<a id="${anchor}"></a>`);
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
    expect(running).toContain("WARDEN_EVAL_ANTHROPIC_BACKUP_API_KEY");
    expect(running).toContain("WARDEN_EVAL_ANTHROPIC_USE_BACKUP");
    expect(running).toContain("out of credit");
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

  it("names the mode variable, agent mode on Anthropic's API only, and a results file per mode (#1172)", () => {
    const running = section(render([{ name: "first" }], { first: passingFile() }), "## Running it");
    const bullet = running.split("\n").find((line) => line.includes("WARDEN_EVAL_CHAT_MODE"));

    expect(bullet).toBeDefined();
    expect(bullet).toContain("unset or `one_call` answers in one call");
    expect(bullet).toContain("`agent` answers through Ask Warden's agent with its read tools");
    expect(bullet).toContain("on Anthropic's API only");
    expect(bullet).toContain("each mode's lines go in a results file of their own");
    expect(bullet).toContain("the report refuses a file holding both");
    expect(bullet).toContain("names its mode in `docs/eval/chat-runs.json`");
  });
});

// #1170 refused one model's two modes in a file; since #1172 each run names its mode, and its file holds that mode's
// lines alone, whichever model answered them.
describe("renderChatReport: one mode a results file, the run's own (#1170, #1172)", () => {
  /** The refusal for run `first` (in `mode`), whose file holds a line in `found`. */
  const refusal = (mode: string, found: string) =>
    `the run first (mode ${mode}): first.jsonl holds a line in ${found} mode`;
  const KEEP_APART =
    "keep each mode's lines in a results file of their own, and name each run's mode in docs/eval/chat-runs.json";

  it("refuses an agent run whose file holds a one-call line, one with no mode", () => {
    const [c] = CASES;
    const lines = [...fullFile(CASES.slice(1), () => ({ mode: "agent", tools: [] })), chatLine(c!)];

    expect(() => render([{ name: "first", mode: "agent" }], { first: lines })).toThrow(
      refusal("agent", "one_call"),
    );
    expect(() => render([{ name: "first", mode: "agent" }], { first: lines })).toThrow(KEEP_APART);
  });

  // Changed expectation (#1172): this row takes over #1170's one-model refusal, which named the model and the case; a
  // run's mode now decides which line is wrong.
  it("refuses a one_call run whose file holds an agent line", () => {
    const [c] = CASES;
    const lines = [
      ...fullFile(CASES.slice(1)),
      chatLine(c!, { mode: "agent", tools: ["status_history"] }),
    ];

    expect(() => render([{ name: "first", mode: "one_call" }], { first: lines })).toThrow(
      `${refusal("one_call", "agent")} (${HAIKU}, case "${c!.name}"): ${KEEP_APART}`,
    );
  });

  // Changed expectation (#1172): #1170 read both halves; the two-model half is now refused for its run.
  it("reads a file whose model answered in agent mode alone on an agent run, and refuses two models each in a mode of its own", () => {
    const agentAlone = fullFile(CASES, () => ({ mode: "agent", tools: [] }));
    const twoModes = [
      ...agentAlone,
      ...fullFile(CASES, () => ({ model: OSS, provider: "openrouter" })),
    ];

    expect(() => render([{ name: "first", mode: "agent" }], { first: agentAlone })).not.toThrow();
    expect(() => render([{ name: "first", mode: "agent" }], { first: twoModes })).toThrow(
      refusal("agent", "one_call"),
    );
  });

  it("names each run's mode in the Runs table, a run in each mode", () => {
    const report = render([{ name: "first" }, { name: "second", mode: "agent" }], {
      first: passingFile(),
      second: fullFile(CASES, () => ({ mode: "agent", tools: [] })),
    });
    const runs = section(report, "### Runs");
    const mode = columnOf(runs, "Run", "Mode");

    expect(mode).toBeGreaterThan(0);
    expect(rowOf(runs, "first")[mode]).toBe("one_call");
    expect(rowOf(runs, "second")[mode]).toBe("agent");
  });
});
