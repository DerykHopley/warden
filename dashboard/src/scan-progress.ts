// Scan progress (spec #1275, story 8): what the panel under Scan now says about one Scan, from the progress its body
// carries (`ScanBody.progress`). Pure, so Me's Scan step can show the same panel.
import {
  assetKey,
  RuleTopic,
  type DoneAsset,
  type DoneAssetOutcome,
  type ScanBody,
} from "@warden/contracts";
import { TOPIC_WORDS } from "./findings.ts";
import { listed } from "./list-words.ts";

/**
 * One Repo of the Scan: its asset key (`assetKey`), its mark (hidden from screen readers), its ref, its words or null
 * for none, and its outcome once done (null before), so only a Repo read in full draws its ✓ as clean.
 */
export type ProgressLine = {
  key: string;
  mark: "✓" | "–" | "…" | "·";
  ref: string;
  words: string | null;
  outcome: DoneAssetOutcome | null;
};

export type ScanProgressView = {
  /** The panel's first line, which a screen reader hears change. */
  headline: string;
  /** The Repos done: the bar's value. */
  done: number;
  /** The Repos in the Scan: the bar's most. */
  total: number;
  /** The bar's value in words: "1 of 3 Repos". */
  valueText: string;
  /** How full the bar is, 0 to 1: the Repos done, plus half a Repo while one is being read, over the total. */
  fill: number;
  /** One per Repo of the Scan, in its `assets` order. */
  lines: ProgressLine[];
  /** "Checking for: secrets, agent permissions and agent tools." */
  checkingFor: string;
};

/** "1 Repo", "3 Repos": a count over the total, its word for the total. */
const ofRepos = (n: number, total: number) => `${n} of ${total} ${total === 1 ? "Repo" : "Repos"}`;

/** "1 Finding", "3 Findings". */
const findings = (n: number) => `${n} ${n === 1 ? "Finding" : "Findings"}`;

/** A done Repo's mark and words: a skipped or part-read Repo's 0 is never "clean", as it wasn't read in full. */
function doneLine({ outcome, found }: DoneAsset): Pick<ProgressLine, "mark" | "words"> {
  switch (outcome) {
    case "read":
      return { mark: "✓", words: found === 0 ? "clean" : findings(found) };
    case "partial":
      return {
        mark: "✓",
        words: `partly read: ${found === 0 ? "nothing found" : findings(found)}`,
      };
    case "skipped":
      return { mark: "–", words: "not read" };
    case "dropped":
      return { mark: "–", words: "no longer in the Team" };
  }
}

/** Every Rule topic, in `RuleTopic`'s order, so a new topic shows here with no change. */
const CHECKING_FOR = `Checking for: ${listed(RuleTopic.options.map((topic) => TOPIC_WORDS[topic]))}.`;

/**
 * The panel's words for `scan`. Its Repos are its `assets`: a progress entry naming any other Repo is left out of the
 * lines and the count (the server refuses those, but the panel never counts past the total). An ended Scan has no
 * current Repo, so a failed Scan's Repos not reached keep "·".
 */
export function scanProgressView(scan: ScanBody): ScanProgressView {
  const inScan = new Set(scan.assets.map(assetKey));
  const finished = new Map<string, DoneAsset>();
  for (const entry of scan.progress.done) {
    const key = assetKey(entry.asset);
    if (inScan.has(key) && !finished.has(key)) finished.set(key, entry);
  }
  // Only a running Scan reads a Repo now, and only one of its own it hasn't finished.
  const { current } = scan.progress;
  const reading =
    scan.state === "running" &&
    current !== null &&
    inScan.has(assetKey(current)) &&
    !finished.has(assetKey(current))
      ? current
      : null;
  const total = scan.assets.length;
  const done = finished.size;

  const lines = scan.assets.map((asset): ProgressLine => {
    const key = assetKey(asset);
    const entry = finished.get(key);
    if (entry !== undefined) {
      return { key, ref: asset.ref, ...doneLine(entry), outcome: entry.outcome };
    }
    if (reading !== null && key === assetKey(reading)) {
      return { key, mark: "…", ref: asset.ref, words: "checking", outcome: null };
    }
    return { key, mark: "·", ref: asset.ref, words: null, outcome: null };
  });

  return {
    headline: headline(scan, done, total, reading?.ref ?? null),
    done,
    total,
    valueText: ofRepos(done, total),
    fill: total === 0 ? 0 : (done + (reading === null ? 0 : 0.5)) / total,
    lines,
    checkingFor: CHECKING_FOR,
  };
}

function headline(scan: ScanBody, done: number, total: number, current: string | null): string {
  switch (scan.state) {
    case "queued":
      return "Starting the Scan…";
    case "running":
      if (current !== null) return `Checking ${current} · ${ofRepos(done + 1, total)}`;
      return done === 0 ? "Starting the Scan…" : `Checked ${ofRepos(done, total)}`;
    case "done":
      return "Scan done.";
    case "failed":
      return `The Scan failed after ${ofRepos(done, total)}.`;
  }
}
