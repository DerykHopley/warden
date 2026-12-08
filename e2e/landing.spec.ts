// The landing page (#1284): a signed-out visitor at `/` sees what Warden is and its totals so far, and chooses Sign in
// or Sign up. Every other signed-out address keeps going straight to sign-in (the signed-out overview), and comes back
// to itself after. No one is signed in at the start: each test is tagged as signing in itself. The Clerk stand-in
// records each `sso` call on `window.__WARDEN_E2E_SSO_CALLS__`; signing in is the stand-in's session set before the
// next load, at the address the sign-in would come back to.
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expect, GRACE, SIGNS_IN_ITSELF, test } from "./session.ts";

const HEADLINE = "Secure agents. Secure business.";
const headline = (page: Page) => page.getByRole("heading", { level: 1, name: HEADLINE });
const TOTALS = [
  ["Teams", "8"],
  ["Repos scanned", "48"],
  ["Scans run", "26"],
  ["Findings raised", "74"],
];

/** The params of each `sso` call the page made, in order. */
const ssoCalls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __WARDEN_E2E_SSO_CALLS__?: { redirectUrl: string }[] })
        .__WARDEN_E2E_SSO_CALLS__ ?? [],
  );

for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, / shows the headline, both buttons and the four totals, and nothing scrolls sideways at each width`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/");
        await expect(headline(page)).toBeVisible();

        const signIn = page.getByRole("link", { name: "Sign in", exact: true });
        const signUp = page.getByRole("link", { name: "Sign up", exact: true });
        const scan = page.getByRole("link", { name: "Scan your repos" });
        const how = page.getByRole("link", { name: "See how it works" });
        for (const link of [signIn, signUp, scan, how]) await expect(link).toBeVisible();

        const totals = page.getByRole("region", { name: "Warden so far" });
        await expect(totals.getByRole("term")).toHaveText(TOTALS.map(([name]) => name!));
        await expect(totals.getByRole("definition")).toHaveText(TOTALS.map(([, value]) => value!));
        await expect(totals.getByText("Live totals, December 2026 · in beta")).toBeVisible();

        const modules = page
          .getByRole("navigation", { name: "Warden", exact: true })
          .getByRole("link");
        await expect(modules).toHaveText(["Guard", "Patch", "Vouch", "Docs"]);
        for (const link of await modules.all()) await expect(link).toBeVisible();

        await expectNoSidewaysScroll(page);
        const targets = [signIn, signUp, scan, how, ...(await modules.all())];
        await expectTargets(targets);
        await expectRings(page, targets);
      }
    },
  );
}

test(
  "Sign up and Scan your repos open Clerk's sign-in-or-up",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const name of ["Sign up", "Scan your repos"]) {
      await page.goto("/");
      await page.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(/\/\?sign-in=email$/);
      await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
      await expect(headline(page)).toHaveCount(0);
    }
  },
);

test(
  "signed out, /me goes straight to sign-in, not the landing page, and signing in comes back to /me",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await page.goto("/me");
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);

    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect.poll(() => ssoCalls(page)).toMatchObject([{ redirectUrl: "/me" }]);
    await page.getByRole("link", { name: "Sign in with email" }).click();
    await expect(page.getByText("Back to /me after sign-in", { exact: true })).toBeVisible();

    await signIn(GRACE);
    await page.goto("/me");
    await expect(page).toHaveURL(/\/me$/);
    await expect(page.getByRole("heading", { level: 1, name: "Me" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);

test(
  "Sign in opens the sign-in page, and signing in lands on the person's usual first page, not the landing page",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/\?sign-in=choose$/);
    await expect(headline(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect.poll(() => ssoCalls(page)).toMatchObject([{ redirectUrl: "/" }]);

    // Signed in, the sign-in comes back to `/`: a Member's first page is Findings.
    await signIn(GRACE);
    await page.goto("/");
    await expect(page).toHaveURL(/\/findings$/);
    await expect(page.getByRole("banner").getByRole("link", { name: "Findings" })).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);

test(
  "an invitation's link at /?__clerk_status=sign_up shows the sign-in-or-up page, not the landing page",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.goto("/?__clerk_status=sign_up");
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
    await expect(headline(page)).toHaveCount(0);
  },
);
