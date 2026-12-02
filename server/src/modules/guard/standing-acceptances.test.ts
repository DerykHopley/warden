// The Rules a Standing acceptance may name (#837): exactly the Device Rules, so a Device Rule added later is a choice
// to make here, not an accident, and a Judge Rule or a Repo Rule is never one.
import { StandingAcceptanceRule } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { DEVICE_RULE_IDS } from "./device-rules.ts";

describe("StandingAcceptanceRule", () => {
  it("names exactly the Device Rules", () => {
    expect([...StandingAcceptanceRule.options].sort()).toEqual([...DEVICE_RULE_IDS].sort());
  });
});
