// docs/design.md, Components: the Button's disabled and busy states, read as the browser computes them from the main
// stylesheet. A button that waits with `aria-disabled` (not `disabled`, so focus stays on it) and isn't busy, as
// Setup's Scan now while a Scan is under way (#695), looks disabled; one that is busy too looks busy.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Read from disk: Vitest hands a test an empty string for any CSS import, `?raw` too.
const css = readFileSync(join(import.meta.dirname, "../src/styles.css"), "utf8");

function button(attributes: Record<string, string>): HTMLButtonElement {
  const element = document.createElement("button");
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  document.body.append(element);
  return element;
}

function look(element: Element) {
  const style = getComputedStyle(element);
  return { opacity: style.opacity, cursor: style.cursor };
}

describe("the Button's disabled and busy looks", () => {
  beforeEach(() => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
  });

  afterEach(() => {
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("draws a disabled button at half opacity with the not-allowed cursor", () => {
    expect(look(button({ class: "primary", disabled: "" }))).toEqual({
      opacity: "0.5",
      cursor: "not-allowed",
    });
  });

  // One button[aria-disabled] rule draws every variant, so primary stands for them all.
  it.each(["primary"])(
    "draws a waiting %s button (aria-disabled, not busy) as a disabled one",
    (kind) => {
      expect(look(button({ class: kind, "aria-disabled": "true" }))).toEqual({
        opacity: "0.5",
        cursor: "not-allowed",
      });
    },
  );

  it("draws a busy button (aria-disabled and aria-busy) as busy, not disabled", () => {
    expect(
      look(button({ class: "primary", "aria-disabled": "true", "aria-busy": "true" })),
    ).toEqual({ opacity: "0.75", cursor: "progress" });
  });
});

// Opacity fades an element's outline with it, so a focused waiting or busy button would draw its focus ring faded
// too, under the 3:1 a ring needs (#736). Focused, it keeps full opacity, so the ring is at full strength, and its
// cursor still says it waits or is busy.
describe("a focused waiting or busy control's focus ring", () => {
  beforeEach(() => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
  });

  afterEach(() => {
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  function focused(tag: "button" | "select", attributes: Record<string, string>) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    document.body.append(element);
    element.focus();
    const style = getComputedStyle(element);
    return {
      opacity: style.opacity,
      outline: `${style.outlineWidth} ${style.outlineStyle}`,
      cursor: style.cursor,
    };
  }

  // A button's opacity 1 comes from one rule whatever its variant, so primary stands for them all.
  const controls = [
    ["a primary button", "button", "primary"],
    ["the Role picker", "select", "role-picker"],
  ] as const;

  it.each(controls)("draws the ring of %s that waits (aria-disabled) unfaded", (_, tag, kind) => {
    expect(focused(tag, { class: kind, "aria-disabled": "true" })).toMatchObject({
      opacity: "1",
      outline: "3px solid",
      cursor: "not-allowed",
    });
  });

  it.each(controls)("draws the ring of %s that is busy (aria-busy) unfaded", (_, tag, kind) => {
    expect(
      focused(tag, { class: kind, "aria-disabled": "true", "aria-busy": "true" }),
    ).toMatchObject({ opacity: "1", outline: "3px solid", cursor: "progress" });
  });

  // A button with no variant class has no colour fade of its own, so it would lose its disabled look at full opacity
  // (#754). A mask fades it instead (#780): its border box lets through the share its opacity would, and the rest of
  // it, the ring, all (the browser tests, e2e/button-states.spec.ts, check how that looks).
  it.each([
    ["waits (aria-disabled)", { "aria-disabled": "true" }, "not-allowed", "0.5"],
    ["is busy (aria-busy)", { "aria-disabled": "true", "aria-busy": "true" }, "progress", "0.75"],
  ])(
    "keeps a focused button with no variant class that %s faded, with its ring unfaded",
    (_, attributes, cursor, share) => {
      expect(focused("button", attributes)).toMatchObject({
        opacity: "1",
        outline: "3px solid",
        cursor,
      });
      const style = getComputedStyle(document.activeElement!);
      expect(style.getPropertyValue("mask-clip")).toBe("border-box, border-box, no-clip");
      expect(style.getPropertyValue("mask-composite")).toBe("add, exclude, add");
      expect(style.getPropertyValue("mask-image")).toMatch(
        new RegExp(`^linear-gradient\\(color\\([^)]* / ${share}\\) 0px, `),
      );
    },
  );
});
