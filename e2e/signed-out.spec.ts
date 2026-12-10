// The signed-out overview (spec #845, stories 1 and 2, slice 4 #884): a signed-out person reads what each of Warden's
// installs sees, changes and sends where, and signs in with Discord or email from there. No one is signed in: each
// test is tagged as signing in itself, and signs no one in. The Clerk stand-in records each `sso` call on
// `window.__WARDEN_E2E_SSO_CALLS__`; a real Discord round trip is a live-only preview step (slice 6).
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

for (const path of ["/?sign-in=choose", "/people"]) {
  test(
    `signed out at ${path}, the four cards, the Discord button and the email link meet the accessibility floor at each width`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1, name: "Warden" })).toBeVisible();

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

        const discord = page.getByRole("button", { name: "Sign in with Discord" });
        const email = page.getByRole("link", { name: "Sign in with email" });
        await expect(discord).toBeVisible();
        await expect(email).toBeVisible();
        await expectNoSidewaysScroll(page);
        await expectTargets([discord, email, ...links]);
        await expectRings(page, [discord, email, ...links]);
      }
    },
  );
}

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
      const { muted } = await labelColours(page);
      for (const card of INSTALL_CARDS) {
        const region = page.getByRole("region", { name: card.name });
        await expect(region.getByRole("term")).toHaveText(["Sees", "Changes", "Leaves for"]);
        for (const term of await region.getByRole("term").all()) {
          await expectSmallLabel(term, muted, "500");
        }
        await expect(region.getByRole("definition")).toHaveText([
          card.sees,
          card.changes,
          card.leavesLine,
        ]);
      }
    },
  );
}

test(
  "Sign in with Discord asks Clerk for Discord's sso, and Sign in with email opens Clerk's sign-in with sign-up",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.goto("/?sign-in=choose");
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __WARDEN_E2E_SSO_CALLS__?: object[] })
              .__WARDEN_E2E_SSO_CALLS__ ?? [],
        ),
      )
      .toEqual([
        { strategy: "oauth_discord", redirectUrl: "/", redirectCallbackUrl: "/sso-callback" },
      ]);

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
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __WARDEN_E2E_SSO_CALLS__?: object[] })
              .__WARDEN_E2E_SSO_CALLS__ ?? [],
        ),
      )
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
