import { fingerprint, type Finding } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { guardMoveRule } from "./move-rule.ts";

function finding(overrides: Partial<Finding> = {}): Finding {
  const base = {
    id: "f-1",
    team: "team-a",
    asset: { kind: "repo", ref: "https://github.com/example/app" },
    module: "guard",
    rule_id: "guard/agent-can-read-env",
    location: { kind: "file", path: ".claude/settings.json" },
    severity: "high",
    title: "The agent can read .env files",
    evidence: { summary: "permissions.allow lets the agent read .env" },
    status: "open",
    unconfirmed_fix: null,
    accepted_reason: null,
    accepted_until: null,
    first_seen_scan: "scan-1",
    last_seen_scan: "scan-1",
    moved_to: null,
    ...overrides,
  } as const;
  return { ...base, fingerprint: fingerprint(base.rule_id, base.location) } as Finding;
}

describe("Guard's move rule", () => {
  const fixed = finding({ status: "fixed" });

  it("matches the same Rule on the same Asset at another path", () => {
    const opened = finding({
      id: "f-2",
      location: { kind: "file", path: ".claude/settings.local.json" },
    });
    expect(guardMoveRule(fixed, opened)).toBe(true);
  });

  it("doesn't match another Rule on the same Asset", () => {
    expect(guardMoveRule(fixed, finding({ id: "f-2", rule_id: "guard/mcp-server-unpinned" }))).toBe(
      false,
    );
  });

  it("doesn't match the same Rule on another Asset, or on the same ref of another kind", () => {
    const api = { kind: "repo", ref: "https://github.com/example/api" } as const;
    const product = { kind: "product", ref: "https://github.com/example/app" } as const;
    expect(guardMoveRule(fixed, finding({ id: "f-2", asset: api }))).toBe(false);
    expect(guardMoveRule(fixed, finding({ id: "f-2", asset: product }))).toBe(false);
  });

  describe("on a Device (#823)", () => {
    const device = { kind: "device", ref: "3f2a1b0c-0000-4000-8000-000000000001" } as const;
    const onDevice = (id: string, name: string, status: Finding["status"] = "open") =>
      finding({
        id,
        status,
        asset: device,
        rule_id: "guard/device-login-outside-org",
        location: { kind: "setting", name },
      });

    it("doesn't match one agent's login put right with another agent's new one", () => {
      const claude = onDevice("f-1", "claude-code.login-org", "fixed");
      expect(guardMoveRule(claude, onDevice("f-2", "codex.login-org"))).toBe(false);
    });

    it("matches only the same agent's setting", () => {
      const claude = onDevice("f-1", "claude-code.login-org", "fixed");
      expect(guardMoveRule(claude, onDevice("f-2", "claude-code.login-org"))).toBe(true);
    });
  });
});
