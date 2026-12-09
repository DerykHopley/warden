// The Device Rules (Guard Local spec #562, stories 9 and 10; #823, #824), as data, as the Default Pack is: what a
// Device's report is checked against, each with its Severity, the title a Finding shows, and a one-line fix that ends
// its evidence.
import type { RuleId } from "@warden/contracts";
import type { PackRule } from "./default-pack.ts";

/**
 * A Device Rule: a Pack Rule without a topic, as What Warden checked (spec #1275) groups only the Default Pack's Rules
 * by topic.
 */
export type DeviceRule = Omit<PackRule, "topic">;

/** An agent signed in to an org outside the Laptop profile's allowed orgs. */
export const DEVICE_LOGIN_OUTSIDE_ORG_RULE: DeviceRule = {
  ruleId: "guard/device-login-outside-org",
  severity: "high",
  title: "An agent is signed in to an org outside the allowed orgs",
  fix: "Sign the agent in to one of the Laptop profile's allowed orgs.",
};

/** Guard Local, SafeAgents or the plugin reported with a hash outside that component's accepted releases. */
export const DEVICE_HASH_MISMATCH_RULE: DeviceRule = {
  ruleId: "guard/device-hash-mismatch",
  severity: "high",
  title: "An installed Guard Local, SafeAgents or plugin isn't an accepted release",
  fix: "Reinstall it from Warden's install command, and check the laptop if it comes back.",
};

/**
 * Claude Code settings folders on a Company device besides the one Guard Local routes (#1053): Claude Code run from
 * one skips SafeAgents. A flag, never a block, and not a Standing acceptance Rule.
 */
export const DEVICE_UNROUTED_CLAUDE_FOLDER_RULE: DeviceRule = {
  ruleId: "guard/device-unrouted-claude-folder",
  severity: "medium",
  title: "Claude Code has a settings folder Guard Local doesn't route",
  fix: "Run Claude Code from the routed settings folder only, and remove or merge the others.",
};

export const DEVICE_RULES: readonly DeviceRule[] = [
  DEVICE_LOGIN_OUTSIDE_ORG_RULE,
  DEVICE_HASH_MISMATCH_RULE,
  DEVICE_UNROUTED_CLAUDE_FOLDER_RULE,
];

/** Every Device Rule: what each report's Scan covers, so a Rule it no longer breaks is Fixed. */
export const DEVICE_RULE_IDS: readonly RuleId[] = DEVICE_RULES.map((rule) => rule.ruleId);
