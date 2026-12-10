// A design token's value as the browser computes it (docs/design.md's tokens), shared by each spec that compares an
// element's look with a token (#1463): a probe wears `var(--name)`, so the token reads in the same form the element's
// own computed style does, `rgb(…)` for a colour and the family list for a font. The scheme the page is in decides it.
import type { Page } from "@playwright/test";

/** Each of `names` as the page computes it in `property`, by name. */
const tokens = (page: Page, names: string[], property: "color" | "fontFamily") =>
  page.evaluate(
    ({ names, property }) =>
      Object.fromEntries(
        names.map((name) => {
          const probe = document.createElement("span");
          probe.style[property] = `var(${name})`;
          document.body.append(probe);
          const value = getComputedStyle(probe)[property];
          probe.remove();
          return [name, value];
        }),
      ) as Record<string, string>,
    { names, property },
  );

/** Each colour token in `names` as the page computes it, as `rgb(…)`, by name. */
export const tokenColours = (page: Page, names: string[]) => tokens(page, names, "color");

/** A colour token as the page computes it, as `rgb(…)`. */
export const tokenColour = async (page: Page, name: string) =>
  (await tokens(page, [name], "color"))[name]!;

/** A font token as the page computes it, as its family list. */
export const tokenFont = async (page: Page, name: string) =>
  (await tokens(page, [name], "fontFamily"))[name]!;
