// @vitest-environment node
// docs/design.md names the tokens; the main stylesheet holds their values, light under :root and dark under the
// prefers-color-scheme media query. Each token in the table is defined in both, and dark adds none.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tokenBlocks } from "./stylesheet-tokens.ts";

const design = readFileSync(new URL("../../docs/design.md", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

function tableTokens(markdown: string): string[] {
  const section = markdown.split(/^## Tokens$/m)[1]?.split(/^## /m)[0] ?? "";
  const rows = section.split("\n").filter((line) => /^\| `--/.test(line));
  return rows.flatMap((row) =>
    [...(row.split("|")[1] ?? "").matchAll(/`(--[\w-]+)`/g)].map((m) => m[1] ?? ""),
  );
}

function declared(block: string): string[] {
  return [...block.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1] ?? "");
}

describe("design tokens", () => {
  const names = tableTokens(design);
  const { light, dark } = tokenBlocks(css);

  it("defines every token in light", () => {
    // An empty list would pass both checks: the table must be found first.
    expect(names).not.toHaveLength(0);
    expect(declared(light).sort()).toEqual([...names].sort());
  });

  it("defines every token in dark, and no new one", () => {
    expect(declared(dark).sort()).toEqual([...names].sort());
  });
});
