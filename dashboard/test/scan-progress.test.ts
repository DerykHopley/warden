// @vitest-environment node
// Scan progress (spec #1275, story 8), below the page: what the panel under Scan now says for one Scan, from the
// progress `GET /api/repos` answers on each Repo's last Scan: the first line, the bar, and one line per Repo.
import {
  assetKey,
  RuleTopic,
  type DoneAsset,
  type DoneAssetOutcome,
  type ScanBody,
  type ScanState,
} from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { listed } from "../src/list-words.ts";
import { TOPIC_WORDS } from "../src/findings.ts";
import { scanProgressView, type ScanProgressView } from "../src/scan-progress.ts";

const ref = (name: string) => `https://github.com/acme/${name}`;
const repo = (name: string) => ({ kind: "repo" as const, ref: ref(name) });
const ROBOT_ARM = repo("robot-arm");
const PLANNER = repo("planner");
const DOCS_SITE = repo("docs-site");
const THREE = [ROBOT_ARM, PLANNER, DOCS_SITE];

const done = (
  asset: ReturnType<typeof repo>,
  outcome: DoneAssetOutcome = "read",
  found = 0,
): DoneAsset => ({ asset, outcome, found });

/** A Guard Scan of `assets` in `state`, with `current` and `finished` as its progress. */
function scan(
  state: ScanState,
  {
    assets = THREE,
    current = null,
    finished = [],
  }: {
    assets?: ReturnType<typeof repo>[];
    current?: ReturnType<typeof repo> | null;
    finished?: DoneAsset[];
  } = {},
): ScanBody {
  return {
    id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
    module: "guard",
    state,
    assets,
    rules: ["guard/secret-in-repo"],
    queued_at: "2026-12-08T09:00:00.000Z",
    started_at: state === "queued" ? null : "2026-12-08T09:00:20.000Z",
    ended_at: state === "done" || state === "failed" ? "2026-12-08T09:01:00.000Z" : null,
    progress: { current, done: finished },
  };
}

type Line = [mark: string, name: string, words: string | null];
type Row = {
  name: string;
  scan: ScanBody;
  headline: string;
  /** Repos done, the total, the bar's words, and its fill (0 to 1). */
  bar: [done: number, total: number, words: string, fill: number];
  lines: Line[];
};

const NOT_REACHED = (name: string): Line => ["·", name, null];

const ROWS: Row[] = [
  {
    name: "queued",
    scan: scan("queued"),
    headline: "Starting the Scan…",
    bar: [0, 3, "0 of 3 Repos", 0],
    lines: [NOT_REACHED("robot-arm"), NOT_REACHED("planner"), NOT_REACHED("docs-site")],
  },
  {
    name: "running with nothing done and no current Repo",
    scan: scan("running"),
    headline: "Starting the Scan…",
    bar: [0, 3, "0 of 3 Repos", 0],
    lines: [NOT_REACHED("robot-arm"), NOT_REACHED("planner"), NOT_REACHED("docs-site")],
  },
  {
    name: "running with the second of three Repos current",
    scan: scan("running", { current: PLANNER, finished: [done(ROBOT_ARM, "read", 1)] }),
    headline: `Checking ${ref("planner")} · 2 of 3 Repos`,
    bar: [1, 3, "1 of 3 Repos", 1.5 / 3],
    lines: [
      ["✓", "robot-arm", "1 Finding"],
      ["…", "planner", "checking"],
      NOT_REACHED("docs-site"),
    ],
  },
  {
    name: "running between two Repos",
    scan: scan("running", { finished: [done(ROBOT_ARM, "read", 3)] }),
    headline: "Checked 1 of 3 Repos",
    bar: [1, 3, "1 of 3 Repos", 1 / 3],
    lines: [["✓", "robot-arm", "3 Findings"], NOT_REACHED("planner"), NOT_REACHED("docs-site")],
  },
  {
    name: "done, read with 0 and with 2 found, and dropped",
    scan: scan("done", {
      finished: [done(ROBOT_ARM, "read", 0), done(DOCS_SITE, "dropped"), done(PLANNER, "read", 2)],
    }),
    headline: "Scan done.",
    bar: [3, 3, "3 of 3 Repos", 1],
    lines: [
      ["✓", "robot-arm", "clean"],
      ["✓", "planner", "2 Findings"],
      ["–", "docs-site", "no longer in the Team"],
    ],
  },
  {
    name: "done, partial with 0 and with 2 found, and skipped (none reads clean)",
    scan: scan("done", {
      finished: [
        done(ROBOT_ARM, "partial", 0),
        done(PLANNER, "partial", 2),
        done(DOCS_SITE, "skipped"),
      ],
    }),
    headline: "Scan done.",
    bar: [3, 3, "3 of 3 Repos", 1],
    lines: [
      ["✓", "robot-arm", "partly read: nothing found"],
      ["✓", "planner", "partly read: 2 Findings"],
      ["–", "docs-site", "not read"],
    ],
  },
  {
    name: "failed after one of three",
    scan: scan("failed", { finished: [done(ROBOT_ARM, "partial", 1)] }),
    headline: "The Scan failed after 1 of 3 Repos.",
    bar: [1, 3, "1 of 3 Repos", 1 / 3],
    lines: [
      ["✓", "robot-arm", "partly read: 1 Finding"],
      NOT_REACHED("planner"),
      NOT_REACHED("docs-site"),
    ],
  },
  {
    name: "failed before any",
    scan: scan("failed"),
    headline: "The Scan failed after 0 of 3 Repos.",
    bar: [0, 3, "0 of 3 Repos", 0],
    lines: [NOT_REACHED("robot-arm"), NOT_REACHED("planner"), NOT_REACHED("docs-site")],
  },
  {
    name: "a one-Repo Scan",
    scan: scan("running", { assets: [PLANNER], current: PLANNER }),
    headline: `Checking ${ref("planner")} · 1 of 1 Repo`,
    bar: [0, 1, "0 of 1 Repo", 0.5],
    lines: [["…", "planner", "checking"]],
  },
  {
    name: "a one-Repo Scan, failed",
    scan: scan("failed", { assets: [PLANNER] }),
    headline: "The Scan failed after 0 of 1 Repo.",
    bar: [0, 1, "0 of 1 Repo", 0],
    lines: [NOT_REACHED("planner")],
  },
  {
    // The server refuses these, but the dashboard never counts past the total.
    name: "a done entry, and a current Repo, outside the Scan's assets",
    scan: scan("running", {
      assets: [ROBOT_ARM, PLANNER],
      current: repo("elsewhere"),
      finished: [done(repo("stranger"), "read", 4), done(ROBOT_ARM, "read", 0)],
    }),
    headline: "Checked 1 of 2 Repos",
    bar: [1, 2, "1 of 2 Repos", 1 / 2],
    lines: [["✓", "robot-arm", "clean"], NOT_REACHED("planner")],
  },
];

/** The view as a row states it: refs by their last part, so the rows stay readable. */
const asRow = (view: ScanProgressView) => ({
  headline: view.headline,
  bar: [view.done, view.total, view.valueText, view.fill],
  lines: view.lines.map((line): Line => [
    line.mark,
    line.ref.replace("https://github.com/acme/", ""),
    line.words,
  ]),
});

describe("scanProgressView", () => {
  it.each(ROWS)("$name", ({ scan: given, headline, bar, lines }) => {
    const view = asRow(scanProgressView(given));
    expect(view.headline).toBe(headline);
    expect(view.bar.slice(0, 3)).toEqual(bar.slice(0, 3));
    expect(view.bar[3]).toBeCloseTo(bar[3]);
    expect(view.lines).toEqual(lines);
  });

  it("never reads a skipped Repo, or a part-read one with nothing found, as clean", () => {
    const view = scanProgressView(
      scan("done", {
        assets: [ROBOT_ARM, PLANNER],
        finished: [done(ROBOT_ARM, "skipped"), done(PLANNER, "partial", 0)],
      }),
    );
    for (const line of view.lines) expect(line.words).not.toMatch(/clean/);
  });

  it("keys each line by its Repo's asset key, and carries a done Repo's outcome (null before it's done)", () => {
    const view = scanProgressView(
      scan("running", {
        current: PLANNER,
        finished: [done(ROBOT_ARM, "partial", 1)],
      }),
    );

    expect(view.lines.map((line) => [line.key, line.outcome])).toEqual([
      [assetKey(ROBOT_ARM), "partial"],
      [assetKey(PLANNER), null],
      [assetKey(DOCS_SITE), null],
    ]);
  });

  it("says what it checks for: every RuleTopic, in its order, in What Warden checked's words", () => {
    const words = RuleTopic.options.map((topic) => TOPIC_WORDS[topic]);

    expect(scanProgressView(scan("running")).checkingFor).toBe(`Checking for: ${listed(words)}.`);
    expect(scanProgressView(scan("done")).checkingFor).toBe(
      "Checking for: secrets, agent permissions and agent tools.",
    );
  });
});
