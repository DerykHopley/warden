// @vitest-environment node
// The panel's rules copy three of the stylesheet's values to cap the panel's width (#1503): the sidebar's width, a
// floating panel's inset and the window width from which the frame makes room for the panel. Each matches its
// stylesheet value, so the cap leaves the 390px column the CSS lays out.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PANEL_INSET, PIN_FROM, SIDE_WIDTH } from "../src/panel.ts";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** Every value the stylesheet declares for a custom property. */
const declared = (property: string) =>
  [...css.matchAll(new RegExp(`${property}:\\s*([^;]+);`, "g"))].map(([, value]) => value);

describe("the panel's rules and the stylesheet", () => {
  it("agree on the sidebar's width", () => {
    expect(declared("--side-width")).toEqual([`${SIDE_WIDTH}px`]);
  });

  it("agree on a floating panel's inset", () => {
    expect(declared("--panel-inset")).toEqual([`${PANEL_INSET}px`]);
  });

  it("agree on the window width from which the frame makes room for a floating panel", () => {
    expect(css).toMatch(
      new RegExp(
        `@media \\(min-width: ${PIN_FROM}px\\) \\{\\s*\\.app-frame:has\\(> \\.ask-warden\\.floating\\)`,
      ),
    );
  });
});
