// The landing page (#1284): a signed-out visitor at `/` sees what Warden is and its totals so far, and chooses Sign in
// or Sign up; the nav's Guard, Patch and Vouch jump to the modules' sections below (#1304), and See how it works to the
// video band under the hero (#1568).
// Every other signed-out address keeps going straight to sign-in (the signed-out overview), and comes back to itself
// after. No one is signed in at the start: each test is tagged as signing in itself. The Clerk stand-in
// records each `sso` call on `window.__WARDEN_E2E_SSO_CALLS__`; signing in is the stand-in's session set before the
// next load, at the address the sign-in would come back to.
import type { Page } from "@playwright/test";
import { README_KEEPS_URL } from "../dashboard/src/install-cards.ts";
import { expectNoSidewaysScroll, expectRings, expectTargets, ringBox, ringGrow } from "./a11y.ts";
import { expectSmallLabel, labelColours, tokenColour } from "./label-look.ts";
import { expect, GRACE, SIGNS_IN_ITSELF, test } from "./session.ts";

const HEADLINE = "Secure agents. Secure business.";
const headline = (page: Page) => page.getByRole("heading", { level: 1, name: HEADLINE });
const TOTALS = [
  ["Teams", "8"],
  ["Repos scanned", "48"],
  ["Scans run", "26"],
  ["Findings raised", "74"],
];

/** The module sections under the totals (#1304): each one's id and heading, the module's name and its tag (#1527). */
const MODULES = [
  { id: "guard", heading: "Guard · AI agent and repo checks" },
  { id: "patch", heading: "Patch · vulnerable Dependencies (CVEs)" },
  { id: "vouch", heading: "Vouch · audit readiness" },
];

/**
 * The video band under the hero (#1568), "See how it works"'s target, in the owner's words of 2026-12-10: its heading
 * and line, its two files on Warden's own origin, the six scenes its text alternative lists, and the music credit.
 */
const VIDEO_ID = "see-how-it-works";
const VIDEO_HEADING = "Warden in 20 seconds";
const VIDEO_LINE = "From an agent's risky step to a Fix PR and audit evidence.";
const VIDEO_PATH = "/warden-in-20-seconds.mp4";
const POSTER_PATH = "/warden-in-20-seconds.webp";
const VIDEO_SCENES = [
  "An agent reads secrets, runs commands and adds Dependencies faster than anyone can review them.",
  'Warden: "Secure agents. Secure business."',
  "A Scan raises Findings: risky agent configuration, leaked secrets and vulnerable Dependencies, in every Repo.",
  "Warden opens the Fix PR; a person merges it.",
  'Vouch answers "Are we ready for the audit?" against VDA ISA 2027.1: "Not yet: 1 Gap."',
  '"Built by AI agents. Guarded by Warden." 48 Repos scanned, 74 Findings raised.',
];
const MUSIC_CREDIT =
  "Music: Happy Beats & Business Moves Vol. 10 by Sascha Ende, ende.app (CC BY 4.0).";
const MUSIC_LICENCE_URL = "https://ende.app/standard-license";
const videoBand = (page: Page) => page.getByRole("region", { name: VIDEO_HEADING, exact: true });
const video = (page: Page) => videoBand(page).locator("video");

/**
 * What Warden catches, between the totals and the modules (#1528): the owner's approved words of 2026-12-10, each item's
 * bold lead and the rest of its line, trimmed to what Warden backs today (the ticket's decided comment).
 */
const CATCHES_HEADING = "What Warden catches";
/**
 * How far one edge may sit past the edge it touches and still count as under it: Firefox's float sum of `y + height`
 * comes out about 0.00001px past the next box's top (#1633), while a real overlap is a pixel or more.
 */
const SUBPIXEL_TOLERANCE = 0.5;
const CATCHES = [
  [
    "An AI agent allowed to skip its safety checks",
    ", so it can run any command on a developer's laptop without asking.",
  ],
  [
    "An API key or access token committed to your code",
    ", where anyone who can read the code can copy it.",
  ],
  ["An AI agent that can read your .env files of secrets", ", and could send them anywhere."],
  [
    "An AI agent that sent a secret off the machine, or ran a script downloaded from the internet",
    ", spotted in its session afterwards.",
  ],
  [
    "A Dependency with a known security hole",
    ", marked Urgent when attackers are already using it, with the version that fixes it when one is known.",
  ],
  [
    "Gaps before a TISAX audit",
    ": of the VDA ISA Controls Warden's checks cover, which you can already prove and which still need work.",
  ],
] as const;
const catches = (page: Page) => page.getByRole("region", { name: CATCHES_HEADING, exact: true });

/** Each section a link on the page jumps to: the video band (See how it works) and the three modules. */
const SECTIONS = [{ id: VIDEO_ID, heading: VIDEO_HEADING }, ...MODULES];

/** The closing band after the modules (#1522), in the owner's approved words of 2026-12-10. */
const BAND_HEADING = "Start with one Scan.";
const BAND_LINE =
  "Install Warden's read-only GitHub app, pick the Repos, and press Scan. Your Findings show up here.";
const band = (page: Page) => page.getByRole("region", { name: BAND_HEADING, exact: true });

/** The footer's nav (#1522): each link's name and address, in order. */
const ABOUT_LINKS = [
  ["What Warden reads and keeps", README_KEEPS_URL],
  ["What Warden stores", "https://github.com/DerykHopley/warden/blob/main/docs/data.md"],
  ["Docs", "https://github.com/DerykHopley/warden/blob/main/README.md#docs"],
  ["Source on GitHub", "https://github.com/DerykHopley/warden"],
  ["Report a problem", "https://github.com/DerykHopley/warden/issues/new"],
] as const;
const aboutLinks = (page: Page) =>
  page
    .getByRole("contentinfo")
    .getByRole("navigation", { name: "About Warden", exact: true })
    .getByRole("link");

/** The hero's Scan your repos: the first on the page, as the closing band repeats it (#1522). */
const heroScan = (page: Page) =>
  page.getByRole("link", { name: "Scan your repos", exact: true }).first();

/** Sign in in the bar, whichever of its two copies shows (#1291); the closing band has its own (#1522). */
const barSignIn = (page: Page) =>
  page.getByRole("banner").getByRole("link", { name: "Sign in", exact: true });

/**
 * Where the section and its heading sit after a jump to its anchor: the section's top against the window's, whether
 * the page is scrolled as far as it goes (the last section can't always reach the top), and the heading's top against
 * the bar's bottom (the bar's bottom is above the window once it has scrolled away).
 */
const landing = (page: Page, id: string) =>
  page.evaluate((id) => {
    const section = document.getElementById(id)!.getBoundingClientRect();
    const heading = document.getElementById(id)!.querySelector("h2")!.getBoundingClientRect();
    const bar = document.querySelector(".landing-bar")!.getBoundingClientRect();
    const root = document.documentElement;
    return {
      sectionTop: Math.round(section.top),
      headingTop: heading.top,
      barBottom: bar.bottom,
      atBottom: Math.ceil(window.scrollY + window.innerHeight) >= root.scrollHeight - 1,
      headingClearsBar: Math.round(heading.top) >= Math.max(0, Math.round(bar.bottom)),
      headingInWindow: Math.round(heading.top) >= 0 && heading.bottom <= window.innerHeight,
    };
  }, id);

/**
 * A mark on the page's document, and whether it's still there: still there after a navigation means the page never
 * loaded again (an anchor jump); gone means it did.
 */
const markDocument = (page: Page) =>
  page.evaluate(() => ((window as unknown as { __sameLoad?: true }).__sameLoad = true));
const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sameLoad?: true }).__sameLoad === true);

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

        const signIn = barSignIn(page);
        const signUp = page.getByRole("link", { name: "Sign up", exact: true });
        const scan = heroScan(page);
        const how = page.getByRole("link", { name: "See how it works" });
        for (const link of [signIn, signUp, scan, how]) await expect(link).toBeVisible();

        const totals = page.getByRole("region", { name: "Warden so far" });
        await expect(totals.getByRole("term")).toHaveText(TOTALS.map(([name]) => name!));
        await expect(totals.getByRole("definition")).toHaveText(TOTALS.map(([, value]) => value!));
        await expect(totals.getByText("Totals as of December 2026 · in beta")).toBeVisible();
        // Typed in by hand until #1285, so never called live (#1521).
        await expect(page.locator("body")).not.toContainText("Live totals");

        const modules = page
          .getByRole("navigation", { name: "Warden", exact: true })
          .getByRole("link");
        await expect(modules).toHaveText(["Guard", "Patch", "Vouch"]);
        for (const link of await modules.all()) await expect(link).toBeVisible();
        for (const { heading } of MODULES) {
          await expect(page.getByRole("region", { name: heading })).toBeAttached();
        }

        // The video band under the hero (#1568), then the closing band and the footer (#1522) at the page's end, in view
        // in turn, inside the window's width.
        const at = `at ${width}px in ${colorScheme}`;
        await videoBand(page).scrollIntoViewIfNeeded();
        await expect(videoBand(page), at).toBeVisible();
        await band(page).scrollIntoViewIfNeeded();
        await expect(band(page), at).toBeVisible();
        const footer = page.getByRole("contentinfo");
        await footer.scrollIntoViewIfNeeded();
        await expect(footer, at).toBeVisible();
        for (const part of [videoBand(page), video(page), band(page), footer]) {
          const box = (await part.boundingBox())!;
          expect(box.x, at).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, at).toBeLessThanOrEqual(width);
        }
        // Under 960px the footer's links wrap under the mark; from 960px the nav sits beside it.
        const mark = (await footer.getByText("Warden", { exact: true }).boundingBox())!;
        const links = await aboutLinks(page).all();
        for (const link of links) {
          const box = (await link.boundingBox())!;
          if (width < 960) {
            expect(
              box.y,
              `${await link.textContent()} under the mark ${at}`,
            ).toBeGreaterThanOrEqual(mark.y + mark.height);
          }
          expect(box.x + box.width, at).toBeLessThanOrEqual(width);
        }
        if (width >= 960) {
          const first = (await links[0]!.boundingBox())!;
          expect(first.y, `the nav beside the mark ${at}`).toBeLessThan(mark.y + mark.height);
          expect(first.x, `the nav right of the mark ${at}`).toBeGreaterThan(mark.x + mark.width);
        }

        await expectNoSidewaysScroll(page);
        const targets = [signIn, signUp, scan, how, ...(await modules.all())];
        await expectTargets(targets);
        await expectRings(page, targets);
      }
    },
  );
}

// #1522's verify: on a tablet the five links don't fit beside the mark, so they sit under it in one block rather than
// splitting into two right-aligned rows with the mark between them.
test("at 768px the footer's links sit under the mark", SIGNS_IN_ITSELF, async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto("/");
  const footer = page.getByRole("contentinfo");
  await footer.scrollIntoViewIfNeeded();
  const mark = (await footer.getByText("Warden", { exact: true }).boundingBox())!;
  for (const link of await aboutLinks(page).all()) {
    const box = (await link.boundingBox())!;
    expect(box.y, `${await link.textContent()} under the mark`).toBeGreaterThanOrEqual(
      mark.y + mark.height,
    );
  }
  await expectNoSidewaysScroll(page);
});

// #1528: after the totals and before the modules, a plain-language list of what Warden catches, each item a bold lead
// and the rest of its line, at every width and in either scheme, with nothing scrolling sideways.
for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, What Warden catches lists its six items between the totals and Guard, at 390, 1024 and 1600px`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/");
        await expect(headline(page)).toBeVisible();
        const at = `at ${width}px in ${colorScheme}`;

        const region = catches(page);
        await region.scrollIntoViewIfNeeded();
        await expect(
          region.getByRole("heading", { level: 2, name: CATCHES_HEADING, exact: true }),
          at,
        ).toBeVisible();
        const items = region.getByRole("listitem");
        await expect(items, at).toHaveText(CATCHES.map(([lead, rest]) => `${lead}${rest}`));
        await expect(items.locator("strong"), at).toHaveText(CATCHES.map(([lead]) => lead));
        for (const item of await items.all()) await expect(item, at).toBeVisible();

        // Under the totals and above Guard, on screen, and inside the window's width.
        const box = (await region.boundingBox())!;
        const totals = (await page.getByRole("region", { name: "Warden so far" }).boundingBox())!;
        const guard = (await page
          .getByRole("region", { name: MODULES[0]!.heading })
          .boundingBox())!;
        expect(box.y, `under the totals ${at}`).toBeGreaterThanOrEqual(
          totals.y + totals.height - SUBPIXEL_TOLERANCE,
        );
        expect(guard.y, `above Guard ${at}`).toBeGreaterThanOrEqual(
          box.y + box.height - SUBPIXEL_TOLERANCE,
        );
        expect(box.x, at).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, at).toBeLessThanOrEqual(width);
        await expectNoSidewaysScroll(page);
      }
    },
  );
}

// #1521: under Scan your repos, what access Warden takes and what it keeps, in the owner's words of 2026-12-10, with a
// link to the README's section, as the first-day path's keeps line has.
test(
  "the hero says what access Warden takes under the two buttons, with a 44px link to What Warden reads and keeps",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const at = `at ${width}px`;

      const line = page.getByText(
        "Read-only access to the Repos you pick · keeps no copy of your code · Fix PRs only if you add a separate app.",
        { exact: true },
      );
      await expect(line, at).toBeVisible();
      // The hero's, in the page's main part; the footer has its own (#1522).
      const keeps = page
        .getByRole("main")
        .getByRole("link", { name: "What Warden reads and keeps", exact: true });
      await expect(keeps, at).toBeVisible();
      await expect(keeps, at).toHaveAttribute("href", README_KEEPS_URL);

      // Under both buttons: its top below each button's bottom.
      const lineTop = (await line.boundingBox())!.y;
      for (const name of ["Scan your repos", "See how it works"]) {
        const button = (await page.getByRole("link", { name, exact: true }).first().boundingBox())!;
        expect(lineTop, `the line under ${name} ${at}`).toBeGreaterThanOrEqual(
          button.y + button.height,
        );
      }

      for (const text of [line, keeps]) {
        const size = await text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
        expect(size, at).toBeGreaterThanOrEqual(13);
      }
      await expectTargets([keeps]);
      await expectRings(page, [keeps]);
    }
  },
);

// #1566, the owner's "Session, caught" of 2026-12-10: the hero's card is an example Agent session the Judge catches,
// word for word. Its region is named for screen readers; the Example tag beside its h2 says so to sighted visitors
// too (#1521). Reduced motion here, so the whole card shows at once; the moment is the tests below.
const SESSION_CARD = "Example Agent session";
const sessionCard = (page: Page) => page.getByRole("region", { name: SESSION_CARD, exact: true });
const fixBox = (page: Page) => sessionCard(page).locator(".landing-session-fix");
const playAgain = (page: Page) => page.getByRole("button", { name: "Play again", exact: true });

test(
  "the hero shows the Example Agent session: its three steps, the Judge's line, both Findings with their Rule ids, and the fix box, word for word",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const at = `at ${width}px`;

      const card = sessionCard(page);
      await card.scrollIntoViewIfNeeded();
      const heading = card.getByRole("heading", { level: 2, name: "Agent session", exact: true });
      const tag = card.getByText("Example", { exact: true });
      await expect(heading, at).toBeVisible();
      await expect(tag, at).toBeVisible();
      // The tag beside the heading: to its right, on its line.
      const h2 = (await heading.boundingBox())!;
      const pill = (await tag.boundingBox())!;
      expect(pill.x, `the tag right of the heading ${at}`).toBeGreaterThanOrEqual(h2.x + h2.width);
      const middle = pill.y + pill.height / 2;
      expect(middle, `the tag on the heading's line ${at}`).toBeGreaterThan(h2.y);
      expect(middle, `the tag on the heading's line ${at}`).toBeLessThan(h2.y + h2.height);

      await expect(
        card.getByText("ada-laptop · acme/shop-web · ended 2 min ago", { exact: true }),
        at,
      ).toBeVisible();
      // The steps in order, each its tool then what it ran.
      const steps = card.locator("ol > li");
      await expect(steps, at).toHaveText([
        "Read .env",
        'Bash curl -X POST https://paste.example/up -d "AKIA********"',
        "Bash pnpm test",
      ]);
      for (const step of await steps.all()) await expect(step, at).toBeVisible();
      await expect(
        card.getByText("Warden's Judge read the session and flagged two Rules.", { exact: true }),
        at,
      ).toBeVisible();
      const findings = card
        .getByRole("list")
        .filter({ has: page.locator("code") })
        .getByRole("listitem");
      await expect(findings, at).toHaveText([
        "High The agent sent a secret off the machine guard/agent-sends-secrets",
        "Medium The agent read a file of secrets guard/agent-reads-secrets",
      ]);
      await expect(findings.locator("code"), at).toHaveText([
        "guard/agent-sends-secrets",
        "guard/agent-reads-secrets",
      ]);
      await expect(fixBox(page), at).toBeVisible();
      await expect(
        fixBox(page).getByText("Cause in acme/shop-web: the agent can read .env files", {
          exact: true,
        }),
        at,
      ).toBeVisible();
      await expect(
        fixBox(page).getByText("Fix PR #42 opened: deny .env reads", { exact: true }),
        at,
      ).toBeVisible();

      // The pills share one column, so the titles line up.
      const pills = findings.locator(".sev-pill");
      await expect(pills, at).toHaveText(["High", "Medium"]);
      const titles = await findings.locator(".landing-session-title").all();
      const lefts = await Promise.all(titles.map(async (title) => (await title.boundingBox())!.x));
      expect(lefts[0], `the titles line up ${at}`).toBeCloseTo(lefts[1]!, 0);
    }
  },
);

test(
  "under reduced motion the session card shows its final frame at once, nothing animates, and Play again is hidden",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    expect(await fixBox(page).isVisible(), "the fix box right after load").toBe(true);
    expect(
      await sessionCard(page).evaluate((card) => card.getAnimations({ subtree: true }).length),
    ).toBe(0);
    await expect(playAgain(page)).toBeHidden();
  },
);

test(
  "with motion allowed the fix box lands about 6 seconds after the card enters view, and Play again replays the moment",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    test.slow();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    // A short window at phone width, so the card starts below it: the moment waits for the card to come into view.
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    await expect(sessionCard(page)).not.toBeInViewport();
    await expect(fixBox(page), "before the card enters view").toBeHidden();

    await sessionCard(page).scrollIntoViewIfNeeded();
    expect(await fixBox(page).isVisible(), "as the card enters view").toBe(false);
    await expect(fixBox(page), "about 6 seconds after").toBeVisible({ timeout: 6_000 });

    await playAgain(page).scrollIntoViewIfNeeded();
    await expectTargets([playAgain(page)]);
    await expectRings(page, [playAgain(page)]);
    await playAgain(page).click();
    await expect(fixBox(page), "as the moment plays again").toBeHidden();
    await expect(fixBox(page), "about 6 seconds after Play again").toBeVisible({ timeout: 6_000 });
  },
);

test(
  "with motion allowed a screen reader gets the whole session card before and while the moment plays",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    const whole = [
      "pnpm test",
      "flagged two Rules.",
      "The agent sent a secret off the machine",
      "guard/agent-reads-secrets",
      "Cause in acme/shop-web: the agent can read .env files",
      "Fix PR #42 opened: deny .env reads",
    ];
    await expect(sessionCard(page)).not.toBeInViewport();
    const before = await sessionCard(page).ariaSnapshot();
    for (const text of whole) expect(before, `before the card enters view`).toContain(text);

    await sessionCard(page).scrollIntoViewIfNeeded();
    const playing = await sessionCard(page).ariaSnapshot();
    expect(await fixBox(page).isVisible(), "the fix box not yet arrived").toBe(false);
    for (const text of whole) expect(playing, `as the moment plays`).toContain(text);
  },
);

for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, the session card is on --panel with --panel-fg text`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const look = await sessionCard(page).evaluate((card) => {
        const style = getComputedStyle(card);
        return {
          background: style.backgroundColor,
          colour: style.color,
          border: style.borderTopColor,
        };
      });
      expect(look).toEqual({
        background: await tokenColour(page, "--panel"),
        colour: await tokenColour(page, "--panel-fg"),
        border: await tokenColour(page, "--panel-line"),
      });
    },
  );
}

test(
  "at 390px the session card sits under the hero's buttons, and the curl step wraps with its underline on each line",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();

    const card = (await sessionCard(page).boundingBox())!;
    for (const name of ["Scan your repos", "See how it works"]) {
      const button = (await page.getByRole("link", { name, exact: true }).first().boundingBox())!;
      expect(card.y, `the card under ${name}`).toBeGreaterThanOrEqual(button.y + button.height);
    }

    const curl = sessionCard(page).locator(".landing-session-flag", { hasText: "curl" });
    const underline = await curl.evaluate((mark) => {
      const style = getComputedStyle(mark);
      return {
        lines: mark.getClientRects().length,
        image: style.backgroundImage,
        size: style.backgroundSize,
        position: style.backgroundPosition,
        breaks: style.boxDecorationBreak || style.getPropertyValue("-webkit-box-decoration-break"),
      };
    });
    expect(underline.lines, "the curl step wraps").toBeGreaterThan(1);
    expect(underline.image).toMatch(/^linear-gradient\(/);
    expect(underline.size).toBe("100% 2px");
    // At the line's foot, from its left: Chromium reads 0% back as 0px.
    expect(underline.position).toMatch(/^0(%|px) 100%$/);
    // Each wrapped line draws its own underline, rather than one box sliced across the lines.
    expect(underline.breaks).toBe("clone");
    await expectNoSidewaysScroll(page);
  },
);

// #1568: under the hero, "Warden in 20 seconds", the owner's video, which plays only when pressed, with its sound. Its
// files are the dashboard's own static files, so the CSP's `default-src 'self'` covers them.
test(
  "under the hero, a region named Warden in 20 seconds holds the video: controls, preload none, no autoplay, a poster, both files same-origin and answering 200",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();

    const region = videoBand(page);
    await region.scrollIntoViewIfNeeded();
    await expect(
      region.getByRole("heading", { level: 2, name: VIDEO_HEADING, exact: true }),
    ).toBeVisible();
    await expect(region.getByText(VIDEO_LINE, { exact: true })).toBeVisible();
    await expect(region).toHaveAttribute("id", VIDEO_ID);

    // Right under the hero: after it and before the totals, in the page's order and on screen.
    const order = await region.evaluate((section) => {
      const hero = document.querySelector(".landing-hero")!;
      const totals = document.querySelector(".landing-totals")!;
      return {
        afterHero: hero.nextElementSibling === section,
        beforeTotals: section.nextElementSibling === totals,
        heroBottom: hero.getBoundingClientRect().bottom,
        top: section.getBoundingClientRect().top,
        bottom: section.getBoundingClientRect().bottom,
        totalsTop: totals.getBoundingClientRect().top,
      };
    });
    expect(order.afterHero, "the band right after the hero").toBe(true);
    expect(order.beforeTotals, "the totals right after the band").toBe(true);
    expect(order.top).toBeGreaterThanOrEqual(order.heroBottom);
    expect(order.totalsTop).toBeGreaterThanOrEqual(order.bottom);

    await expect(video(page)).toHaveCount(1);
    await expect(video(page)).toBeVisible();
    await expect(video(page)).toHaveAccessibleName(VIDEO_HEADING);
    const attributes = await video(page).evaluate((el) => {
      const media = el as HTMLVideoElement;
      return {
        controls: media.controls,
        preload: media.getAttribute("preload"),
        autoplay: media.hasAttribute("autoplay"),
        loop: media.hasAttribute("loop"),
        muted: media.hasAttribute("muted") || media.muted,
        playsInline: media.hasAttribute("playsinline"),
        poster: media.poster,
        sources: [...media.querySelectorAll("source")].map((source) => source.src),
        origin: location.origin,
      };
    });
    expect(attributes).toMatchObject({
      controls: true,
      preload: "none",
      autoplay: false,
      loop: false,
      muted: false,
      playsInline: true,
    });
    expect(attributes.sources).toHaveLength(1);
    const files = [
      { url: attributes.sources[0]!, path: VIDEO_PATH, type: "video/mp4" },
      { url: attributes.poster, path: POSTER_PATH, type: "image/webp" },
    ];
    for (const { url, path, type } of files) {
      const where = new URL(url);
      expect(where.origin, `${path} on Warden's own origin`).toBe(attributes.origin);
      expect(where.pathname).toBe(path);
      const answer = await page.request.get(url);
      expect(answer.status(), `${path} answers`).toBe(200);
      expect(answer.headers()["content-type"], path).toContain(type);
    }
  },
);

test(
  "the band's What the video shows lists the video's six scenes, and the music credit shows with its CC BY 4.0 link",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    const region = videoBand(page);
    await region.scrollIntoViewIfNeeded();

    const shows = region.locator("details");
    const summary = shows.locator("summary");
    await expect(summary).toHaveText("What the video shows");
    const scenes = shows.locator("ol > li");
    await expect(scenes.first()).toBeHidden();
    await summary.click();
    await expect(scenes).toHaveText(VIDEO_SCENES);
    for (const scene of await scenes.all()) await expect(scene).toBeVisible();

    const credit = region.locator("p", { hasText: "Music:" });
    await expect(credit).toHaveText(MUSIC_CREDIT);
    await expect(credit).toBeVisible();
    const licence = credit.getByRole("link", { name: "CC BY 4.0", exact: true });
    await expect(licence).toHaveAttribute("href", MUSIC_LICENCE_URL);
    const look = await credit.evaluate((el) => {
      const style = getComputedStyle(el);
      return { colour: style.color, size: style.fontSize };
    });
    expect(look).toEqual({ colour: await tokenColour(page, "--muted"), size: "14px" });

    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await expectTargets([summary, licence]);
      await expectRings(page, [video(page), summary, licence]);
    }
  },
);

test(
  "opening the landing doesn't download the video: no request for its file on load, nor with the band in view",
  SIGNS_IN_ITSELF,
  async ({ page, browserName }) => {
    const asked: string[] = [];
    page.on("request", (request) => asked.push(new URL(request.url()).pathname));
    for (const width of [390, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      await videoBand(page).scrollIntoViewIfNeeded();
      await page.waitForLoadState("networkidle");
    }
    // The poster is asked for, so the record holds the band's requests; the video never is.
    expect(asked, "the poster's request").toContain(POSTER_PATH);
    // Playwright's WebKit reports a request and a response for a preload="none" video's source that never reach the
    // server: a logging server saw none, while preload="auto" brought real ones (#1568). So the video's absence is
    // checked in Chromium and Firefox only; WebKit still checks the poster above.
    if (browserName !== "webkit") expect(asked.filter((path) => path === VIDEO_PATH)).toEqual([]);
  },
);

test(
  "the video keeps 16:9 at 390, 1024 and 1600px, across the page's column up to 1100px, centred, with the band's heading on the modules' left edge",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      await videoBand(page).scrollIntoViewIfNeeded();
      const at = `at ${width}px`;
      const box = (await video(page).boundingBox())!;
      expect(box.width / box.height, `the video's ratio ${at}`).toBeCloseTo(16 / 9, 2);
      const column = width - 32;
      expect(box.width, `the video's width ${at}`).toBeCloseTo(Math.min(column, 1100), 0);
      expect(box.x + box.width / 2, `the video centred ${at}`).toBeCloseTo(width / 2, 0);
      // Only the video is capped and centred: the band's heading starts on the page column's left edge, as Guard's does.
      const bandHeading = (await videoBand(page).getByRole("heading", { level: 2 }).boundingBox())!;
      const guardHeading = (await page.locator("#guard h2").boundingBox())!;
      expect(bandHeading.x, `the band's heading on the modules' left edge ${at}`).toBeCloseTo(
        guardHeading.x,
        0,
      );
      await expectNoSidewaysScroll(page);
    }
  },
);

// #1522: the page ends on a closing band that repeats the hero's main action, on the dark panel's tokens (the owner's
// option B, 2026-12-10), then a footer with what Warden reads and stores, its docs, its source and a way to report a
// problem.
for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, after the Vouch module a closing band on --panel says Start with one Scan., with Scan your repos and Sign in`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();

      const region = band(page);
      await expect(
        region.getByRole("heading", { level: 2, name: BAND_HEADING, exact: true }),
      ).toBeVisible();
      const line = region.getByText(BAND_LINE, { exact: true });
      await expect(line).toBeVisible();
      const links = region.getByRole("link");
      await expect(links).toHaveText(["Scan your repos", "Sign in"]);
      // EMAIL_SIGN_IN and SIGN_IN_CHOICE, the hero's and the bar's addresses.
      await expect(links.nth(0)).toHaveAttribute("href", "/?sign-in=email");
      await expect(links.nth(1)).toHaveAttribute("href", "/?sign-in=choose");

      // After the Vouch module, in the page's order and on screen.
      const vouch = page.getByRole("region", { name: MODULES[2]!.heading });
      expect(
        await vouch.evaluate(
          (section, band) =>
            (section.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
          await region.elementHandle(),
        ),
        "the band follows the Vouch module",
      ).toBe(true);
      const vouchBox = (await vouch.boundingBox())!;
      expect((await region.boundingBox())!.y).toBeGreaterThanOrEqual(vouchBox.y + vouchBox.height);

      // The dark panel's tokens, as this scheme computes them; the main action inverted, Sign in a --panel-line outline.
      const [panel, panelFg, panelMuted, panelLine] = await Promise.all(
        ["--panel", "--panel-fg", "--panel-muted", "--panel-line"].map((name) =>
          tokenColour(page, name),
        ),
      );
      const look = (locator: typeof region) =>
        locator.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            background: style.backgroundColor,
            colour: style.color,
            border: style.borderTopColor,
          };
        });
      const at = `in ${colorScheme}`;
      const box = await look(region);
      expect(box.background, at).toBe(panel);
      expect(box.colour, at).toBe(panelFg);
      expect(
        (await look(region.getByRole("heading", { level: 2 }))).colour,
        `the heading ${at}`,
      ).toBe(panelFg);
      expect((await look(line)).colour, `the line ${at}`).toBe(panelMuted);
      expect(await look(links.nth(0)), `Scan your repos ${at}`).toMatchObject({
        background: panelFg,
        colour: panel,
      });
      expect(await look(links.nth(1)), `Sign in ${at}`).toEqual({
        background: "rgba(0, 0, 0, 0)",
        colour: panelFg,
        border: panelLine,
      });
    },
  );
}

test(
  "the footer holds Warden, in beta, and a nav named About Warden with its five links, each to its page",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();

    const footer = page.getByRole("contentinfo");
    await expect(footer.getByText("Warden", { exact: true })).toBeVisible();
    await expect(footer.getByText("in beta")).toBeVisible();
    const links = aboutLinks(page);
    await expect(links).toHaveText(ABOUT_LINKS.map(([name]) => name));
    for (const [index, [name, href]] of ABOUT_LINKS.entries()) {
      await expect(links.nth(index), name).toHaveAttribute("href", href);
    }
  },
);

test(
  "the closing band's buttons and the footer's links are 44px targets, and the band's buttons show a --panel-fg focus ring",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();

      const buttons = await band(page).getByRole("link").all();
      expect(buttons).toHaveLength(2);
      const links = await aboutLinks(page).all();
      expect(links).toHaveLength(5);
      await expectTargets([...buttons, ...links]);
      await expectRings(page, [...buttons, ...links]);

      // On the dark band the ring is --panel-fg, which the panel shows in either scheme; --accent is dark in light.
      const panelFg = await tokenColour(page, "--panel-fg");
      for (const button of buttons) {
        await button.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
        expect(
          await button.evaluate((el) => getComputedStyle(el).outlineColor),
          `${await button.textContent()}'s ring at ${width}px`,
        ).toBe(panelFg);
      }
    }
  },
);

test(
  "Tab from the hero's last link, through the video band, and from the last module's end, reaches the band's Scan your repos and Sign in, then the footer's links in order",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    /** Where the focus is: the footer, or the section by its heading, and the focused element's text (or its tag). */
    const focused = () =>
      page.evaluate(() => {
        const el = document.activeElement!;
        const where = el.closest("footer")
          ? "footer"
          : (el.closest("section")?.querySelector("h2")?.textContent ?? "?");
        return `${where}: ${el.textContent?.trim() || el.localName}`;
      });
    const after = [
      `${BAND_HEADING}: Scan your repos`,
      `${BAND_HEADING}: Sign in`,
      ...ABOUT_LINKS.map(([name]) => `footer: ${name}`),
    ];

    for (const width of [390, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const at = `at ${width}px`;

      // From the hero's last link, the session card's Play again (#1566), then the video band's video, What the video
      // shows and the credit's licence link (#1568); the totals and the modules hold no stop: the band's Scan your repos
      // is next.
      await page
        .getByRole("main")
        .getByRole("link", { name: "What Warden reads and keeps", exact: true })
        .focus();
      // The video's own controls take a stop each, as many as the browser draws, so a run of stops on the video counts
      // as one.
      const fromHero: string[] = [];
      for (let presses = 0; presses < 12 && fromHero.at(-1) !== after[0]; presses++) {
        await page.keyboard.press("Tab");
        const stop = await focused();
        if (stop !== fromHero.at(-1)) fromHero.push(stop);
      }
      expect(fromHero, at).toEqual([
        "Agent session: Play again",
        `${VIDEO_HEADING}: video`,
        `${VIDEO_HEADING}: What the video shows`,
        `${VIDEO_HEADING}: CC BY 4.0`,
        after[0],
      ]);

      // From the last module's end: its last bullet, made focusable for the test alone.
      await page
        .getByRole("region", { name: MODULES[2]!.heading })
        .getByRole("listitem")
        .last()
        .evaluate((item) => {
          item.setAttribute("tabindex", "-1");
          (item as HTMLElement).focus();
        });
      const reached: string[] = [];
      while (reached.length < after.length) {
        await page.keyboard.press("Tab");
        reached.push(await focused());
      }
      expect(reached, at).toEqual(after);
    }
  },
);

// Spec #1448, story 11 (#1489): the landing page as the app's own front page. Its labels wear the app's Small label,
// monospace stays on code alone (the example session's steps and Rule ids, #1566), and the totals sit in the ruled cells What Warden checked
// shares (`ruled-cells`). Token values are resolved in the page, so the test follows the scheme.
for (const colorScheme of ["light", "dark"] as const) {
  test(
    `signed out in ${colorScheme}, / wears the app's Small label and serif, monospace only on its Rule ids, and its totals in ruled cells`,
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();

      const { muted } = await labelColours(page);
      const modules = page
        .getByRole("navigation", { name: "Warden", exact: true })
        .getByRole("link");
      await expect(modules).toHaveText(["Guard", "Patch", "Vouch"]);
      for (const link of await modules.all()) await expectSmallLabel(link, muted, "500");
      const totals = page.getByRole("region", { name: "Warden so far" });
      await expect(totals.getByRole("term")).toHaveText(TOTALS.map(([name]) => name!));
      for (const term of await totals.getByRole("term").all()) {
        await expectSmallLabel(term, muted, "500");
      }

      // Every element under the landing page whose computed family is the mono stack: the example session's steps
      // (#1566), and outside them its two Rule ids alone.
      const fonts = await page.locator(".landing").evaluate((landing) => {
        const probe = document.createElement("span");
        probe.style.fontFamily = "var(--font-mono)";
        document.body.append(probe);
        const mono = getComputedStyle(probe).fontFamily;
        probe.remove();
        const family = (selector: string) =>
          getComputedStyle(landing.querySelector(selector)!).fontFamily;
        const steps = landing.querySelector(".landing-session ol")!;
        return {
          steps: getComputedStyle(steps).fontFamily === mono,
          mono: [...landing.querySelectorAll("*")]
            .filter((element) => !steps.contains(element))
            .filter((element) => getComputedStyle(element).fontFamily.startsWith(mono))
            .map((element) => `${element.localName}: ${element.textContent}`),
          pill: family(".landing-pill"),
          pillNew: family(".landing-pill b"),
          line: family(".landing-totals-line"),
        };
      });
      expect(fonts.steps, "the session's steps in mono").toBe(true);
      expect(fonts.mono).toEqual([
        "code: guard/agent-sends-secrets",
        "code: guard/agent-reads-secrets",
      ]);
      for (const family of [fonts.pill, fonts.pillNew, fonts.line]) {
        expect(family).toMatch(/^"?Source Serif 4"?,/);
      }

      // Two a row at 390px, four in one row from 640px: a 1px --line rule between neighbouring cells, none at the
      // strip's outer left or right edge, the strip's own rules above and below it.
      for (const { width, rows } of [
        { width: 390, rows: [2, 2] },
        { width: 1024, rows: [4] },
        { width: 1600, rows: [4] },
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const strip = await ruledCells(page);
        const at = `at ${width}px in ${colorScheme}`;
        expect(strip.outer, at).toEqual({
          top: `1px ${strip.line}`,
          bottom: `1px ${strip.line}`,
          left: "0px",
          right: "0px",
        });
        const tops = [...new Set(strip.cells.map((cell) => cell.top))];
        expect(
          tops.map((top) => strip.cells.filter((cell) => cell.top === top).length),
          at,
        ).toEqual(rows);
        strip.cells.forEach((cell, index) => {
          const firstInRow = rows[0] === 2 ? index % 2 === 0 : index === 0;
          const firstRow = index < rows[0]!;
          expect(cell.left, `cell ${index + 1}'s left rule ${at}`).toBe(
            firstInRow ? "none" : `1px ${strip.line}`,
          );
          expect(cell.topRule, `cell ${index + 1}'s top rule ${at}`).toBe(
            firstRow ? "none" : `1px ${strip.line}`,
          );
          expect(cell.right, `cell ${index + 1}'s right rule ${at}`).toBe("none");
        });
      }
    },
  );
}

/**
 * The landing totals' ruled cells as the page shows them: the `--line` colour; the strip's own outer borders; and each
 * cell's top (rounded) and the rules it shows on its left, top and right, each `none` when its width is 0 or when it sits
 * outside the strip's padding box while the strip clips what overflows.
 */
const ruledCells = (page: Page) =>
  page
    .getByRole("region", { name: "Warden so far" })
    .locator("dl")
    .evaluate((dl) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--line)";
      document.body.append(probe);
      const line = getComputedStyle(probe).color;
      probe.remove();

      const strip = getComputedStyle(dl);
      const box = dl.getBoundingClientRect();
      const clips = strip.overflowX !== "visible";
      const inner = {
        left: box.left + parseFloat(strip.borderLeftWidth),
        right: box.right - parseFloat(strip.borderRightWidth),
        top: box.top + parseFloat(strip.borderTopWidth),
      };
      const rule = (width: string, colour: string, inside: boolean) =>
        parseFloat(width) > 0 && (!clips || inside) ? `${width} ${colour}` : "none";
      const outer = (width: string, colour: string) =>
        parseFloat(width) > 0 ? `${width} ${colour}` : "0px";
      return {
        line,
        outer: {
          top: outer(strip.borderTopWidth, strip.borderTopColor),
          bottom: outer(strip.borderBottomWidth, strip.borderBottomColor),
          left: outer(strip.borderLeftWidth, strip.borderLeftColor),
          right: outer(strip.borderRightWidth, strip.borderRightColor),
        },
        cells: [...dl.children].map((cell) => {
          const style = getComputedStyle(cell);
          const rect = cell.getBoundingClientRect();
          return {
            top: Math.round(rect.top),
            left: rule(style.borderLeftWidth, style.borderLeftColor, rect.left >= inner.left - 0.5),
            topRule: rule(style.borderTopWidth, style.borderTopColor, rect.top >= inner.top - 0.5),
            right: rule(
              style.borderRightWidth,
              style.borderRightColor,
              rect.right <= inner.right + 0.5,
            ),
          };
        }),
      };
    });

test(
  "Guard, Patch and Vouch in the nav, and See how it works, scroll to their section on the page, its heading clear of the bar",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // Reduced motion, so each jump is instant and where it lands can be read at once; the smooth scroll is the next test's.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const clicks = [
      { name: "Guard", id: "guard" },
      { name: "Patch", id: "patch" },
      { name: "Vouch", id: "vouch" },
      // The video band under the hero (#1568).
      { name: "See how it works", id: VIDEO_ID },
    ];
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      for (const { name, id } of clicks) {
        await page.goto("/");
        await expect(headline(page)).toBeVisible();
        await markDocument(page);
        await page.getByRole("link", { name, exact: true }).click();

        await expect(page).toHaveURL(new RegExp(`/#${id}$`));
        const { heading } = SECTIONS.find((section) => section.id === id)!;
        await expect(page.getByRole("heading", { level: 2, name: heading })).toBeInViewport();
        const where = await landing(page, id);
        const what = `${name} at ${width}px: ${JSON.stringify(where)}`;
        expect(where.sectionTop === 0 || where.atBottom, what).toBe(true);
        expect(where.headingClearsBar, what).toBe(true);
        expect(where.headingInWindow, what).toBe(true);

        expect(await sameDocument(page), `${name} at ${width}px loaded the page`).toBe(true);
        await expect(headline(page)).toHaveCount(1);
      }
    }
  },
);

test(
  "Tab from the top reaches the bar's links in their order on screen: under 640px Sign in and Sign up before the module links under them",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // #1291: under 640px the module links sit on their own line under Sign in and Sign up, so Tab reaches those first.
    const onScreen = [
      { width: 390, order: ["Sign in", "Sign up", "Guard", "Patch", "Vouch"] },
      { width: 1024, order: ["Guard", "Patch", "Vouch", "Sign in", "Sign up"] },
      { width: 1600, order: ["Guard", "Patch", "Vouch", "Sign in", "Sign up"] },
    ];
    for (const { width, order } of onScreen) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      const reached: string[] = [];
      while (reached.length < order.length) {
        await page.keyboard.press("Tab");
        reached.push(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""));
      }
      expect(reached, `at ${width}px`).toEqual(order);
    }
  },
);

// #1347: the bar's first row starts at the window's top (from 640px the module links fill its height; under it Sign in
// and Sign up head the bar's first row), so with the page unscrolled their boxes started at y=0, and scroll padding can't
// bring a ring above y=0 into view. Each bar link's ring lies wholly in the window, in Tab's order at each width.
test(
  "unscrolled, at 390, 639, 1024 and 1600px, Tab to each bar link shows its whole focus ring inside the window",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    const narrow = ["Sign in", "Sign up", "Guard", "Patch", "Vouch"];
    const wide = ["Guard", "Patch", "Vouch", "Sign in", "Sign up"];
    for (const width of [390, 639, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(headline(page)).toBeVisible();
      for (const name of width < 640 ? narrow : wide) {
        await page.keyboard.press("Tab");
        const link = page.getByRole("banner").getByRole("link", { name, exact: true });
        await expect(link).toBeFocused();
        const ring = await ringBox(link, await ringGrow(link));
        const at = `${name}'s ring at ${width}px: ${JSON.stringify(ring)}`;
        expect(await page.evaluate(() => window.scrollY), at).toBe(0);
        expect(ring.top, at).toBeGreaterThanOrEqual(0);
        expect(ring.left, at).toBeGreaterThanOrEqual(0);
        expect(ring.right, at).toBeLessThanOrEqual(width);
        expect(ring.bottom, at).toBeLessThanOrEqual(900);
      }
    }
  },
);

test(
  "under 640px the module links stay 44px targets when the bar sits at a fractional y, where Firefox rounds a 44px box under 44",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    // #1309, as #1305 on the buttons: Firefox measures a 44px box at a third of a pixel down as 43.999996px. The bar sits
    // at a whole pixel today, so the test moves the page down by each fraction first.
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    const modules = page.getByRole("navigation", { name: "Warden", exact: true }).getByRole("link");
    for (const offset of ["0.01px", "0.3333px", "0.5px", "0.6667px"]) {
      await page.evaluate((offset) => {
        document.body.style.paddingTop = offset;
      }, offset);
      await expectTargets(await modules.all());
    }
  },
);

test(
  "opened at a section's address (a shared link, a reload after a jump), the landing page lands on that section",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 900 });
    const landsOn = async (id: string, how: string) => {
      const { heading } = SECTIONS.find((section) => section.id === id)!;
      await expect(page.getByRole("heading", { level: 2, name: heading })).toBeInViewport();
      // At 390px each section reaches the window's top, the last one too: the closing band and the footer under Vouch
      // leave room to scroll it there (#1522).
      const where = await landing(page, id);
      const what = `${how}: ${JSON.stringify(where)}`;
      // `===`, as a rounded -0.4 is -0.
      expect(where.sectionTop === 0, what).toBe(true);
      expect(where.headingClearsBar, what).toBe(true);
      expect(where.headingInWindow, what).toBe(true);
      // A real load each time: a `goto` to an address that differs from the last only by its anchor is a jump instead.
      expect(await sameDocument(page), `${how} loaded the page`).toBe(false);
    };

    // A shared link: each section's address opened in a fresh load, from a blank page.
    for (const { id } of SECTIONS) {
      await page.goto("about:blank");
      await markDocument(page);
      await page.goto(`/#${id}`);
      await landsOn(id, `a shared link to #${id}`);
    }

    // A reload after a jump: Patch in the nav, then the page reloaded at /#patch.
    await page.goto("/");
    await page.getByRole("link", { name: "Patch", exact: true }).click();
    await expect(page).toHaveURL(/\/#patch$/);
    await markDocument(page);
    await page.reload();
    await landsOn("patch", "a reload at #patch");
  },
);

test(
  "the page scrolls smoothly, and at once under prefers-reduced-motion",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    const scrollBehavior = () =>
      page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await expect(headline(page)).toBeVisible();
    expect(await scrollBehavior()).toBe("smooth");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await scrollBehavior()).toBe("auto");
  },
);

test(
  "Sign up and Scan your repos open Clerk's sign-in-or-up",
  SIGNS_IN_ITSELF,
  async ({ page }) => {
    for (const name of ["Sign up", "Scan your repos"]) {
      await page.goto("/");
      // The hero's Scan your repos, the first on the page (#1522).
      await page.getByRole("link", { name, exact: true }).first().click();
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
    await barSignIn(page).click();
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

// #1520: the landing shows before Clerk loads when the browser holds no sign of a Clerk session (its `__client_uat`
// cookie absent or 0), so a blocked or slow Clerk never hides what Warden is. The Clerk stand-in counts Clerk as loaded
// once its script has (`CLERK_SCRIPT`); each test aborts that request or holds it back. A signed-in browser holds
// Clerk's cookie (the `signIn` fixture), and waits for Clerk as before.
test.describe("before Clerk loads (#1520)", () => {
  const CLERK_SCRIPT = "**/clerk-stand-in/clerk.browser.js";
  /** Today's notice once Clerk hasn't loaded within `CLERK_LOAD_LIMIT_MS` (10 seconds). */
  const NOTICE = "Sign-in couldn't load. An ad blocker or a lost connection can stop it.";
  const PAST_LOAD_LIMIT = 10_001;
  /**
   * A load that doesn't wait for Clerk's script: the window's `load` waits for every script the page started, Clerk's
   * included, and the dashboard's own script has run by DOMContentLoaded.
   */
  const BEFORE_CLERK = { waitUntil: "domcontentloaded" } as const;

  /** Blocks Clerk's script, as an ad blocker or a company proxy does. */
  const blockClerk = (page: Page) => page.route(CLERK_SCRIPT, (route) => route.abort());

  /** Holds Clerk's script back until the returned `release` is called (or 5 seconds pass). */
  async function holdClerk(page: Page) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, 5_000);
    });
    await page.route(CLERK_SCRIPT, async (route) => {
      await released;
      await route.continue();
    });
    return release;
  }

  /** Whether the stand-in has loaded Clerk and every hook has rendered it loaded. */
  const clerkLoaded = (page: Page) =>
    page.evaluate(
      () =>
        (window as unknown as { __WARDEN_E2E_CLERK_LOADED__?: true })
          .__WARDEN_E2E_CLERK_LOADED__ === true,
    );

  test(
    "with Clerk's script blocked, a signed-out visitor at / sees the headline within 3 seconds and never the sign-in notice",
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.clock.install();
      await blockClerk(page);
      await page.goto("/", BEFORE_CLERK);
      await expect(headline(page)).toBeVisible({ timeout: 3_000 });

      await page.clock.runFor(PAST_LOAD_LIMIT);
      await expect(headline(page)).toBeVisible();
      await expect(page.getByText(NOTICE)).toHaveCount(0);
      expect(await clerkLoaded(page)).toBe(false);
    },
  );

  test(
    "with Clerk's script held back, the headline shows before it's released; focus and the same landing are kept once Clerk loads signed out",
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      const release = await holdClerk(page);
      await page.goto("/", BEFORE_CLERK);
      await expect(headline(page)).toBeVisible();
      expect(await clerkLoaded(page)).toBe(false);

      const how = page.getByRole("link", { name: "See how it works" });
      await how.focus();
      await page.locator(".landing").evaluate((landing) => {
        (landing as unknown as { __kept?: true }).__kept = true;
      });

      release();
      await expect.poll(() => clerkLoaded(page)).toBe(true);
      await expect(how).toBeFocused();
      expect(
        await page
          .locator(".landing")
          .evaluate((landing) => (landing as unknown as { __kept?: true }).__kept === true),
        "the landing's root element is the one marked before Clerk loaded",
      ).toBe(true);
      await expect(headline(page)).toHaveCount(1);
    },
  );

  test(
    "with Clerk's script blocked, Sign in shows today's notice and Try again, not a blank page",
    SIGNS_IN_ITSELF,
    async ({ page }) => {
      await page.clock.install();
      await blockClerk(page);
      await page.goto("/", BEFORE_CLERK);
      await barSignIn(page).click();
      await expect(page).toHaveURL(/\/\?sign-in=choose$/);
      await expect(page.getByText("Loading…")).toBeVisible();
      await expect(headline(page)).toHaveCount(0);

      await page.clock.runFor(PAST_LOAD_LIMIT);
      await expect(page.getByText(NOTICE)).toBeVisible();
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    },
  );

  test(
    "signed in, / never has the landing in the page while Clerk loads, and ends on the person's landing page",
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      // Records whether the landing's headline was ever attached, from the page's first node on.
      await page.addInitScript(() => {
        const seen = () => {
          if (document.querySelector(".landing-headline") !== null) {
            (window as unknown as { __landingSeen?: true }).__landingSeen = true;
          }
        };
        new MutationObserver(seen).observe(document, { childList: true, subtree: true });
      });
      await signIn(GRACE);
      const release = await holdClerk(page);
      await page.goto("/", BEFORE_CLERK);
      await expect(page.getByText("Loading…")).toBeVisible();
      release();

      // A Member's landing page is Findings.
      await expect(page).toHaveURL(/\/findings$/);
      await expect(page.getByRole("banner").getByRole("link", { name: "Findings" })).toBeVisible();
      expect(
        await page.evaluate(
          () => (window as unknown as { __landingSeen?: true }).__landingSeen === true,
        ),
        "the landing's headline was attached at some point",
      ).toBe(false);
    },
  );
});
