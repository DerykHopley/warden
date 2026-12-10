// @vitest-environment node
// What Warden checked (spec #1275, story 10), below the page: the block's one line about the last Guard Scan, and its
// Rules by topic, each with where it was found, passed and not checked, from GET /api/guard/coverage's answer.
import type { Asset, CoverageSummaryBody, RuleCoverage } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { checkedLine, checkedTotals, ruleLine, rulesByTopic, scanLine } from "../src/findings.ts";

type LastScan = NonNullable<CoverageSummaryBody["last_scan"]>;

const repo = (name: string): Asset => ({ kind: "repo", ref: `https://github.com/acme/${name}` });
const PLANNER = repo("planner");
const ROBOT_ARM = repo("robot-arm");
const SHOP_WEB = repo("shop-web");

/** A Default Pack Rule's coverage, found, passed and not checked on no Repo unless `fields` says. */
const rule = (
  rule_id: string,
  topic: RuleCoverage["topic"],
  fields: Partial<RuleCoverage> = {},
): RuleCoverage => ({
  rule_id,
  topic,
  title: rule_id,
  found: [],
  passed: [],
  not_checked: [],
  ...fields,
});

const scan = (repos: Asset[], rules: RuleCoverage[]): LastScan => ({
  id: "scan-1",
  started_at: "2026-12-08T09:00:00.000Z",
  repos,
  rules,
});

const REPOS = [PLANNER, ROBOT_ARM, SHOP_WEB];
const passedEverywhere = { passed: REPOS };

describe("checkedLine", () => {
  it("counts the Repos and Rules, names every topic in Default Pack order, and counts passed and found", () => {
    const rules = [
      rule("guard/secret-in-repo", "secrets", passedEverywhere),
      rule("guard/secret-in-agent-settings", "secrets", passedEverywhere),
      rule("guard/blanket-bash-allow", "agent_permissions", {
        found: [PLANNER],
        passed: [ROBOT_ARM, SHOP_WEB],
      }),
      rule("guard/permission-skip", "agent_permissions", passedEverywhere),
      rule("guard/agent-can-read-env", "agent_permissions", {
        found: [PLANNER, SHOP_WEB],
        passed: [ROBOT_ARM],
      }),
      rule("guard/no-runtime-guard", "agent_permissions", passedEverywhere),
      rule("guard/mcp-server-unpinned", "agent_tools", passedEverywhere),
      rule("guard/unapproved-ai-tool", "agent_tools", passedEverywhere),
    ];
    expect(checkedLine(scan(REPOS, rules))).toBe(
      "Last Scan: 3 Repos, 8 Rules in secrets, agent permissions and agent tools. 6 passed, 2 found something.",
    );
  });

  it("says 1 Repo and 1 Rule in the singular, and names the one topic shown", () => {
    const rules = [rule("guard/secret-in-repo", "secrets", { found: [SHOP_WEB] })];
    expect(checkedLine(scan([SHOP_WEB], rules))).toBe(
      "Last Scan: 1 Repo, 1 Rule in secrets. 0 passed, 1 found something.",
    );
  });

  it("names only the topics shown, two of them joined with and, in Default Pack order whatever the answer's order", () => {
    const rules = [
      rule("guard/mcp-server-unpinned", "agent_tools", { passed: [SHOP_WEB] }),
      rule("guard/secret-in-repo", "secrets", { passed: [SHOP_WEB] }),
    ];
    expect(checkedLine(scan([SHOP_WEB], rules))).toBe(
      "Last Scan: 1 Repo, 2 Rules in secrets and agent tools. 2 passed, 0 found something.",
    );
  });

  it("adds the Rules neither found nor passed on every Repo as not fully checked: a part-read Repo is never passed", () => {
    const rules = [
      rule("guard/secret-in-repo", "secrets", { passed: [PLANNER], not_checked: [ROBOT_ARM] }),
      rule("guard/blanket-bash-allow", "agent_permissions", {
        found: [PLANNER],
        not_checked: [ROBOT_ARM],
      }),
      rule("guard/agent-can-read-env", "agent_permissions", { passed: [PLANNER, ROBOT_ARM] }),
    ];
    expect(checkedLine(scan([PLANNER, ROBOT_ARM], rules))).toBe(
      "Last Scan: 2 Repos, 3 Rules in secrets and agent permissions. 1 passed, 1 found something, 1 not fully checked.",
    );
  });

  it("counts a Rule found on any Repo as found, even where another Repo wasn't checked", () => {
    const rules = [
      rule("guard/secret-in-repo", "secrets", { found: [PLANNER], not_checked: [ROBOT_ARM] }),
      rule("guard/blanket-bash-allow", "agent_permissions", { not_checked: [PLANNER, ROBOT_ARM] }),
    ];
    expect(checkedLine(scan([PLANNER, ROBOT_ARM], rules))).toBe(
      "Last Scan: 2 Repos, 2 Rules in secrets and agent permissions. 0 passed, 1 found something, 1 not fully checked.",
    );
  });
});

// The block's four cells and its line under them (spec #1448, story 8): the same scans as checkedLine's cases above,
// counted by the same rules.
describe("checkedTotals and scanLine", () => {
  it("counts the Repos, Rules, passed and found, and names every topic in Default Pack order", () => {
    const rules = [
      rule("guard/secret-in-repo", "secrets", passedEverywhere),
      rule("guard/secret-in-agent-settings", "secrets", passedEverywhere),
      rule("guard/blanket-bash-allow", "agent_permissions", {
        found: [PLANNER],
        passed: [ROBOT_ARM, SHOP_WEB],
      }),
      rule("guard/permission-skip", "agent_permissions", passedEverywhere),
      rule("guard/agent-can-read-env", "agent_permissions", {
        found: [PLANNER, SHOP_WEB],
        passed: [ROBOT_ARM],
      }),
      rule("guard/no-runtime-guard", "agent_permissions", passedEverywhere),
      rule("guard/mcp-server-unpinned", "agent_tools", passedEverywhere),
      rule("guard/unapproved-ai-tool", "agent_tools", passedEverywhere),
    ];
    const last = scan(REPOS, rules);
    expect(checkedTotals(last)).toEqual({
      repos: 3,
      rules: 8,
      passed: 6,
      found: 2,
      notFullyChecked: 0,
    });
    expect(scanLine(last)).toBe(
      "Last Scan: 3 Repos, 8 Rules in secrets, agent permissions and agent tools.",
    );
  });

  it("says 1 Repo and 1 Rule in the singular, and names the one topic shown", () => {
    const last = scan([SHOP_WEB], [rule("guard/secret-in-repo", "secrets", { found: [SHOP_WEB] })]);
    expect(checkedTotals(last)).toEqual({
      repos: 1,
      rules: 1,
      passed: 0,
      found: 1,
      notFullyChecked: 0,
    });
    expect(scanLine(last)).toBe("Last Scan: 1 Repo, 1 Rule in secrets.");
  });

  it("names only the topics shown, two of them joined with and, in Default Pack order whatever the answer's order", () => {
    const last = scan(
      [SHOP_WEB],
      [
        rule("guard/mcp-server-unpinned", "agent_tools", { passed: [SHOP_WEB] }),
        rule("guard/secret-in-repo", "secrets", { passed: [SHOP_WEB] }),
      ],
    );
    expect(checkedTotals(last)).toEqual({
      repos: 1,
      rules: 2,
      passed: 2,
      found: 0,
      notFullyChecked: 0,
    });
    expect(scanLine(last)).toBe("Last Scan: 1 Repo, 2 Rules in secrets and agent tools.");
  });

  it("counts a Rule neither found nor passed on every Repo as not fully checked, and says so in the line", () => {
    const last = scan(
      [PLANNER, ROBOT_ARM],
      [
        rule("guard/secret-in-repo", "secrets", { passed: [PLANNER], not_checked: [ROBOT_ARM] }),
        rule("guard/blanket-bash-allow", "agent_permissions", {
          found: [PLANNER],
          not_checked: [ROBOT_ARM],
        }),
        rule("guard/agent-can-read-env", "agent_permissions", { passed: [PLANNER, ROBOT_ARM] }),
      ],
    );
    expect(checkedTotals(last)).toEqual({
      repos: 2,
      rules: 3,
      passed: 1,
      found: 1,
      notFullyChecked: 1,
    });
    expect(scanLine(last)).toBe(
      "Last Scan: 2 Repos, 3 Rules in secrets and agent permissions. 1 not fully checked.",
    );
  });

  it("counts a Rule found on any Repo as found, even where another Repo wasn't checked", () => {
    const last = scan(
      [PLANNER, ROBOT_ARM],
      [
        rule("guard/secret-in-repo", "secrets", { found: [PLANNER], not_checked: [ROBOT_ARM] }),
        rule("guard/blanket-bash-allow", "agent_permissions", {
          not_checked: [PLANNER, ROBOT_ARM],
        }),
      ],
    );
    expect(checkedTotals(last)).toEqual({
      repos: 2,
      rules: 2,
      passed: 0,
      found: 1,
      notFullyChecked: 1,
    });
    expect(scanLine(last)).toBe(
      "Last Scan: 2 Repos, 2 Rules in secrets and agent permissions. 1 not fully checked.",
    );
  });
});

describe("rulesByTopic", () => {
  it("groups the Rules under their topic's capitalised name, topics in Default Pack order, Rules in the answer's", () => {
    const rules = [
      rule("guard/mcp-server-unpinned", "agent_tools"),
      rule("guard/secret-in-repo", "secrets"),
      rule("guard/blanket-bash-allow", "agent_permissions"),
      rule("guard/secret-in-agent-settings", "secrets"),
    ];
    expect(
      rulesByTopic(scan([], rules)).map(({ name, rules }) => [name, rules.map((r) => r.rule_id)]),
    ).toEqual([
      ["Secrets", ["guard/secret-in-repo", "guard/secret-in-agent-settings"]],
      ["Agent permissions", ["guard/blanket-bash-allow"]],
      ["Agent tools", ["guard/mcp-server-unpinned"]],
    ]);
  });
});

describe("ruleLine", () => {
  const title = "A broad Bash allow gets round the agent's deny rules";

  it("names the found and not-checked Repos by their Repo label, and counts the passed ones", () => {
    const line = ruleLine(
      rule("guard/blanket-bash-allow", "agent_permissions", {
        title,
        found: [PLANNER],
        passed: [SHOP_WEB, repo("api")],
        not_checked: [ROBOT_ARM],
      }),
      null,
    );
    expect(line).toBe(
      `${title}: found on https://github.com/acme/planner · passed on 2 Repos · not checked on https://github.com/acme/robot-arm`,
    );
  });

  it("leaves out a part with no Repos, says 1 Repo in the singular, and joins several Repos with and", () => {
    expect(
      ruleLine(
        rule("guard/blanket-bash-allow", "agent_permissions", { title, passed: [PLANNER] }),
        [],
      ),
    ).toBe(`${title}: passed on 1 Repo`);
    expect(
      ruleLine(
        rule("guard/blanket-bash-allow", "agent_permissions", {
          title,
          found: [PLANNER, ROBOT_ARM, SHOP_WEB],
        }),
        null,
      ),
    ).toBe(
      `${title}: found on https://github.com/acme/planner, https://github.com/acme/robot-arm and https://github.com/acme/shop-web`,
    );
  });
});
