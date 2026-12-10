// @vitest-environment node
// The landing page's example Findings card leans toward the mouse (#1510): how far, worked out from where the pointer is
// against the card's centre and the hero's edges, and the stylesheet reading the lean under the hook's own query. Where
// it applies (from 1100px, a mouse, no reduced motion) is e2e/landing.spec.ts's.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cardLean, LEAN_DEGREES, LEANS_WHEN } from "../src/card-lean.ts";

/** A hero 1000px wide and 400px high at the window's top left, its card 400 by 300 centred at (750, 200). */
const hero = { left: 0, top: 0, width: 1000, height: 400 };
const card = { left: 550, top: 50, width: 400, height: 300 };

describe("cardLean", () => {
  it("rests with the pointer at the card's centre", () => {
    expect(cardLean({ x: 750, y: 200 }, card, hero)).toEqual({ x: 0, y: 0 });
  });

  it("turns the card's face toward a pointer to its right and above it", () => {
    // Halfway from the card's centre to the hero's right edge, and halfway to its top.
    expect(cardLean({ x: 875, y: 100 }, card, hero)).toEqual({
      x: LEAN_DEGREES / 2,
      y: LEAN_DEGREES / 2,
    });
  });

  it("turns the card's face toward a pointer to its left and below it", () => {
    // Halfway from the card's centre to the hero's left edge, and halfway to its bottom.
    expect(cardLean({ x: 375, y: 300 }, card, hero)).toEqual({
      x: -LEAN_DEGREES / 2,
      y: -LEAN_DEGREES / 2,
    });
  });

  it("reaches the whole range at each edge of the hero, though the card sits off its centre", () => {
    expect(cardLean({ x: 1000, y: 200 }, card, hero)).toEqual({ x: 0, y: LEAN_DEGREES });
    expect(cardLean({ x: 0, y: 200 }, card, hero)).toEqual({ x: 0, y: -LEAN_DEGREES });
  });

  it("stops at the range, however far the pointer is", () => {
    expect(cardLean({ x: 0, y: 400 }, card, hero)).toEqual({ x: -LEAN_DEGREES, y: -LEAN_DEGREES });
    expect(cardLean({ x: 5000, y: -5000 }, card, hero)).toEqual({
      x: LEAN_DEGREES,
      y: LEAN_DEGREES,
    });
  });

  it("follows the card wherever it sits in the hero", () => {
    const moved = { ...card, left: card.left + 100, top: card.top + 20 };
    expect(cardLean({ x: 850, y: 220 }, moved, hero)).toEqual({ x: 0, y: 0 });
  });

  it("rests when the hero has no size, rather than leaning by a number that isn't one", () => {
    const flat = { left: 0, top: 0, width: 0, height: 0 };
    expect(cardLean({ x: 10, y: 10 }, card, flat)).toEqual({ x: 0, y: 0 });
  });
});

/** Each `@media` block in `css` (comments removed): its condition and the text between its braces. */
function mediaBlocks(css: string): { condition: string; body: string }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...text.matchAll(/@media([^{]+)\{/g)].map((match) => {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    while (depth > 0 && end < text.length) {
      if (text[end] === "{") depth += 1;
      if (text[end] === "}") depth -= 1;
      end += 1;
    }
    return { condition: (match[1] ?? "").trim(), body: text.slice(start, end - 1) };
  });
}

describe("the stylesheet's lean", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

  it("reads --lean-x and --lean-y only under exactly LEANS_WHEN, the query the hook sets them under", () => {
    const leaning = mediaBlocks(css).filter(({ body }) => /--lean-[xy]/.test(body));
    expect(leaning.map(({ condition }) => condition)).toEqual([LEANS_WHEN]);
    expect(leaning[0]?.body).toMatch(/\.landing-example\s*\{/);
    // And nowhere outside it: every read of the lean in the stylesheet is in that block.
    const reads = (text: string) => text.match(/var\(--lean-[xy]/g)?.length ?? 0;
    expect(reads(css.replace(/\/\*[\s\S]*?\*\//g, ""))).toBe(reads(leaning[0]?.body ?? ""));
  });
});
