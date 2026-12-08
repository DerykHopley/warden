// The Findings page: `GET /api/findings`'s answer, and the page's view state as its URL carries it
// (`/findings?status=fixed&severity=high&module=patch&finding=<id>`).
import { z } from "zod";
import { Proposal } from "./decisions.ts";
import {
  Asset,
  DateTime,
  Finding,
  Id,
  Module,
  RuleId,
  Severity,
  Status,
  Title,
} from "./finding.ts";
import { AuditAnswer } from "./vouch.ts";

/**
 * `GET /api/findings`: every Finding of the session's Team, and that Team's id, so the page can tell an answer about a
 * Team the person just switched away from. The page filters them; the server doesn't.
 */
export const FindingsBody = z.object({ team: Id, findings: z.array(Finding) });
export type FindingsBody = z.infer<typeof FindingsBody>;

/** What a Default Pack Rule checks for, in a word: the topics What Warden checked groups its Rules by (spec #1275). */
export const RuleTopic = z.enum(["secrets", "agent_permissions", "agent_tools"]);
export type RuleTopic = z.infer<typeof RuleTopic>;

/**
 * One Default Pack Rule on each of the last Guard Scan's Repos, each Repo in exactly one list: `found` when the Scan saw
 * a Finding of it there (whatever its Status now), `passed` when it covered the pair and saw none, `not_checked` when
 * it didn't cover the pair (a Repo it skipped, or read only in part).
 */
export const RuleCoverage = z.object({
  rule_id: RuleId,
  topic: RuleTopic,
  title: Title,
  found: z.array(Asset),
  passed: z.array(Asset),
  not_checked: z.array(Asset),
});
export type RuleCoverage = z.infer<typeof RuleCoverage>;

/**
 * `GET /api/guard/coverage`: what the session's Team's last Guard Scan checked, and that Team's id, as in
 * `FindingsBody`. `last_scan` is null before the Team's first applied Guard Scan; otherwise its Repos, by ref, and the
 * Default Pack Rules it covered or saw a Finding for, in the Pack's order.
 */
export const CoverageSummaryBody = z.object({
  team: Id,
  last_scan: z
    .object({
      id: Id,
      started_at: DateTime,
      repos: z.array(Asset),
      rules: z.array(RuleCoverage),
    })
    .nullable(),
});
export type CoverageSummaryBody = z.infer<typeof CoverageSummaryBody>;

/**
 * A Team's Level on the journey (GLOSSARY.md), read from what it has set up: Quick, then Standard (the agent hook and
 * the Judge), then Audit-ready (a Catalogue on, with every one of its Controls reviewed). In order, lowest first.
 */
export const Level = z.enum(["quick", "standard", "audit_ready"]);
export type Level = z.infer<typeof Level>;

const Count = z.number().int().nonnegative();

/**
 * The Team's Agent sessions over the Overview's `period_days` (spec #225, story 12): whether the hook sent an event in
 * it, how many sessions the Judge judged in it, whatever their outcome, and how many of those need human review.
 */
export const AgentSessionActivity = z.object({
  hook_active: z.boolean(),
  judged: Count,
  needs_human_review: Count,
});
export type AgentSessionActivity = z.infer<typeof AgentSessionActivity>;

/**
 * `GET /api/overview`: the session's Team (as in `FindingsBody`), its Level, its latest Scan, and the trend over the
 * last `period_days`: Open Findings then and now, and the Fix rate (`fixed` of `of`, so never over 100%). `audit` is
 * Vouch's answer to "Are we ready for the audit?"; `agent_sessions` the hook's and the Judge's activity over the period.
 */
export const OverviewBody = z.object({
  team: Id,
  level: Level,
  audit: AuditAnswer,
  agent_sessions: AgentSessionActivity,
  /** The latest Scan's `started_at` (Spot runs don't count); null before the first Scan. */
  last_scan_at: DateTime.nullable(),
  /** Each module's own latest Scan's `started_at`, the same way: an Admin's first day reads Guard's and Patch's (#945). */
  last_scan_at_by_module: z.object({
    guard: DateTime.nullable(),
    patch: DateTime.nullable(),
    vouch: DateTime.nullable(),
  }),
  /** Whether the Team has any Finding at all, whatever its Status. */
  has_findings: z.boolean(),
  period_days: z.number().int().positive(),
  /** Findings Open at the start of the period. */
  open_at_start: Count,
  /** Findings Open now. */
  open_now: Count,
  /**
   * `of`: Findings Open at the start, or opened or reopened during the period, each once. `fixed`: those of them that
   * moved into Fixed during it and are still Fixed, with no Unconfirmed fix. A Finding merged into another counts in
   * neither.
   */
  fix_rate: z.object({ fixed: Count, of: Count }),
});
export type OverviewBody = z.infer<typeof OverviewBody>;

/**
 * A pending Proposal, and whether it is stale: its Finding has changed since it was asked (a history row later than
 * its `requested_at`), so approving it would be refused with 409. It can still be rejected.
 */
export const PendingProposal = Proposal.extend({ stale: z.boolean() });
export type PendingProposal = z.infer<typeof PendingProposal>;

/**
 * `GET /api/proposals`: the session's Team's pending Proposals, oldest first, and that Team's id, as in
 * `FindingsBody`. Approved and rejected Proposals aren't listed.
 */
export const ProposalsBody = z.object({ team: Id, proposals: z.array(PendingProposal) });
export type ProposalsBody = z.infer<typeof ProposalsBody>;

const ALL = "all";

/** Each field's value when the URL doesn't name one, or names one this field doesn't know. */
export const FINDINGS_VIEW_DEFAULTS = { status: "open", severity: ALL, module: ALL } as const;

/**
 * The Findings page's view: which Status, Severity and module the table shows (each one value, or `all`), and the
 * focused Finding's id. Parse a URL query's fields with it (`Object.fromEntries(searchParams)`): a field missing, or
 * holding a value it doesn't know, takes its default, and the other fields keep theirs. Values are the contracts' own
 * enum values, in lower case.
 */
export const FindingsView = z.object({
  status: z.enum([...Status.options, ALL]).catch(FINDINGS_VIEW_DEFAULTS.status),
  severity: z.enum([...Severity.options, ALL]).catch(FINDINGS_VIEW_DEFAULTS.severity),
  module: z.enum([...Module.options, ALL]).catch(FINDINGS_VIEW_DEFAULTS.module),
  finding: Id.optional().catch(undefined),
});
export type FindingsView = z.infer<typeof FindingsView>;

/** The page path for `view`: only the fields that differ from their defaults, in the order status, severity, module,
 * finding. Parsing its query with `FindingsView` gives `view` back. */
export function findingsViewPath(view: FindingsView): string {
  const query = new URLSearchParams();
  for (const field of ["status", "severity", "module"] as const) {
    if (view[field] !== FINDINGS_VIEW_DEFAULTS[field]) query.set(field, view[field]);
  }
  if (view.finding !== undefined) query.set("finding", view.finding);
  const search = query.toString();
  return search === "" ? "/findings" : `/findings?${search}`;
}
