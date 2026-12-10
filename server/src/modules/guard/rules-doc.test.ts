// What Warden checks (`docs/rules.md`, #1529) kept true to the code: a row for every Rule the Default Pack, the Judge's
// Rules and the Device Rules hold, and Patch's, each once, under its section, with the title the app shows and the
// Fix PR answer `hasFixedEdit` gives, and no Rule id the code no longer has. A failure names the id.
import { readFileSync } from "node:fs";
import type { RuleId, RuleTopic } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { PATCH_RULE } from "../patch/scan.ts";
import {
  DEFAULT_PACK,
  PERMISSION_SKIP,
  SECRET_IN_REPO,
  UNAPPROVED_AI_TOOL,
} from "./default-pack.ts";
import { DEVICE_HASH_MISMATCH_RULE, DEVICE_RULES } from "./device-rules.ts";
import { hasFixedEdit } from "./fix-edits.ts";
import { AGENT_READS_SECRETS, JUDGE_RUN_RULES } from "./judge-rules.ts";

const DOC_URL = new URL("../../../../docs/rules.md", import.meta.url);

/** Every Rule with a fixed title, which each of its Findings shows. */
const TITLED: readonly { ruleId: RuleId; title: string }[] = [
  ...DEFAULT_PACK,
  ...JUDGE_RUN_RULES,
  ...DEVICE_RULES,
];

/** Every Rule the doc lists: Patch's Findings take their title from the CVE, so it has none here. */
const RULE_IDS: readonly RuleId[] = [...TITLED.map((rule) => rule.ruleId), PATCH_RULE];

/** A Rule id in a code span, such as `guard/agent-can-read-env`: Guard's and Patch's, as no Vouch Rule exists. */
const RULE_ID = /`((?:guard|patch)\/[^`\s]+)`/;

/** A Rule id anywhere, in a code span or not, but not inside a path such as `modules/guard/x.ts`. */
const ANY_RULE_ID = /(?<![\w./-])((?:guard|patch)\/[a-z0-9][a-z0-9-]*)/g;

/** The section heading each Rule's row sits under, its words before any colon: a Default Pack Rule's is its topic. */
const TOPIC_HEADINGS: Record<RuleTopic, string> = {
  secrets: "Secrets",
  agent_permissions: "Agent permissions",
  agent_tools: "Agent tools",
};
const SECTIONS = new Map<string, string>([
  ...DEFAULT_PACK.map((rule) => [rule.ruleId, TOPIC_HEADINGS[rule.topic]] as const),
  ...JUDGE_RUN_RULES.map((rule) => [rule.ruleId, "The Judge's Rules"] as const),
  ...DEVICE_RULES.map((rule) => [rule.ruleId, "Guard Local's Device Rules"] as const),
  [PATCH_RULE, "Patch"],
]);

type Row = { id: string; section: string; title: string; example: string; fixPr: string };

/**
 * The doc's table rows that start with a Rule id in a code span, in order, each with the heading above it. A cell's
 * `\|` is a pipe inside it.
 */
function tableRows(doc: string): Row[] {
  const found: Row[] = [];
  const firstCell = new RegExp(`^${RULE_ID.source}$`);
  let section = "";
  for (const line of doc.split("\n")) {
    const heading = /^#{2,} ([^:]+)/.exec(line)?.[1];
    if (heading !== undefined) section = heading.trim();
    const cells = line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim());
    const id = firstCell.exec(cells[0] ?? "")?.[1];
    if (id === undefined) continue;
    found.push({
      id,
      section,
      title: cells[1] ?? "",
      example: cells[2] ?? "",
      fixPr: cells[3] ?? "",
    });
  }
  return found;
}

/** The doc's rows by id: the last row for an id wins, so `duplicateRows` refuses a second one. */
const rowsById = (doc: string) => new Map(tableRows(doc).map((row) => [row.id, row]));

/** The ids with more than one row. */
const duplicateRows = (doc: string) => {
  const ids = tableRows(doc).map((row) => row.id);
  return [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))];
};

/** The ids with a row under a section other than their own. */
const misplacedRows = (doc: string) =>
  tableRows(doc)
    .filter((row) => SECTIONS.has(row.id) && SECTIONS.get(row.id) !== row.section)
    .map((row) => row.id);

/** A Fix PR cell's answer: its words before any colon, which must be "Yes" or "No" alone. */
const fixPrAnswer = (cell: string) => cell.split(":")[0]!.trim();

/** The Rules the doc has no row for. */
const missingRules = (doc: string) => {
  const listed = rowsById(doc);
  return RULE_IDS.filter((id) => !listed.has(id));
};

/** The Rule ids the doc names, in a row or in a sentence, that no Rule has. */
const unknownRules = (doc: string) => [
  ...new Set(
    [...doc.matchAll(ANY_RULE_ID)].map(([, id]) => id!).filter((id) => !RULE_IDS.includes(id)),
  ),
];

/** The Rules whose row has no example, or a Fix PR answer other than the code's. */
const wrongExampleOrFixPr = (doc: string) => {
  const listed = rowsById(doc);
  return RULE_IDS.filter((id) => {
    const row = listed.get(id);
    return (
      row === undefined ||
      row.example === "" ||
      fixPrAnswer(row.fixPr) !== (hasFixedEdit(id) ? "Yes" : "No")
    );
  });
};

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
    const doc = rowsById(readDoc());
    const wrong = TITLED.filter((rule) => doc.get(rule.ruleId)?.title !== rule.title).map(
      (rule) => `${rule.ruleId}: ${JSON.stringify(doc.get(rule.ruleId)?.title)}`,
    );

    expect(wrong).toEqual([]);
  });

  it("gives each Rule an example, and the Fix PR answer the code gives", () => {
    expect(wrongExampleOrFixPr(readDoc())).toEqual([]);
  });

  it("names a Rule id that no longer exists, written without a code span", () => {
    const doc = `${readDoc()}\nSee also guard/gone-rule.\n`;

    expect(unknownRules(doc)).toEqual(["guard/gone-rule"]);
  });

  it("has one row per Rule", () => {
    expect(duplicateRows(readDoc())).toEqual([]);
  });

  it("names a Rule with a second row", () => {
    const doc = readDoc().replace(
      `| \`${SECRET_IN_REPO}\``,
      `| \`${SECRET_IN_REPO}\` | A wrong title | x | Yes |\n| \`${SECRET_IN_REPO}\``,
    );

    expect(duplicateRows(doc)).toEqual([SECRET_IN_REPO]);
  });

  it("reads the Fix PR answer as Yes or No alone, not as a prefix", () => {
    const doc = readDoc().replace(
      "| No: remove the flag or setting by hand. |",
      "| Not yet, but Yes soon. |",
    );

    expect(wrongExampleOrFixPr(doc)).toEqual([PERMISSION_SKIP]);
  });

  it("has each Rule's row under its section", () => {
    expect(misplacedRows(readDoc())).toEqual([]);
  });

  it("names a Rule whose row is under another section", () => {
    const lines = readDoc().split("\n");
    const rowOf = (id: string) => lines.find((line) => line.startsWith(`| \`${id}\``))!;
    const moved = (id: string, after: string) =>
      lines.flatMap((line) =>
        line === rowOf(id) ? [] : line === rowOf(after) ? [line, rowOf(id)] : [line],
      );

    expect(misplacedRows(moved(SECRET_IN_REPO, UNAPPROVED_AI_TOOL).join("\n"))).toEqual([
      SECRET_IN_REPO,
    ]);
    expect(
      misplacedRows(moved(AGENT_READS_SECRETS, DEVICE_HASH_MISMATCH_RULE.ruleId).join("\n")),
    ).toEqual([AGENT_READS_SECRETS]);
  });
});
