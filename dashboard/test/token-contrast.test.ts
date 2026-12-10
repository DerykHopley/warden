// @vitest-environment node
// docs/design.md's Accessibility floor: text at least 4.5:1, in light and dark. Each text token is checked against
// each background it sits on, read from the stylesheet's two token blocks, with WCAG 2's contrast ratio. A slice
// that puts a text token on a new background adds that pair here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tokenBlocks, tokenValues } from "./stylesheet-tokens.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const FLOOR = 4.5;
const TEXT = ["--fg", "--muted", "--gold", "--ok"];
const SEVERITIES = ["crit", "high", "med", "low"];
const BACKGROUNDS = ["--bg", "--surface", "--chip", "--focus-bg"];

/** Every [text, background] pair the floor covers. */
const PAIRS: [string, string][] = [
  ...[...TEXT, ...SEVERITIES.map((s) => `--sev-${s}`)].flatMap((text) =>
    BACKGROUNDS.map((bg): [string, string] => [text, bg]),
  ),
  ...SEVERITIES.map((s): [string, string] => [`--sev-${s}`, `--tint-${s}`]),
  ["--panel-fg", "--panel"],
  ["--panel-muted", "--panel"],
  // The landing session card's "Example" tag (#1566): the landing's tag look on the panel colours.
  ["--panel-fg", "--panel-line"],
];

/**
 * The text the dark panel cards put on screen (spec #1448, story 6: Start here's cards; Overview's journey was story
 * 7's until #1540 made it a `--surface` strip): the cards' own text on `--panel`, each Severity pill's word on its
 * tint, and the bronze "Fix these first" eyebrow on the page. Never `--gold` on `--panel`: bronze is only a bar's fill there, not text.
 */
const PANEL_CARD_PAIRS: [string, string][] = [
  ["--panel-fg", "--panel"],
  ["--panel-muted", "--panel"],
  ...SEVERITIES.map((s): [string, string] => [`--sev-${s}`, `--tint-${s}`]),
  ["--gold", "--bg"],
];

/** A pair meant to stay below the floor, keyed "text on background", with its reason. None today. */
const BELOW_ON_PURPOSE: Record<string, string> = {};

function rgb(hex: string): [number, number, number] {
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex)?.[1];
  if (!digits) throw new Error(`not a solid hex colour: ${hex}`);
  const full = digits.length === 3 ? [...digits].map((d) => d + d).join("") : digits;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG 2 relative luminance. */
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Each pair under the floor in one theme's block, as "text on background: ratio", less those below on purpose. */
function belowFloor(block: string): string[] {
  const values = tokenValues(block);
  const value = (name: string) => {
    const v = values.get(name);
    if (v === undefined) throw new Error(`${name} is not declared`);
    return v;
  };
  return PAIRS.flatMap(([text, bg]) => {
    const ratio = contrast(value(text), value(bg));
    const pair = `${text} on ${bg}`;
    return ratio >= FLOOR || pair in BELOW_ON_PURPOSE ? [] : [`${pair}: ${ratio.toFixed(2)}:1`];
  });
}

describe("token contrast", () => {
  const { light, dark } = tokenBlocks(css);

  it("measures WCAG 2's ratio", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#fff", "#fff")).toBe(1);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it("keeps every text pair at 4.5:1 or more in light", () => {
    expect(belowFloor(light)).toEqual([]);
  });

  it("keeps every text pair at 4.5:1 or more in dark", () => {
    expect(belowFloor(dark)).toEqual([]);
  });

  it("holds the dark panel cards' text pairs, and no --gold on --panel", () => {
    for (const pair of PANEL_CARD_PAIRS) expect(PAIRS).toContainEqual(pair);
    expect(PAIRS).not.toContainEqual(["--gold", "--panel"]);
  });
});
