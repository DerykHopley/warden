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

  it.each(["primary", "secondary"])(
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
