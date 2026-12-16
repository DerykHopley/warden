// The signed-out overview (spec #845, stories 1 and 2, slice 4 #884): a signed-out person reads what each of Warden's
// installs sees, changes and sends where, and signs in with GitHub, Google, Discord (#1721) or email from there. No one
// is signed in: each test is tagged as signing in itself, and signs no one in. The Clerk stand-in records each `sso`
// call on `window.__WARDEN_E2E_SSO_CALLS__`; a real round trip through a provider is a live-only preview step.
import type { Page } from "@playwright/test";
import { INSTALL_CARDS } from "../dashboard/src/install-cards.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expectSmallLabel, labelColours } from "./label-look.ts";
import { expect, SIGNS_IN_ITSELF, test } from "./session.ts";

const CARDS = [
  "Read-only GitHub App",
  "Write GitHub App",
  "Agent hook",
  "Sign-in through Clerk and Discord",
];
const DATA_DOC =
  "https://github.com/DerykHopley/warden/blob/main/docs/data.md#what-leaves-the-machine";

/** The Agent hook card's Leaves for, one destination a line, each fact word for word as the one line had it (#1536). */
const HOOK_LEAVES = [
  "Warden: redacted on arrival, kept until judged: at most 7 days in the live database, and at most 15 days in any form, backups included.",
  "OpenRouter: the redacted events, for the Judge, with zero data retention routing.",
  "Langfuse: metadata only, never content, for a Judge run on OpenRouter.",
  "A Team that sets its own Judge model sends the events to that model's URL instead, and nothing to OpenRouter or Langfuse.",
];
/** The sign-in buttons' providers, in the page's order (#1721), and the strategy each asks Clerk for. */
const PROVIDERS = ["GitHub", "Google", "Discord"] as const;
const STRATEGIES = { GitHub: "oauth_github", Google: "oauth_google", Discord: "oauth_discord" };
/** Each `sso` call the stand-in for Clerk recorded on this page. */
const ssoCalls = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __WARDEN_E2E_SSO_CALLS__?: object[] }).__WARDEN_E2E_SSO_CALLS__ ?? [],
  );
/** The cards' disclosure's summary (#1536): the cards sit folded under it, after the sign-ins. */
const SUMMARY = "What each install sees, changes and sends";
/** The windows the page is checked in: a phone's first screen, a small laptop's, a wide one's (#1536). */
const WINDOWS = [
  { width: 390, height: 844 },
  { width: 1024, height: 768 },
  { width: 1600, height: 900 },
];
/** The line under the lede at each address: none at `/?sign-in=choose`, whose return path is `/` (#1536). */
const RETURN_LINES: Record<string, string | null> = {
  "/?sign-in=choose": null,
  "/people": "Sign in to go on to the page you opened.",
};

for (const colorScheme of ["light", "dark"] as const) {
  for (const path of ["/?sign-in=choose", "/people"]) {
    test(
      `signed out at ${path} in ${colorScheme}, the bar's link home and every sign-in come first in the window, then the folded cards, all meeting the accessibility floor at each width`,
      SIGNS_IN_ITSELF,
      async ({ page }) => {
        await page.emulateMedia({ colorScheme });
        for (const size of WINDOWS) {
          await page.setViewportSize(size);
          await page.goto(path);
          await expect(
            page.getByRole("heading", { level: 1, name: "Sign in to Warden", exact: true }),
          ).toBeVisible();
          const home = page.getByRole("banner").getByRole("link", { name: "Warden", exact: true });
          await expect(home).toHaveAttribute("href", "/");
          const returnLine = RETURN_LINES[path];
          if (returnLine === null) {
            await expect(page.getByText(/^Sign in to (finish|go on)/)).toHaveCount(0);
          } else {
            await expect(page.getByText(returnLine!, { exact: true })).toBeVisible();
          }

          // Every sign-in sits in the window as the page opens, before the visitor scrolls, in its order (#1721):
          // GitHub, Google, Discord, then the email link, each under the one before.
          const buttons = PROVIDERS.map((provider) =>
            page.getByRole("button", { name: `Sign in with ${provider}`, exact: true }),
          );
          await expect(page.getByRole("button", { name: /^Sign in with / })).toHaveCount(3);
          const email = page.getByRole("link", { name: "Sign in with email" });
          const signIns = [...buttons, email];
          let above = 0;
          for (const signIn of signIns) {
            await expect(signIn).toBeVisible();
            const box = await signIn.boundingBox();
            expect(box!.y, `${size.width}px`).toBeGreaterThanOrEqual(above);
            expect(box!.y + box!.height, `${size.width}px`).toBeLessThanOrEqual(size.height);
            above = box!.y + box!.height;
          }

          // The cards' disclosure is closed on load: no card shows until it opens.
          const summary = page.getByText(SUMMARY, { exact: true });
          await expect(summary).toBeVisible();
          await expect(page.getByRole("region")).toHaveCount(0);
          await summary.click();

          const links = [];
          for (const name of CARDS) {
            const card = page.getByRole("region", { name });
            await expect(card).toBeVisible();
            await expect(card.getByRole("term")).toHaveText(["Sees", "Changes", "Leaves for"]);
            for (const line of await card.getByRole("definition").all()) {
              await expect(line).toBeVisible();
              await expect(line).not.toHaveText("");
            }
            const link = card.getByRole("link", { name: "What leaves the machine" });
            await expect(link).toHaveAttribute("href", DATA_DOC);
            links.push(link);
          }
          await expect(page.getByRole("region")).toHaveCount(CARDS.length);

          await expectNoSidewaysScroll(page);
          await expectTargets([home, summary, ...signIns, ...links]);
          await expectRings(page, [home, summary, ...signIns, ...links]);
        }
      },
    );
  }
}

/** Where the bar's shield sits in the window: its top and left. */
const shieldAt = async (page: Page) => {
  const box = await page.getByRole("banner").locator(".shield-mark").boundingBox();
  return { top: box!.y, left: box!.x };
};

/**
 * At `width` wide, opens the landing page, presses its Sign in and expects the bar's shield where it was, within half a
 * pixel. `onLanding` runs on the landing page before the shield is read.
 */
const expectShieldStaysToSignIn = async (
  page: Page,
  width: number,
  onLanding?: () => Promise<void>,
) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/");
  await onLanding?.();
  const landing = await shieldAt(page);
  await page.getByRole("banner").getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Sign in to Warden", exact: true }),
  ).toBeVisible();
  const signIn = await shieldAt(page);
  expect(signIn.top, `${width}px`).toBeCloseTo(landing.top, 0);
  expect(signIn.left, `${width}px`).toBeCloseTo(landing.left, 0);
};

// The bar is the landing page's (#1536), so going from the landing to Sign in, its shield stays where it was (#1643):
// under 640px the landing's bar is two rows, and its mark sits in the first.
test(
  "going from the landing page to Sign in, the bar's shield stays in place at each width",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const width of [390, 1024, 1600]) {
      await expectShieldStaysToSignIn(page, width);
    }
  },
);

// The same with classic scroll bars, the ones that take the page's room (a Windows or Linux desktop's) (#1653): the
// landing scrolls and Sign in doesn't, so wide enough for the bar to centre, Sign in has the scroll bar's 15px more and
// the shield moved 7.5px right. Headless Chromium hides scroll bars by default (Playwright's `--hide-scrollbars`), so
// the test starts its own Chromium without it (a launch option can't change per test). Chromium only: the flag is
// Chromium's, and Firefox's headless scroll bars take no room. Launched from the `playwright` fixture, its context is
// traced by the config's `trace: "retain-on-failure"` like the `page` fixture's (a second `tracing.start` is refused).
test(
  "with classic scroll bars, going from the landing page to Sign in, wide enough for the bar to centre, the bar's shield stays in place",
  SIGNS_IN_ITSELF,
  async ({ playwright, browserName, baseURL }) => {
    test.skip(browserName !== "chromium", "--hide-scrollbars is Chromium's");
    const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      for (const width of [1600, 1920]) {
        await expectShieldStaysToSignIn(page, width, async () => {
          await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
          // The landing scrolls, and its scroll bar takes room: otherwise this test proves nothing.
          const barWidth = await page.evaluate(
            () => window.innerWidth - document.documentElement.clientWidth,
          );
          expect(barWidth, `${width}px`).toBeGreaterThan(0);
        });
      }
    } finally {
      await context.close();
      await browser.close();
    }
  },
);

// Spec #1448, story 11 (#1489): each install card's terms wear the app's Small label, as the rest of the app's labels
// do, over their words as written. Token values are resolved in the page, so the test follows the scheme.
for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out at /?sign-in=choose in ${colorScheme}, each install card's Sees, Changes and Leaves for wear the Small label over their words`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto("/?sign-in=choose");
      await page.getByText(SUMMARY, { exact: true }).click();
      const { muted } = await labelColours(page);
      for (const card of INSTALL_CARDS) {
        const region = page.getByRole("region", { name: card.name });
        await expect(region.getByRole("term")).toHaveText(["Sees", "Changes", "Leaves for"]);
        for (const term of await region.getByRole("term").all()) {
          await expectSmallLabel(term, muted, "500");
        }
        const [sees, changes, leaves] = await region.getByRole("definition").all();
        await expect(sees!).toHaveText(card.sees);
        await expect(changes!).toHaveText(card.changes);
        // One line a destination: a list when there's more than one line (the Agent hook's, #1536).
        if (card.leavesLines.length === 1) {
          await expect(leaves!).toHaveText(card.leavesLines[0]!);
          await expect(leaves!.getByRole("listitem")).toHaveCount(0);
        } else {
          await expect(leaves!.getByRole("listitem")).toHaveText([...card.leavesLines]);
        }
      }
      await expect(
        page.getByRole("region", { name: "Agent hook" }).getByRole("listitem"),
      ).toHaveText(HOOK_LEAVES);
    },
  );
}

test(
  "Sign in with GitHub, Google or Discord asks Clerk for that provider's sso, and Sign in with email opens Clerk's sign-in with sign-up",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // A fresh page for each: once one starts, the page is leaving for its provider, and the others wait (#1721).
    for (const provider of PROVIDERS) {
      await page.goto("/?sign-in=choose");
      const button = page.getByRole("button", { name: `Sign in with ${provider}`, exact: true });
      await button.click();
      await expect
        .poll(() => ssoCalls(page))
        .toEqual([
          {
            strategy: STRATEGIES[provider],
            redirectUrl: "/",
            redirectCallbackUrl: "/sso-callback",
          },
        ]);
      await expect(button).toHaveAttribute("aria-busy", "true");
    }

    await page.getByRole("link", { name: "Sign in with email" }).click();
    await expect(page).toHaveURL(/\/\?sign-in=email$/);
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
    await expect(page.getByRole("region")).toHaveCount(0);

    // A reload keeps the email form.
    await page.reload();
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
  },
);

// A way back (#1292): the email form opened from the landing page's Sign up links back to it from its h1, "Warden", so
// the visitor needs no Back button.
test(
  "the email form opened from the landing page's Sign up links back to the landing page from its h1, meeting the accessibility floor at each width",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await page.getByRole("link", { name: "Sign up", exact: true }).click();
      await expect(page.getByText("sign-in, with sign-up")).toBeVisible();

      const home = page
        .getByRole("heading", { level: 1, name: "Warden" })
        .getByRole("link", { name: "Warden", exact: true });
      await expect(home).toHaveAttribute("href", "/");
      await expectNoSidewaysScroll(page);
      await expectTargets([home]);
      await expectRings(page, [home]);
    }

    await page
      .getByRole("heading", { level: 1, name: "Warden" })
      .getByRole("link", { name: "Warden", exact: true })
      .click();
    await expect(page).toHaveURL(/\/$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Secure agents. Secure business." }),
    ).toBeVisible();
  },
);

// The return path (#892): GitHub's Setup URL after an install, opened signed out, is where either sign-in comes back to.
test(
  "signed out at a deep link, Discord's sso and the email form both come back to it",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    const deepLink = "/setup/github?installation_id=1";
    await page.goto(deepLink);
    // It says why it asks: the GitHub link waits on this sign-in (#1536).
    await expect(
      page.getByText("Sign in to finish linking GitHub.", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect
      .poll(() => ssoCalls(page))
      .toEqual([
        { strategy: "oauth_discord", redirectUrl: deepLink, redirectCallbackUrl: "/sso-callback" },
      ]);

    await page.getByRole("link", { name: "Sign in with email" }).click();
    await expect(page).toHaveURL(/\/setup\/github\?installation_id=1&sign-in=email$/);
    await expect(page.getByText("sign-in, with sign-up")).toBeVisible();
    await expect(
      page.getByText(`Back to ${deepLink} after sign-in`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(`Back to ${deepLink} after sign-up`, { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("region")).toHaveCount(0);
  },
);
