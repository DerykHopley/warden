// The Device Rules (Guard Local spec #562, story 9; #823), as data, as the Default Pack is: what a Device's report is
// checked against, each with its Severity, the title a Finding shows, and a one-line fix that ends its evidence.
import type { RuleId } from "@warden/contracts";
import type { PackRule } from "./default-pack.ts";

/** An agent signed in to an org outside the Laptop profile's allowed orgs. */
export const DEVICE_LOGIN_OUTSIDE_ORG_RULE: PackRule = {
  ruleId: "guard/device-login-outside-org",
  severity: "high",
  title: "An agent is signed in to an org outside the allowed orgs",
  fix: "Sign the agent in to one of the Laptop profile's allowed orgs.",
};

export const DEVICE_RULES: readonly PackRule[] = [DEVICE_LOGIN_OUTSIDE_ORG_RULE];

/** Every Device Rule: what each report's Scan covers, so a Rule it no longer breaks is Fixed. */
export const DEVICE_RULE_IDS: readonly RuleId[] = DEVICE_RULES.map((rule) => rule.ruleId);
