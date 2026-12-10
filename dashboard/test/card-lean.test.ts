// @vitest-environment node
// The landing page's example Findings card leans toward the mouse (#1510): how far, worked out from where the pointer is
// against the card's centre and the hero's size. Where it applies (from 1100px, a mouse, no reduced motion) is
// e2e/landing.spec.ts's.
import { describe, expect, it } from "vitest";
import { cardLean, LEAN_DEGREES } from "../src/card-lean.ts";

/** A hero 1000px wide and 400px high at the window's top left, its card 400 by 300 centred at (750, 200). */
const hero = { left: 0, top: 0, width: 1000, height: 400 };
const card = { left: 550, top: 50, width: 400, height: 300 };

describe("cardLean", () => {
  it("leans a few degrees at most", () => {
    expect(LEAN_DEGREES).toBeGreaterThan(0);
    expect(LEAN_DEGREES).toBeLessThanOrEqual(5);
  });

  it("rests with the pointer at the card's centre", () => {
    expect(cardLean({ x: 750, y: 200 }, card, hero)).toEqual({ x: 0, y: 0 });
  });

  it("turns the card's face toward a pointer to its right and above it", () => {
    // Half the hero's half-width right of the centre, and half its half-height above.
    expect(cardLean({ x: 1000, y: 100 }, card, hero)).toEqual({
      x: LEAN_DEGREES / 2,
      y: LEAN_DEGREES / 2,
    });
  });

  it("turns the card's face toward a pointer to its left and below it", () => {
    expect(cardLean({ x: 500, y: 300 }, card, hero)).toEqual({
      x: -LEAN_DEGREES / 2,
      y: -LEAN_DEGREES / 2,
    });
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
