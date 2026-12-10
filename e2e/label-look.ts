// The Small label's look as the browser computes it (docs/design.md, Components, Small label; spec #1448, story 5): a
// group legend (`.group-label`) heads the labelled fields under it, told apart from their field labels by `--fg` at
// weight 600 and space beneath it (#1461). Used by the Products form's and the Laptop profile form's tests.
import type { Locator, Page } from "@playwright/test";
import { expect } from "./session.ts";

/** A colour token as the page computes it, as `rgb(…)`: the scheme the page is in decides its value. */
export const tokenColour = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);

/** The `--fg` and `--muted` colour tokens as the page computes them, each as `rgb(…)`. */
export const labelColours = async (page: Page) => ({
  fg: await tokenColour(page, "--fg"),
  muted: await tokenColour(page, "--muted"),
});

/**
 * Checks that `label` wears the Small label's type (Source Serif 4, 0.72rem of the root's 16px, uppercase) in `colour`
 * (`rgb(…)`) at `weight`.
 */
export async function expectSmallLabel(label: Locator, colour: string, weight: string) {
  const look = await label.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      colour: style.color,
      weight: style.fontWeight,
      family: style.fontFamily,
      size: parseFloat(style.fontSize),
      transform: style.textTransform,
    };
  });
  expect(look).toEqual({
    colour,
    weight,
    family: expect.stringMatching(/^"?Source Serif 4"?,/),
    // Firefox rounds 11.52px to 11.5167px.
    size: expect.closeTo(11.52, 1),
    transform: "uppercase",
  });
}

/** The pixels between `upper`'s bottom edge and `lower`'s top edge. */
export async function spaceBetween(upper: Locator, lower: Locator): Promise<number> {
  const top = await upper.boundingBox();
  const bottom = await lower.boundingBox();
  return bottom!.y - (top!.y + top!.height);
}
