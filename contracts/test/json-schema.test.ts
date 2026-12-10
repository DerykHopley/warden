import { describe, expect, it } from "vitest";
import { jsonSchemaDir, renderJsonSchemas } from "../json-schema/render.ts";
import { expectCommitted } from "./committed.ts";
import { AWS_KEY } from "./secret-fixtures.ts";

describe("the committed JSON Schema files", () => {
  it("are one per published schema", async () => {
    const rendered = await renderJsonSchemas();
    expect([...rendered.keys()]).toEqual([
      "Finding.json",
      "Observation.json",
      "Scan.json",
      "SpotRun.json",
      "ReconcileCase.json",
    ]);
  });

  it("match what the json-schema script writes now", async () => {
    for (const [file, content] of await renderJsonSchemas()) {
      expectCommitted(new URL(file, jsonSchemaDir), content, `json-schema/${file}`, "json-schema");
    }
  });

  // A SafeAgents Finding cites the checks Warden found, not events the Judge relied on (#1445).
  it("describe session evidence for both the Judge's Findings and Warden's own checks", async () => {
    const { $defs } = JSON.parse((await renderJsonSchemas()).get("Finding.json")!);
    expect($defs.SessionEvidence.description).toBe(
      "The masked events a Finding cites (the ones the Judge relied on, or the ones Warden's own checks found), and a hash of every event read.",
    );
    expect($defs.MaskedAgentEvent.description).toBe(
      "One redacted Agent event a Finding cites: one the Judge relied on, or one Warden's own checks found.",
    );
  });

  /** Whitespace beyond ASCII that the not-blank rule counts as blank: no-break space, ideographic space, BOM. */
  const UNICODE_BLANKS = [
    [0xa0],
    [0x3000],
    [0xfeff],
    [0x2028],
    [0x20, 0xa0, 0xfeff, 0x2009, 0x20],
  ].map((points) => String.fromCodePoint(...points));

  // A reader without zod (the Rust app) gets the mask and path rules from the patterns alone.
  describe("publish the mask and path rules as patterns", () => {
    type StringSchema = { pattern?: string; allOf?: { pattern?: string }[] };
    /** Whether a string passes every pattern the schema publishes, as a JSON Schema validator reads them. */
    const passes = (schema: StringSchema, value: string) => {
      const patterns = [schema.pattern, ...(schema.allOf ?? []).map((part) => part.pattern)];
      return patterns.every(
        (pattern) => pattern === undefined || new RegExp(pattern, "u").test(value),
      );
    };

    it("refuses an unmasked secret, and a mask showing 5 characters", async () => {
      const file = JSON.parse((await renderJsonSchemas()).get("Finding.json")!);
      const mask = file.$defs.SecretEvidence.properties.mask as StringSchema;
      expect(passes(mask, "AKIA****************")).toBe(true);
      expect(passes(mask, "****")).toBe(true);
      expect(passes(mask, AWS_KEY)).toBe(false);
      expect(passes(mask, "AKIAB***")).toBe(false);
      expect(passes(mask, "A*K*I*A*B")).toBe(false);
    });

    it("refuses a title, an accepted_reason and a decision's reason of only whitespace", async () => {
      const rendered = await renderJsonSchemas();
      const finding = JSON.parse(rendered.get("Finding.json")!).$defs.Finding.properties;
      const observation = JSON.parse(rendered.get("Observation.json")!).$defs.Observation
        .properties;
      const reconcileCase = JSON.parse(rendered.get("ReconcileCase.json")!);
      const decision = (
        reconcileCase.$defs.ReconcileCase.properties.steps.items.oneOf as {
          properties: Record<string, StringSchema & { const?: string }>;
        }[]
      ).find((step) => step.properties.reason)!.properties;
      const acceptedReason = (finding.accepted_reason.anyOf as StringSchema[]).find(
        (part) => (part as { type?: string }).type === "string",
      )!;
      for (const schema of [finding.title, observation.title, acceptedReason, decision.reason]) {
        for (const blank of [" ", "\t", "\n", " \t\r\n ", ...UNICODE_BLANKS]) {
          expect(passes(schema, blank), JSON.stringify(blank)).toBe(false);
        }
        expect(passes(schema, String.fromCodePoint(0xa0, 0xe9, 0xfeff))).toBe(true);
        expect(passes(schema, " x ")).toBe(true);
      }
    });

    // `\s` differs between regex engines (Rust's leaves out U+FEFF), so the rule names its characters.
    it("spell the not-blank rule as an explicit character class, not \\s", async () => {
      const observation = JSON.parse((await renderJsonSchemas()).get("Observation.json")!).$defs
        .Observation.properties;
      const pattern = (observation.title as StringSchema).pattern!;
      expect(pattern).toMatch(/^\[\^.*\]$/);
      expect(pattern).not.toMatch(/\\[sS]/);
    });

    it("refuses an absolute path and the other spellings the zod schema refuses", async () => {
      const file = JSON.parse((await renderJsonSchemas()).get("Finding.json")!);
      const fileLocation = (
        file.$defs.Location.oneOf as { properties: Record<string, StringSchema> }[]
      )
        .map((variant) => variant.properties)
        .find((properties) => properties.path)!;
      for (const ok of [".claude/settings.json", "config/..hidden/.env..bak", "C:notes.txt", "a"]) {
        expect(passes(fileLocation.path!, ok), ok).toBe(true);
      }
      for (const bad of [
        "/etc/passwd",
        "C:/Users/dev/.env",
        "c:\\Users",
        "../outside",
        "a/../b",
        "./a",
        "a/./b",
        "a//b",
        "a/",
        "a\\b",
        "..",
        ".",
      ]) {
        expect(passes(fileLocation.path!, bad), bad).toBe(false);
      }
    });
  });
});
