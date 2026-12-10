// The Team's Findings as the server stores them, and the orders and counts the Findings page shows them in.
import {
  CoverageSummaryBody,
  FindingsBody,
  RuleTopic,
  Severity,
  type Asset,
  type Finding,
  type FindingsView,
  type Product,
  type RuleCoverage,
} from "@warden/contracts";
import { callWarden, parsed, type GetToken, type Refused } from "./api.ts";
import { listed } from "./list-words.ts";

export type FindingsResult =
  /** Every Finding of `team`, the Team the server answered about. */
  | { kind: "findings"; team: string; findings: Finding[] }
  /** 403: the session has no Team (its active Organization went away). */
  | { kind: "no-team" }
  /** 409: the Organization has no Team row, as it wasn't created on Warden. */
  | { kind: "team-not-opened" }
  | Refused;

export async function fetchFindings(getToken: GetToken): Promise<FindingsResult> {
  const res = await callWarden(getToken, "/api/findings");
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, FindingsBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "findings", ...body };
}

/** What the Team's last Guard Scan checked, as What Warden checked shows it (spec #1275, story 10). */
export type LastScan = NonNullable<CoverageSummaryBody["last_scan"]>;

export type CoverageResult =
  /** What `team`'s last Guard Scan checked, the Team the server answered about; null before its first. */
  { kind: "coverage"; team: string; last_scan: LastScan | null } | Refused;

/**
 * `GET /api/guard/coverage`. What Warden checked is a pointer, not a notice, so every answer it can't show (a 403, a
 * 409, a 5xx, a body that doesn't parse) reads as not answering, and the block shows nothing.
 */
export async function fetchCoverage(getToken: GetToken): Promise<CoverageResult> {
  const res = await callWarden(getToken, "/api/guard/coverage");
  if (!(res instanceof Response)) return res;
  const body = await parsed(res, CoverageSummaryBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "coverage", ...body };
}

/**
 * A Rule topic's words in a sentence; its name over its Rules is the same, capitalised. Scan progress's "Checking for"
 * says them too.
 */
export const TOPIC_WORDS: Record<RuleTopic, string> = {
  secrets: "secrets",
  agent_permissions: "agent permissions",
  agent_tools: "agent tools",
};

const capitalised = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** "1 Repo", "2 Repos". */
const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Found on any Repo. */
const isFound = (rule: RuleCoverage) => rule.found.length > 0;
/** Passed on every Repo: none found and none left unchecked (a skipped or part-read Repo is never passed). */
const isPassed = (rule: RuleCoverage) =>
  rule.passed.length > 0 && rule.found.length === 0 && rule.not_checked.length === 0;

/** The topics the last Scan's Rules fall under, in Default Pack order, each with its Rules in the answer's order. */
export function rulesByTopic(
  scan: LastScan,
): { topic: RuleTopic; name: string; rules: RuleCoverage[] }[] {
  return RuleTopic.options.flatMap((topic) => {
    const rules = scan.rules.filter((rule) => rule.topic === topic);
    return rules.length === 0 ? [] : [{ topic, name: capitalised(TOPIC_WORDS[topic]), rules }];
  });
}

/** What Warden checked's counts of the last Scan: its four cells, and the Rules neither passed nor found. */
export type CheckedTotals = {
  repos: number;
  rules: number;
  /** Rules passed on every Repo. */
  passed: number;
  /** Rules found on any Repo. */
  found: number;
  /** Rules neither passed nor found: a skipped or part-read Repo is never passed. */
  notFullyChecked: number;
};

export function checkedTotals(scan: LastScan): CheckedTotals {
  const found = scan.rules.filter(isFound).length;
  const passed = scan.rules.filter(isPassed).length;
  return {
    repos: scan.repos.length,
    rules: scan.rules.length,
    passed,
    found,
    notFullyChecked: scan.rules.length - found - passed,
  };
}

/** "Last Scan: 3 Repos, 8 Rules in secrets, agent permissions and agent tools." */
function scanCounted(scan: LastScan): string {
  const topics = rulesByTopic(scan).map(({ topic }) => TOPIC_WORDS[topic]);
  const inTopics = topics.length === 0 ? "" : ` in ${listed(topics)}`;
  return `Last Scan: ${counted(scan.repos.length, "Repo")}, ${counted(scan.rules.length, "Rule")}${inTopics}.`;
}

/**
 * What Warden checked's line under its cells (spec #1448, story 8): "Last Scan: 1 Repo, 3 Rules in secrets and agent
 * permissions.", then " 1 not fully checked." when some Rules are neither passed nor found, as that count has no cell.
 */
export function scanLine(scan: LastScan): string {
  const { notFullyChecked } = checkedTotals(scan);
  const notFully = notFullyChecked === 0 ? "" : ` ${notFullyChecked} not fully checked.`;
  return `${scanCounted(scan)}${notFully}`;
}

/**
 * The last Scan in one sentence, as Me's first-day path says it: "Last Scan: 3 Repos, 8 Rules in secrets, agent
 * permissions and agent tools. 6 passed, 2 found something." with ", 1 not fully checked" before the full stop when
 * some Rules are neither.
 */
export function checkedLine(scan: LastScan): string {
  const { passed, found, notFullyChecked } = checkedTotals(scan);
  const notFully = notFullyChecked === 0 ? "" : `, ${notFullyChecked} not fully checked`;
  return `${scanCounted(scan)} ${passed} passed, ${found} found something${notFully}.`;
}

/**
 * A Rule under its topic: its title, then where it was found, passed and not checked, a part with no Repos left out:
 * "<title>: found on acme/planner · passed on 2 Repos · not checked on acme/robot-arm". Repos by their label.
 */
export function ruleLine(rule: RuleCoverage, products: readonly Product[] | null): string {
  const named = (repos: readonly Asset[]) =>
    listed(repos.map((repo) => assetLabel(repo, products)));
  const parts = [
    rule.found.length > 0 ? `found on ${named(rule.found)}` : null,
    rule.passed.length > 0 ? `passed on ${counted(rule.passed.length, "Repo")}` : null,
    rule.not_checked.length > 0 ? `not checked on ${named(rule.not_checked)}` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? rule.title : `${rule.title}: ${parts.join(" · ")}`;
}

const severityRank = (severity: Severity) => Severity.options.indexOf(severity);

/** Most urgent first: Critical, High, Medium, Low, then by title (ignoring case and accents), then by id. */
function byUrgency(a: Finding, b: Finding): number {
  return (
    severityRank(a.severity) - severityRank(b.severity) ||
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** The five most urgent Open Findings: the page's "Start here". Filters never change them. */
export function topFive(findings: readonly Finding[]): Finding[] {
  return findings
    .filter((f) => f.status === "open")
    .sort(byUrgency)
    .slice(0, 5);
}

/** The Findings that match `view`'s Status, Severity and module, most urgent first. */
export function inView(findings: readonly Finding[], view: FindingsView): Finding[] {
  return findings
    .filter(
      (f) =>
        (view.status === "all" || f.status === view.status) &&
        (view.severity === "all" || f.severity === view.severity) &&
        (view.module === "all" || f.module === view.module),
    )
    .sort(byUrgency);
}

/** The page's one-line summary: "7 open Findings, 2 Critical". */
export function summaryLine(findings: readonly Finding[]): string {
  if (findings.length === 0) {
    return "No Findings yet: they appear after the first Scan or Spot run.";
  }
  const open = findings.filter((f) => f.status === "open");
  if (open.length === 0) return "Nothing open.";
  const critical = open.filter((f) => f.severity === "critical").length;
  const count = `${open.length} open ${open.length === 1 ? "Finding" : "Findings"}`;
  return critical === 0 ? count : `${count}, ${critical} Critical`;
}

/** A Finding's id as the page shows it: its first 8 characters (the start of its UUID). */
export const shortId = (id: string) => id.slice(0, 8);

/**
 * A Product Asset's Product name when `products` (null: not loaded, or refused) holds its id; null for any other Asset,
 * or a ref no Product has (the demo's made-up `shop`, a deleted Product).
 */
export function productName(asset: Asset, products: readonly Product[] | null): string | null {
  if (asset.kind !== "product") return null;
  return products?.find((p) => p.id === asset.ref)?.name ?? null;
}

/** A Device Asset's words when the page can't name it (`deviceName`): never its UUID. */
export const A_DEVICE = "a Device";

/**
 * An Asset's words: its Product's name (`productName`); a Device's name (`deviceName`), or "a Device" without one;
 * otherwise its ref as it is.
 */
export function assetLabel(
  asset: Asset,
  products: readonly Product[] | null,
  deviceName: string | null = null,
): string {
  if (asset.kind === "device") return deviceName ?? A_DEVICE;
  return productName(asset, products) ?? asset.ref;
}
