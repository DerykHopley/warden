// One serif, Source Serif 4, served from Warden's own origin (spec #1448, slice 1 #1449): signed out at `/` (the
// landing page) and signed in on Findings, the body and the h1 are set in it, a Rule id stays in `--font-mono`, and
// the font loads. Every font request goes to the app's own origin, never to Google, and the Content Security Policy
// refuses nothing. With every font request aborted, both pages still show, in the fallback serif.
//
// `document.fonts.check()` is true in Chromium for a family no `@font-face` declares, so each check here also asks
// for a Source Serif 4 face in `document.fonts` and reads its status.
import type { Page } from "@playwright/test";
import { expect, GRACE, signInEachTest, SIGNS_IN_ITSELF, test } from "./session.ts";

const HEADLINE = "Secure agents. Secure business.";
const FAMILY = "Source Serif 4";

signInEachTest(GRACE);

/** The two pages: the signed-out landing page, and Findings as Grace in Acme, each with what shows once it has loaded. */
const PAGES = [
  {
    name: "signed out at /",
    path: "/",
    details: SIGNS_IN_ITSELF,
    loaded: (page: Page) => page.getByRole("heading", { level: 1, name: HEADLINE }),
  },
  {
    name: "signed in on Findings",
    path: "/findings",
    details: {},
    loaded: (page: Page) => page.locator(".findings-table tbody tr").first(),
  },
] as const;

/** After every font has loaded or failed: the body's and the h1's font family, and Source Serif 4's faces. */
function fonts(page: Page) {
  return page.evaluate(async (family) => {
    await document.fonts.ready;
    const faces = [...document.fonts].filter((face) => face.family.replace(/"/g, "") === family);
    return {
      body: getComputedStyle(document.body).fontFamily,
      h1: getComputedStyle(document.querySelector("h1")!).fontFamily,
      check: document.fonts.check(`16px "${family}"`),
      faces: faces.length,
      loaded: faces.filter((face) => face.status === "loaded").length,
    };
  }, FAMILY);
}

/**
 * A font family list without its spacing or quotes, so two serialisations of the same list compare equal: Firefox
 * drops the quotes round a family name that doesn't need them, Chromium keeps them.
 */
const squeeze = (family: string) => family.replace(/[\s"']+/g, "");

for (const { name, path, details, loaded } of PAGES) {
  test(
    `${name}, the body and the h1 are in Source Serif 4, served from Warden's own origin`,
    details,
    async ({ page, baseURL }) => {
      const fontRequests: string[] = [];
      const cspMessages: string[] = [];
      page.on("request", (request) => {
        if (request.resourceType() === "font") fontRequests.push(request.url());
      });
      page.on("console", (message) => {
        if (/Content Security Policy/i.test(message.text())) cspMessages.push(message.text());
      });

      await page.goto(path);
      await expect(loaded(page)).toBeVisible();
      const seen = await fonts(page);

      expect(seen.body).toMatch(/^"?Source Serif 4"?,/);
      expect(seen.h1).toMatch(/^"?Source Serif 4"?,/);
      expect(seen.faces).toBeGreaterThan(0);
      expect(seen.loaded).toBeGreaterThan(0);
      expect(seen.check).toBe(true);

      expect(fontRequests.length).toBeGreaterThan(0);
      const origin = new URL(baseURL!).origin;
      for (const url of fontRequests) {
        expect(new URL(url).origin, url).toBe(origin);
        expect(url).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
      }
      expect(cspMessages).toEqual([]);
    },
  );
}

test("on Findings, a Rule id is in --font-mono, not the serif", async ({ page }) => {
  await page.goto("/findings");
  const ruleId = page.locator(".findings-table .rule-id").first();
  await expect(ruleId).toBeVisible();
  const { ruleFont, mono } = await ruleId.evaluate((element) => ({
    ruleFont: getComputedStyle(element).fontFamily,
    mono: getComputedStyle(document.documentElement).getPropertyValue("--font-mono"),
  }));
  expect(squeeze(ruleFont)).toBe(squeeze(mono));
  expect(ruleFont).not.toContain(FAMILY);
});

for (const { name, path, details, loaded } of PAGES) {
  test(
    `${name}, with every font request aborted, the page still shows, in the fallback serif`,
    details,
    async ({ page }) => {
      await page.route("**/*", (route) =>
        route.request().resourceType() === "font" ? route.abort() : route.continue(),
      );
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expect(loaded(page)).toBeVisible();
      const seen = await fonts(page);

      // The stack still names the serif first, but no face of it loaded: the text is in the stack's fallbacks.
      expect(seen.body).toMatch(/serif$/);
      expect(seen.faces).toBeGreaterThan(0);
      expect(seen.loaded).toBe(0);
    },
  );
}
