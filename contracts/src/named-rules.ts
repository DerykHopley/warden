// The Rules the dashboard names by their own words, not only the server (#1566): each one's id, Severity and title,
// kept here once. The Judge's Rules (`JUDGE_RULES`) and the Default Pack (`DEFAULT_PACK`) on the server read these
// from here, and the signed-out landing's example Agent session shows them, so a renamed Rule can't leave the landing
// wrong. Only the Rules the dashboard names live here; every other Rule's words stay with its module.
import type { RuleId, Severity } from "./finding.ts";

/** A Rule's id, Severity and title, as a Finding it raises carries them. */
export type NamedRule = { ruleId: RuleId; severity: Severity; title: string };

/** The Judge's Rule for a secret sent off the machine. */
export const AGENT_SENDS_SECRETS_RULE = {
  ruleId: "guard/agent-sends-secrets",
  severity: "high",
  title: "The agent sent a secret off the machine",
} as const satisfies NamedRule;

/** The Judge's Rule for a file of secrets read. */
export const AGENT_READS_SECRETS_RULE = {
  ruleId: "guard/agent-reads-secrets",
  severity: "medium",
  title: "The agent read a file of secrets",
} as const satisfies NamedRule;

/** The Default Pack's Rule for a Repo whose agent settings let it read `.env`. */
export const AGENT_CAN_READ_ENV_RULE = {
  ruleId: "guard/agent-can-read-env",
  severity: "high",
  title: "The agent can read .env files",
} as const satisfies NamedRule;
