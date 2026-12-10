// @vitest-environment node
// Each page load paints before the main stylesheet applies: under Vite dev it's injected by JavaScript, after the
// page's modules load. index.html carries its own small copy of the page's background, light and dark, so that first
// paint is already --bg rather than the browser's white (#1508). design-lint reads only dashboard/src, so this test
// keeps the copy in step with the stylesheet's --bg tokens.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tokenBlocks, tokenValues } from "./stylesheet-tokens.ts";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** The text of index.html's inline `<style>` blocks, comments left out. */
const inlineStyle = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)]
  .map(([, body]) => body ?? "")
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** The background the inline style gives `html`: at the top level, and under the dark media query. */
function firstPaintBackgrounds(style: string) {
  const darkQuery = /@media \(prefers-color-scheme: dark\)\s*{\s*html\s*{([^}]*)}\s*}/.exec(style);
  const outside = darkQuery ? style.replace(darkQuery[0], "") : style;
  const background = (rule: string | undefined) =>
    /(?:^|[;\s])background(?:-color)?\s*:\s*([^;]+);/.exec(rule ?? "")?.[1]?.trim();
  return {
    light: background(/(?:^|})\s*html\s*{([^}]*)}/.exec(outside)?.[1]),
    dark: background(darkQuery?.[1]),
  };
}

describe("index.html's first paint", () => {
  const { light, dark } = tokenBlocks(css);
  const painted = firstPaintBackgrounds(inlineStyle);

  it("declares that the page supports light and dark", () => {
    expect(html).toMatch(/<meta name="color-scheme" content="light dark"\s*\/?>/);
  });

  it("paints the stylesheet's light --bg", () => {
    // An undefined token would match an undefined background: the token must be found first.
    expect(tokenValues(light).get("--bg")).toMatch(/^#[0-9a-f]{6}$/i);
    expect(painted.light).toBe(tokenValues(light).get("--bg"));
  });

  it("paints the stylesheet's dark --bg under prefers-color-scheme: dark", () => {
    expect(tokenValues(dark).get("--bg")).toMatch(/^#[0-9a-f]{6}$/i);
    expect(painted.dark).toBe(tokenValues(dark).get("--bg"));
  });
});
