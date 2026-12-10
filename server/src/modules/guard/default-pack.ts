// The Default Pack (GLOSSARY: Pack), as data: the Rules a Guard Scan checks at Quick, each with its Severity, the
// title a Finding shows, and a one-line fix. The fix goes in the evidence summary, as a new Finding field would change
// the Finding format.
import {
  AGENT_CAN_READ_ENV_RULE,
  type RuleId,
  type RuleTopic,
  type Severity,
} from "@warden/contracts";

export type PackRule = {
  ruleId: RuleId;
  /** What the Rule checks for, in a word: What Warden checked groups the Rules by it (spec #1275). */
  topic: RuleTopic;
  severity: Severity;
  title: string;
  /** What to do about it, in one line: the last sentence of each Finding's evidence summary. */
  fix: string;
};

export const SECRET_IN_REPO = "guard/secret-in-repo";
export const SECRET_IN_AGENT_SETTINGS = "guard/secret-in-agent-settings";
export const BLANKET_BASH_ALLOW = "guard/blanket-bash-allow";
export const PERMISSION_SKIP = "guard/permission-skip";
// Its id, Severity and title live in the contracts, as the landing names it too (#1566).
export const AGENT_CAN_READ_ENV = AGENT_CAN_READ_ENV_RULE.ruleId;
export const NO_RUNTIME_GUARD = "guard/no-runtime-guard";
export const MCP_SERVER_UNPINNED = "guard/mcp-server-unpinned";
export const UNAPPROVED_AI_TOOL = "guard/unapproved-ai-tool";

export const DEFAULT_PACK: readonly PackRule[] = [
  {
    ruleId: SECRET_IN_REPO,
    topic: "secrets",
    severity: "high",
    title: "A secret is committed to the repo",
    fix: "Revoke and rotate the secret, then remove it from the file and from the repo's history.",
  },
  {
    ruleId: SECRET_IN_AGENT_SETTINGS,
    topic: "secrets",
    severity: "high",
    title: "A secret sits in an agent settings file",
    fix: "Revoke and rotate the secret, then move it to an environment variable the agent's settings refer to.",
  },
  {
    ruleId: BLANKET_BASH_ALLOW,
    topic: "agent_permissions",
    severity: "high",
    title: "A broad Bash allow gets round the agent's deny rules",
    fix: "Replace each broad Bash allow with the exact commands the agent needs.",
  },
  {
    ruleId: PERMISSION_SKIP,
    topic: "agent_permissions",
    severity: "high",
    title: "The agent is set to skip its permission checks",
    fix: "Remove the flag or setting, so the agent asks before each risky tool call.",
  },
  {
    // Field by field, not spread, so the Rule's keys keep their order beside the others'.
    ruleId: AGENT_CAN_READ_ENV_RULE.ruleId,
    topic: "agent_permissions",
    severity: AGENT_CAN_READ_ENV_RULE.severity,
    title: AGENT_CAN_READ_ENV_RULE.title,
    fix: "Add Read(./.env) and Read(./.env.*) to permissions.deny in .claude/settings.json.",
  },
  {
    ruleId: NO_RUNTIME_GUARD,
    topic: "agent_permissions",
    severity: "medium",
    title: "Nothing checks the agent's tool calls",
    fix: "Add permissions.deny rules for secret files and a PreToolUse guard hook to .claude/settings.json.",
  },
  {
    ruleId: MCP_SERVER_UNPINNED,
    topic: "agent_tools",
    severity: "medium",
    title: "An MCP server runs without a pinned version",
    fix: "Pin each MCP server to an exact version: a package's x.y.z, or an image's digest or version tag.",
  },
  {
    ruleId: UNAPPROVED_AI_TOOL,
    topic: "agent_tools",
    severity: "medium",
    title: "Another AI tool's config is in the repo",
    fix: "Remove the tool's config, or accept the Finding if your Team approves the tool.",
  },
];

/** The Default Pack's Rules, by id: what a Guard Scan checks when none are chosen. */
export const DEFAULT_PACK_RULE_IDS: readonly RuleId[] = DEFAULT_PACK.map((rule) => rule.ruleId);

/** The Pack's entry for a Rule; throws for a Rule it doesn't have. */
export function packRule(ruleId: RuleId): PackRule {
  const entry = DEFAULT_PACK.find((rule) => rule.ruleId === ruleId);
  if (entry === undefined) throw new Error(`the Default Pack has no Rule ${ruleId}`);
  return entry;
}
