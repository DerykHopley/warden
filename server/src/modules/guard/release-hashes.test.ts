// The accepted release hashes (Guard Local spec #562, slice 9b; #824): one committed list per component a Device
// reports, each holding only SHA-256s as a report sends them.
import { describe, expect, it } from "vitest";
import { ACCEPTED_RELEASE_HASHES } from "./release-hashes.ts";

describe("ACCEPTED_RELEASE_HASHES", () => {
  it("has a list for each of guard-local, safeagents and plugin, and nothing else", () => {
    expect(Object.keys(ACCEPTED_RELEASE_HASHES).sort()).toEqual([
      "guard-local",
      "plugin",
      "safeagents",
    ]);
    for (const list of Object.values(ACCEPTED_RELEASE_HASHES))
      expect(Array.isArray(list)).toBe(true);
  });

  it("accepts the pinned SafeAgents install's manifest hash, measured on Linux x86_64 (#923)", () => {
    expect(ACCEPTED_RELEASE_HASHES.safeagents).toContain(
      "4d54fd05f76673e639dda05146a38fafe688eda174675dd33e8dbc5515d4ba37",
    );
  });

  it("holds only 64 lower-case hex digits, as a report sends a hash", () => {
    for (const hash of Object.values(ACCEPTED_RELEASE_HASHES).flat()) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
