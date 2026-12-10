// docs/design.md, Components, the Button: a focused waiting or busy button with no variant class stays faded, by the
// share its opacity would let through, with its focus ring at full strength (#754). Fading it must not move it, take
// a pseudo-element its own class draws, or show the page background over a card (#780). No button in the app is
// positioned or draws an ::after today, so these load the dashboard's stylesheet into a page of their own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const css = readFileSync(join(import.meta.dirname, "../dashboard/src/styles.css"), "utf8");

const states = [
  ["waiting", 'aria-disabled="true"'],
  ["busy", 'aria-disabled="true" aria-busy="true"'],
] as const;

/** A page with the dashboard's stylesheet, `extra` after it, and `body`. */
async function sheet(page: Page, body: string, extra = "") {
  await page.setContent(`<!doctype html><html><head></head><body>${body}</body></html>`);
  await page.addStyleTag({ content: css });
  if (extra) await page.addStyleTag({ content: extra });
}

/** Focuses `target` from the keyboard, as the page's first control, so it matches :focus-visible. */
async function tabTo(page: Page, target: Locator) {
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
  expect(await target.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
}

// Each place a class can pin a button, and the page around it; `ready` puts the page where the class matters.
const positions = [
  {
    position: "absolute",
    style:
      ".box { position: relative; height: 200px; } .pinned { position: absolute; top: 60px; right: 10px; }",
    body: (attributes: string) =>
      `<div class="box"><button class="pinned" ${attributes}>X</button></div>`,
    ready: async () => {},
  },
  {
    position: "fixed",
    style: ".pinned { position: fixed; right: 10px; bottom: 10px; }",
    body: (attributes: string) => `<p>Above</p><button class="pinned" ${attributes}>X</button>`,
    ready: async () => {},
  },
  {
    position: "sticky",
    // Scrolled past the button's place, so it sticks to the box's top; in its place it would be out of view. Out of
    // the tab order (Firefox stops on a scrolling box), so Tab lands on the button.
    style:
      ".scroller { height: 120px; overflow: auto; } .gap { height: 200px; } .tail { height: 400px; } " +
      ".pinned { position: sticky; top: 0; }",
    body: (attributes: string) =>
      `<div class="scroller" tabindex="-1"><div class="gap"></div><button class="pinned" ${attributes}>X</button>` +
      `<div class="tail"></div></div>`,
    ready: async (page: Page) => page.locator(".scroller").evaluate((el) => el.scrollTo(0, 300)),
  },
];

for (const [state, attributes] of states) {
  for (const { position, style, body, ready } of positions) {
    test(`focusing a ${state} button positioned ${position} doesn't move it`, async ({ page }) => {
      await sheet(page, body(attributes), style);
      await ready(page);
      const button = page.getByRole("button", { name: "X" });
      const before = await button.boundingBox();
      await tabTo(page, button);
      expect(await button.evaluate((el) => getComputedStyle(el).position)).toBe(position);
      expect(await button.boundingBox()).toEqual(before);
    });
  }

  test(`a ${state} button whose class draws an ::after keeps it when focused`, async ({ page }) => {
    await sheet(
      page,
      `<button class="tagged" ${attributes}>Scan now</button>`,
      '.tagged::after { content: "new"; }',
    );
    const button = page.getByRole("button", { name: "Scan now" });
    await tabTo(page, button);
    expect(await button.evaluate((el) => getComputedStyle(el, "::after").content)).toBe('"new"');
  });
}

/** The RGBA bytes of `png`, read back through a canvas in `page`. */
async function rgba(page: Page, png: Buffer): Promise<number[]> {
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return Array.from(context.getImageData(0, 0, image.width, image.height).data);
  }, png.toString("base64"));
}

/** The mean and largest difference, per colour channel, between two screenshots of the same size. */
function difference(a: number[], b: number[]) {
  let sum = 0;
  let max = 0;
  let channels = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(a[i]! - b[i]!);
    sum += d;
    max = Math.max(max, d);
    channels++;
  }
  return { mean: sum / channels, max };
}

// Focused, the button looks as it does unfocused (faded over what's behind it), on a card's `--surface` as on the
// page's `--bg`: the area inside its border, where the ring isn't. No text, so text antialiasing can't add noise.
for (const scheme of ["light", "dark"] as const) {
  for (const [state, attributes] of states) {
    test(`a focused ${state} button looks as it does unfocused, on a card as on the page (${scheme})`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      const tile = `<button class="tile" aria-label="Tile" ${attributes}></button>`;
      await sheet(
        page,
        `<div class="on-page">${tile}</div><div class="card">${tile}</div>`,
        ".on-page { padding: 24px; } .card { margin: 24px; } " +
          ".tile { width: 160px; background: var(--chip); color: var(--fg); border: 1px solid var(--line); }",
      );
      for (const where of [".on-page", ".card"]) {
        const button = page.locator(`${where} .tile`);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        // Its border box, less a radius at each side: the ring follows the rounded corners, so it reaches into the
        // box's corners.
        const box = (await button.boundingBox())!;
        const clip = { x: box.x + 10, y: box.y, width: box.width - 20, height: box.height };
        const unfocused = await rgba(page, await page.screenshot({ clip }));
        await button.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
        const focused = await rgba(page, await page.screenshot({ clip }));
        // A veil of `--bg` over the card (#754's) differs by a mean of 2 to 4 per channel; the same look, by rounding
        // only, up to about 1.
        const { mean, max } = difference(unfocused, focused);
        expect(mean, `${where}: mean ${mean.toFixed(2)}, max ${max}`).toBeLessThan(1.5);
        // And the ring, a pixel into it above the button's middle (2px out, then 3px wide), is the accent itself. The
        // first device pixel only: WebKit's Desktop Safari draws two to the CSS pixel.
        const [r, g, b, a] = await rgba(
          page,
          await page.screenshot({
            clip: { x: box.x + box.width / 2, y: box.y - 4, width: 1, height: 1 },
          }),
        );
        const accent = await button.evaluate((el) =>
          getComputedStyle(el).outlineColor.match(/\d+/g)!.map(Number),
        );
        expect(
          difference([r!, g!, b!, a!], [...accent, 255]).max,
          `${where}: ring`,
        ).toBeLessThanOrEqual(2);
      }
    });
  }
}

// Hovered, an icon button (✕, and Ask Warden's tools built on it, spec #1448's story 9) takes `--chip`, and a tool's
// icon `--fg`; a waiting or busy one does nothing, as every Button.
for (const classes of ["icon-button", "secondary icon-button panel-tool"]) {
  test(`hovering a "${classes}" button changes its look only while it isn't waiting or busy`, async ({
    page,
  }) => {
    const look = (button: Locator) =>
      button.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
    for (const [state, attributes] of [["ready", ""], ...states]) {
      await sheet(page, `<button class="${classes}" aria-label="Tool" ${attributes}>X</button>`);
      const button = page.getByRole("button", { name: "Tool" });
      // Off the button: the last state's hover would otherwise still hold it.
      await page.mouse.move(0, 0);
      const rest = await look(button);
      await button.hover();
      if (state === "ready") expect(await look(button), state).not.toEqual(rest);
      else expect(await look(button), state).toEqual(rest);
    }
  });
}
