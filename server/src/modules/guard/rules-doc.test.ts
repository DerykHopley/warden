// What Warden checks (`docs/rules.md`, #1529) kept true to the code: a row for every Rule the Default Pack, the Judge's
// Rules and the Device Rules hold, and Patch's, each with the title the app shows and the Fix PR answer `fixRefusal`
// gives, and no Rule id the code no longer has. A failure names the id.
import { readFileSync } from "node:fs";
import type { RuleId } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { PATCH_RULE } from "../patch/scan.ts";
import { DEFAULT_PACK, PERMISSION_SKIP } from "./default-pack.ts";
import { DEVICE_RULES } from "./device-rules.ts";
import { fixRefusal } from "./fix-edits.ts";
import { JUDGE_RUN_RULES } from "./judge-rules.ts";

const DOC_URL = new URL("../../../../docs/rules.md", import.meta.url);

/** Every Rule with a fixed title, which each of its Findings shows. */
const TITLED: readonly { ruleId: RuleId; title: string }[] = [
  ...DEFAULT_PACK,
  ...JUDGE_RUN_RULES,
  ...DEVICE_RULES,
];

/** Every Rule the doc lists: Patch's Findings take their title from the CVE, so it has none here. */
const RULE_IDS: readonly RuleId[] = [...TITLED.map((rule) => rule.ruleId), PATCH_RULE];

/** The files a Fix PR edits: the root Claude Code settings file and the MCP config. */
const FIX_PR_FILES = [".claude/settings.json", ".mcp.json"];

/** Whether some Finding under the Rule can get a Fix PR, as `fixRefusal` answers it. */
const fixable = (ruleId: RuleId) =>
  FIX_PR_FILES.some((path) => fixRefusal(ruleId, { kind: "file", path }) === undefined);

type Row = { title: string; example: string; fixPr: string };

/** The doc's table rows that start with a Rule id in a code span, by id. A cell's `\|` is a pipe inside it. */
function rows(doc: string): Map<string, Row> {
  const byId = new Map<string, Row>();
  for (const line of doc.split("\n")) {
    const cells = line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim());
    const id = /^`((?:guard|patch|vouch)\/[^`]+)`$/.exec(cells[0] ?? "")?.[1];
    if (id === undefined) continue;
    byId.set(id, { title: cells[1] ?? "", example: cells[2] ?? "", fixPr: cells[3] ?? "" });
  }
  return byId;
}

/** The Rules the doc has no row for. */
const missingRules = (doc: string) => RULE_IDS.filter((id) => !rows(doc).has(id));

/** The Rule ids the doc names, in a row or in a sentence, that no Rule has. */
const unknownRules = (doc: string) => [
  ...new Set(
    [...doc.matchAll(/`((?:guard|patch|vouch)\/[^`\s]+)`/g)]
      .map(([, id]) => id!)
      .filter((id) => !RULE_IDS.includes(id)),
  ),
];

const readDoc = () => readFileSync(DOC_URL, "utf8");

describe("docs/rules.md, What Warden checks", () => {
  it("has a row for every Rule in the Default Pack, the Judge's Rules, the Device Rules and Patch", () => {
    expect(missingRules(readDoc())).toEqual([]);
  });

  it("names no Rule id the code doesn't have", () => {
    expect(unknownRules(readDoc())).toEqual([]);
  });

  it("names the missing Rule's id when its row is gone", () => {
    const doc = readDoc()
      .split("\n")
      .filter((line) => !line.startsWith(`| \`${PERMISSION_SKIP}\``))
      .join("\n");

    expect(missingRules(doc)).toEqual([PERMISSION_SKIP]);
  });

  it("names a Rule id that no longer exists", () => {
    const doc = `${readDoc()}\n| \`guard/gone-rule\` | Gone | Nothing | No |\n`;

    expect(unknownRules(doc)).toEqual(["guard/gone-rule"]);
  });

  it("gives each Rule the title its Findings show", () => {
    const doc = rows(readDoc());
    const wrong = TITLED.filter((rule) => doc.get(rule.ruleId)?.title !== rule.title).map(
      (rule) => `${rule.ruleId}: ${JSON.stringify(doc.get(rule.ruleId)?.title)}`,
    );

    expect(wrong).toEqual([]);
  });

  it("gives each Rule an example, and the Fix PR answer the code gives", () => {
    const doc = rows(readDoc());
    const wrong = RULE_IDS.filter((id) => {
      const row = doc.get(id);
      return (
        row === undefined || row.example === "" || !row.fixPr.startsWith(fixable(id) ? "Yes" : "No")
      );
    });

    expect(wrong).toEqual([]);
  });
});
