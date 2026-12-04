// The Rules a Standing acceptance may name (#837): the Device Rules but the unrouted-folder Rule (#1053), so a Device
// Rule added later is a choice to make here, not an accident, and a Judge Rule or a Repo Rule is never one. The
// unrouted-folder Rule is a flag only: making it one would need a migration on standing_acceptances' check constraint.
import { StandingAcceptanceRule } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { DEVICE_RULE_IDS, DEVICE_UNROUTED_CLAUDE_FOLDER_RULE } from "./device-rules.ts";

describe("StandingAcceptanceRule", () => {
  it("names every Device Rule but the unrouted-folder Rule", () => {
    const expected = DEVICE_RULE_IDS.filter(
      (ruleId) => ruleId !== DEVICE_UNROUTED_CLAUDE_FOLDER_RULE.ruleId,
    );
    expect(expected).toHaveLength(DEVICE_RULE_IDS.length - 1);
    expect([...StandingAcceptanceRule.options].sort()).toEqual([...expected].sort());
  });
});
