// The GitHub app's not-ready state from the keyboard (#1043): its Retry answered 500, then 503, shows only a line, so
// focus falls back to the heading Retry sits under (#1041), and that heading shows Warden's focus ring, as every other
// focusable heading does (docs/design.md: a 3px `--accent` outline at a 2px offset). As Ada, Acme's Admin. Only the app
// call is faked: every other call reaches the server, and nothing writes.
import type { Locator, Page } from "@playwright/test";
import { ADA, expect, test } from "./session.ts";

/** Answers each GET of `path` with a 500 first, then a 503 in the server's words: this Warden has no settings for it. */
async function failThenNotSetUp(page: Page, path: string) {
  let asked = 0;
  await page.route(`**${path}`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked += 1;
    return asked === 1
      ? route.fulfill({ status: 500, json: { error: "boom" } })
      : route.fulfill({ status: 503, json: { error: "This app isn't set up here" } });
  });
}

/** Presses `retry` from the keyboard, reached from the control before it, as a keyboard user does. */
async function retryFromKeyboard(page: Page, retry: Locator) {
  await retry.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
}

/** Fails unless `heading` has focus and shows Warden's ring: 3px solid in `--accent`, offset 2px. */
async function expectWardenRing(heading: Locator) {
  await expect(heading).toBeFocused();
  const ring = await heading.evaluate((el) => {
    const style = getComputedStyle(el);
    // `--accent` as the browser computes it, from an element coloured with it, so both read as the same rgb() form.
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    el.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      style: style.outlineStyle,
      width: style.outlineWidth,
      offset: style.outlineOffset,
      color: style.outlineColor,
      accent,
    };
  });
  expect(ring).toEqual({
    style: "solid",
    width: "3px",
    offset: "2px",
    color: ring.accent,
    accent: ring.accent,
  });
}

const CONNECT_PAGES = [
  {
    app: "read",
    path: "/api/github/app",
    url: "/setup/github?installation_id=42&setup_action=install",
    heading: "Connect GitHub",
    line: "GitHub isn't set up on this Warden.",
  },
  {
    app: "write",
    path: "/api/github/write-app",
    url: "/setup/github/write?installation_id=77&setup_action=install",
    heading: "Grant write access",
    line: "Fix PRs aren't set up on this Warden.",
  },
];

for (const { app, path, url, heading, line } of CONNECT_PAGES) {
  test(`on the ${app} app's Connect page, Retry answered 500 then 503 leaves focus on the h1 "${heading}", with Warden's ring (#1043)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await failThenNotSetUp(page, path);
    await page.goto(url);

    const retry = page.getByRole("button", { name: "Retry" });
    await retryFromKeyboard(page, retry);

    await expect(page.getByText(line)).toBeVisible();
    await expectWardenRing(page.getByRole("heading", { level: 1, name: heading }));
  });
}

const SETUP_SECTIONS = [
  { section: "GitHub", path: "/api/github/app", line: "GitHub isn't set up on this Warden." },
  {
    section: "Grant write access",
    path: "/api/github/write-app",
    line: "Fix PRs aren't set up on this Warden.",
  },
];

for (const { section, path, line } of SETUP_SECTIONS) {
  test(`in Setup's ${section} section, Retry answered 500 then 503 leaves focus on its h2, with Warden's ring (#1043)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await failThenNotSetUp(page, path);
    await page.goto("/setup");

    const region = page.getByRole("region", { name: section });
    await retryFromKeyboard(page, region.getByRole("button", { name: "Retry" }));

    await expect(region.getByText(line)).toBeVisible();
    await expectWardenRing(region.getByRole("heading", { level: 2, name: section }));
  });
}
