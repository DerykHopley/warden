// Story 1: an Admin connects GitHub from Setup. GitHub isn't reached: the App's settings (`/api/github/app`), GitHub's
// sign-in page and the link's answer are faked in the browser, so the test sees what the dashboard sends each of them.
// The rest is the real server on the seeded database: Acme has no repos linked.
// Story 2: Cedar's two Repo Assets and their stale Guard Scan (the global setup's), with nothing faked in the browser.
// The server has no GitHub settings, so the Scan Job it starts ends each Guard Scan failed: it has no way to read a repo.
// The global setup holds each Scan Job a few seconds before it runs, so the new Scan reads queued first.
import { createHash } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import {
  ADA,
  CEDAR,
  CEDAR_REPOS,
  expect,
  GRACE,
  HEDY,
  KATHERINE,
  switchCatalogue,
  test,
} from "./session.ts";

const APP = { slug: "warden-reader", client_id: "Iv23li-e2e-client" };
const repo = (name: string) => ({
  asset: { kind: "repo", ref: `https://github.com/acme/${name}` },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
});
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

test("an Admin installs the app, signs in with GitHub and links installation 42 to the Team", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(ADA);
  await page.route("**/api/github/app", (route) => route.fulfill({ json: APP }));
  let signInUrl: URL | undefined;
  // GitHub answers with a redirect; the fake answers with a page that sends the browser back the same way, as
  // WebKit's Playwright can't fulfill a route with a redirect status (#285).
  await page.route("https://github.com/login/oauth/authorize**", (route) => {
    signInUrl = new URL(route.request().url());
    const back = new URL("/setup/github/callback", baseURL);
    back.searchParams.set("code", "the-code");
    back.searchParams.set("state", signInUrl.searchParams.get("state") ?? "");
    return route.fulfill({
      contentType: "text/html",
      body: `<script>location.replace(${JSON.stringify(back.toString())})</script>`,
    });
  });
  const linkCalls: unknown[] = [];
  await page.route("**/api/github/installations", (route) => {
    // Setup's read of the linked installations (#413) goes on to the server: only the link is faked.
    if (route.request().method() !== "POST") return route.fallback();
    linkCalls.push(route.request().postDataJSON());
    return route.fulfill({
      status: 201,
      json: { installation_id: 42, repos: [repo("web"), repo("api")], scan: null },
    });
  });

  await page.goto("/setup");
  await expect(page.getByRole("heading", { level: 1, name: "Setup" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Install the GitHub app" })).toHaveAttribute(
    "href",
    "https://github.com/apps/warden-reader/installations/new",
  );

  // GitHub sends the Admin back to the App's Setup URL once the app is installed.
  await page.goto("/setup/github?installation_id=42&setup_action=install");
  await expect(
    page.getByText(
      "GitHub installed the app. Last step: sign in with GitHub so Warden can check you manage installation 42, and link it to Acme.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign in with GitHub" }).click();

  // The callback came back with the sign-in's own `state` (the fake GitHub above echoes it), and linked only because it
  // matched the kept attempt's; the code and state then left the address bar.
  await expect(page.getByText("Linked installation 42: 2 repos.")).toBeVisible();
  expect(page.url()).toBe(new URL("/setup/github/callback", baseURL).toString());
  expect(signInUrl?.searchParams.get("client_id")).toBe(APP.client_id);
  expect(signInUrl?.searchParams.get("state")).toBeTruthy();
  expect(signInUrl?.searchParams.get("code_challenge_method")).toBe("S256");
  // GitHub sends the Admin back to the origin they started on, a preview's included (#275).
  expect(signInUrl?.searchParams.get("redirect_uri")).toBe(
    new URL("/setup/github/callback", baseURL).toString(),
  );
  expect(linkCalls).toHaveLength(1);
  const sent = linkCalls[0] as { installation_id: number; code: string; code_verifier: string };
  expect(sent.installation_id).toBe(42);
  expect(sent.code).toBe("the-code");
  expect(s256(sent.code_verifier)).toBe(signInUrl?.searchParams.get("code_challenge"));
  await expect(page.getByRole("link", { name: "Back to Setup" })).toHaveAttribute("href", "/setup");
});

// #977: See Findings is a full page load, so Back loads the callback again, with its query gone and its kept attempt
// used up. The link worked, so the page reads no failure: a quiet line, or the success line where the browser kept the
// page as it was.
test("an Admin who links, follows See Findings and presses Back sees no failure", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(ADA);
  await page.route("**/api/github/app", (route) => route.fulfill({ json: APP }));
  await page.route("https://github.com/login/oauth/authorize**", (route) => {
    const signInUrl = new URL(route.request().url());
    const back = new URL("/setup/github/callback", baseURL);
    back.searchParams.set("code", "the-code");
    back.searchParams.set("state", signInUrl.searchParams.get("state") ?? "");
    return route.fulfill({
      contentType: "text/html",
      body: `<script>location.replace(${JSON.stringify(back.toString())})</script>`,
    });
  });
  // A link that started the repos' first Scan, so the page offers See Findings (#968).
  await page.route("**/api/github/installations", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({
      status: 201,
      json: {
        installation_id: 42,
        repos: [repo("web"), repo("api")],
        scan: {
          id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
          module: "guard",
          state: "queued",
          assets: [repo("web").asset, repo("api").asset],
          rules: ["guard/secret-in-repo"],
          queued_at: "2026-11-25T09:00:00.000Z",
          started_at: null,
          ended_at: null,
          progress: { current: null, done: [] },
        },
      },
    });
  });
  const linked = page.getByText("Linked installation 42: 2 repos.");

  await page.goto("/setup/github?installation_id=42&setup_action=install");
  await page.getByRole("button", { name: "Sign in with GitHub" }).click();
  await expect(linked).toBeVisible();
  await page.getByRole("link", { name: "See Findings" }).click();
  await expect(page).toHaveURL(new URL("/findings", baseURL).toString());
  await page.goBack();

  await expect(page).toHaveURL(new URL("/setup/github/callback", baseURL).toString());
  await expect(page.getByText("Nothing to finish here.").or(linked)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back to Setup" })).toHaveAttribute("href", "/setup");
});

// Story 5 (#224): an Admin grants write access from Setup, with Warden's second GitHub app, the write app. The e2e
// server's write app reaches only the GitHub fake (`fake-github.ts`), which answers no sign-in, so the write app's
// settings and the grant's answer are faked in the browser, as story 1's are; GitHub's sign-in page is faked the same
// way.
const WRITE_APP = { slug: "warden-writer", client_id: "Iv23li-e2e-writer" };
type Sent = { installation_id: number; code: string; code_verifier: string };

/**
 * Fakes the write app's settings and GitHub's sign-in page, which echoes the sign-in's state back to its
 * `redirect_uri`, and answers the grant with `grant`. Returns what GitHub and the grant were sent.
 */
async function fakeWriteApp(page: Page, grant: (sent: Sent) => { status: number; json: unknown }) {
  const seen: { signInUrl?: URL; sent: Sent[] } = { sent: [] };
  await page.route("**/api/github/write-app", (route) => route.fulfill({ json: WRITE_APP }));
  await page.route("https://github.com/login/oauth/authorize**", (route) => {
    const signInUrl = new URL(route.request().url());
    seen.signInUrl = signInUrl;
    const back = new URL(signInUrl.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", "the-code");
    back.searchParams.set("state", signInUrl.searchParams.get("state") ?? "");
    return route.fulfill({
      contentType: "text/html",
      body: `<script>location.replace(${JSON.stringify(back.toString())})</script>`,
    });
  });
  await page.route("**/api/github/write-installations", (route) => {
    const sent = route.request().postDataJSON() as Sent;
    seen.sent.push(sent);
    return route.fulfill(grant(sent));
  });
  return seen;
}

const writeAccess = (page: Page) => page.getByRole("region", { name: "Grant write access" });

test("an Admin installs the write app, signs in with GitHub and grants write access through installation 77 (story 5)", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(ADA);
  const seen = await fakeWriteApp(page, (sent) => ({
    status: 201,
    json: {
      installation_id: sent.installation_id,
      granted_by: "user_ada",
      granted_at: "2026-11-26T09:14:00.000Z",
    },
  }));
  // The Team's grant as the server would answer it: none until the grant is made.
  await page.route("**/api/github/write-grant", (route) =>
    route.fulfill({
      json: {
        installations: seen.sent.map((sent) => ({
          installation_id: sent.installation_id,
          granted_by: "user_ada",
          granted_at: "2026-11-26T09:14:00.000Z",
        })),
      },
    }),
  );

  await page.goto("/setup");
  await expect(writeAccess(page).getByText("No write access granted.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Install the write app" })).toHaveAttribute(
    "href",
    "https://github.com/apps/warden-writer/installations/new",
  );

  // GitHub sends the Admin back to the write app's Setup URL once it is installed.
  await page.goto("/setup/github/write?installation_id=77&setup_action=install");
  await expect(page.getByRole("heading", { level: 1, name: "Grant write access" })).toBeVisible();
  await expect(
    page.getByText(
      "GitHub installed the write app. Last step: sign in with GitHub so Warden can check you manage installation 77, and grant Acme write access through it.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign in with GitHub" }).click();

  await expect(page.getByText("Write access granted through installation 77.")).toBeVisible();
  const callback = new URL("/setup/github/write/callback", baseURL).toString();
  expect(page.url()).toBe(callback);
  expect(seen.signInUrl?.searchParams.get("client_id")).toBe(WRITE_APP.client_id);
  expect(seen.signInUrl?.searchParams.get("state")).toBeTruthy();
  expect(seen.signInUrl?.searchParams.get("code_challenge_method")).toBe("S256");
  expect(seen.signInUrl?.searchParams.get("redirect_uri")).toBe(callback);
  expect(seen.sent).toHaveLength(1);
  expect(seen.sent[0]!.installation_id).toBe(77);
  expect(seen.sent[0]!.code).toBe("the-code");
  expect(s256(seen.sent[0]!.code_verifier)).toBe(
    seen.signInUrl?.searchParams.get("code_challenge"),
  );

  await page.getByRole("link", { name: "Back to Setup" }).click();
  await expect(
    writeAccess(page).getByText(/^Write access granted: installation 77, /),
  ).toBeVisible();
});

test("an Admin's grant refused by the server shows its words, and Setup still has no write access (story 5)", async ({
  page,
  signIn,
}) => {
  await signIn(ADA);
  const seen = await fakeWriteApp(page, () => ({
    status: 409,
    json: { error: "This installation's permissions aren't the write app's" },
  }));

  await page.goto("/setup/github/write?installation_id=77&setup_action=install");
  await page.getByRole("button", { name: "Sign in with GitHub" }).click();

  await expect(page.getByRole("alert")).toHaveText(
    "This installation's permissions aren't the write app's",
  );
  expect(seen.sent).toHaveLength(1);
  // The Team's grant from the real server, which no grant reached.
  await page.getByRole("link", { name: "Back to Setup" }).click();
  await expect(writeAccess(page).getByText("No write access granted.")).toBeVisible();
});

// #1330: a fixable Finding's "Let Warden open Fix PRs on Setup" link lands on Grant write access, and a keyboard or
// screen-reader user starts there: focus goes to the heading it lands on, not the page's top. Acme has no write grant.
test("an Admin opened at #setup-write, with no write grant, lands with focus on the Grant write access heading (#1330)", async ({
  page,
  signIn,
}) => {
  await page.setViewportSize({ width: 1024, height: 500 });
  await signIn(ADA);
  await page.goto("/setup#setup-write");

  await expect(writeAccess(page).getByText("No write access granted.")).toBeVisible();
  const heading = page.getByRole("heading", { level: 2, name: "Grant write access" });
  await expect(heading).toBeInViewport();
  await expect(heading).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("setup-write");
});

test("a Member sees an Admin grants write access, with no install link, and the Team's empty grant (story 5)", async ({
  page,
  signIn,
}) => {
  await signIn(GRACE);
  await page.goto("/setup");

  await expect(writeAccess(page).getByText("An Admin grants write access.")).toBeVisible();
  await expect(writeAccess(page).getByText("No write access granted.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Install the write app" })).toHaveCount(0);
});

// Story 16 (#224): an Admin reads how to set up the write app on Setup. The e2e server has the write app's settings
// (for story 6's Fix PR, e2e/fix-pr.spec.ts), so both cases fake its settings route in the browser, as story 5's do:
// as the server answers it without them (503), and with them.
const howTo = (page: Page) => writeAccess(page).locator("details");

/** Fakes the write app's settings route as a Warden without the write app answers it. */
const withoutWriteApp = (page: Page) =>
  page.route("**/api/github/write-app", (route) =>
    route.fulfill({ status: 503, json: { error: "Fix PRs aren't set up on this Warden" } }),
  );

/** Fails unless the how-to's three steps show, with this Warden's own URLs and the three permissions. */
async function expectHowToSteps(page: Page, origin: string) {
  const steps = howTo(page).getByRole("heading", { level: 3 });
  await expect(steps).toHaveText([
    "Register the app on GitHub",
    "Give Warden the keys",
    "Install and link it",
  ]);
  for (const url of [`${origin}/setup/github/write/callback`, `${origin}/setup/github/write`]) {
    await expect(howTo(page).getByText(url, { exact: true })).toBeVisible();
  }
  for (const permission of [
    "Contents: Read and write",
    "Pull requests: Read and write",
    "Metadata: Read-only",
  ]) {
    await expect(howTo(page).getByText(permission, { exact: true })).toBeVisible();
  }
}

test("an Admin on a Warden without the write app sees how to set it up, open, on this Warden's URLs (story 16)", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(ADA);
  await withoutWriteApp(page);
  await page.goto("/setup");

  await expect(writeAccess(page).getByText("Fix PRs aren't set up on this Warden.")).toBeVisible();
  await expect(howTo(page)).toHaveAttribute("open");
  await expectHowToSteps(page, new URL(baseURL!).origin);
});

test("an Admin with the write app sees its install link, and opens the how-to to the same steps (story 16)", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(ADA);
  await page.route("**/api/github/write-app", (route) => route.fulfill({ json: WRITE_APP }));
  await page.goto("/setup");

  await expect(page.getByRole("link", { name: "Install the write app" })).toBeVisible();
  await expect(howTo(page)).not.toHaveAttribute("open");
  await expect(
    howTo(page).getByRole("heading", { name: "Register the app on GitHub" }),
  ).toBeHidden();

  await howTo(page).getByText("How to set up the write app").click();

  await expect(howTo(page)).toHaveAttribute("open");
  await expectHowToSteps(page, new URL(baseURL!).origin);
});

// #1585: the write app's 503 with a write grant (the lost-settings line), then with the grants read refused (its
// refusal and Retry, no 503 line). The 503 and the grants are faked in the browser; the words and the how-to's states
// are Setup.test.tsx's, so this only finds each state's lines and measures them at each width.
const WRITE_LOST_SETTINGS =
  "This Warden has lost its write app settings, so write access can't be granted to another account. Whoever runs this Warden adds them again, with the steps below.";
for (const width of [390, 1024, 1600]) {
  test(`at ${width}px, the write lost-settings line and the grants' refusal wrap, nothing scrolling sideways (#1585)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await withoutWriteApp(page);
    let grants: { status: number; json: object } = {
      status: 200,
      json: {
        installations: [
          {
            installation_id: 42,
            granted_by: "user_ada",
            granted_at: "2026-11-26T09:14:00.000Z",
          },
        ],
      },
    };
    await page.route("**/api/github/write-grant", (route) =>
      route.request().method() === "GET" ? route.fulfill(grants) : route.fallback(),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/setup");

    const lost = writeAccess(page).getByText(WRITE_LOST_SETTINGS);
    await expect(lost).toBeVisible();
    await expect(
      writeAccess(page).getByText(/^Write access granted: installation 42, /),
    ).toBeVisible();
    await expect(howTo(page)).not.toHaveAttribute("open");
    const clientWidth = await expectNoSidewaysScroll(page);
    const expectInside = async (line: Locator) => {
      const box = (await line.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(clientWidth);
    };
    await expectInside(lost);

    grants = { status: 500, json: { error: "Internal error" } };
    await page.reload();

    const refused = writeAccess(page).getByText("Warden's server isn't answering");
    await expect(refused).toBeVisible();
    await expect(writeAccess(page).getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(writeAccess(page).getByText("Fix PRs aren't set up on this Warden.")).toHaveCount(
      0,
    );
    await expect(writeAccess(page).getByText(WRITE_LOST_SETTINGS)).toHaveCount(0);
    await expect(howTo(page)).not.toHaveAttribute("open");
    await expectNoSidewaysScroll(page);
    await expectInside(refused);
  });
}

// #1538: a Team with a linked installation on a Warden that has lost the read app's settings (its route answers 503),
// and a repo whose last Scan failed. The linked installation, the 503 and the repo are faked in the browser. The words
// and the how-to's states are Setup.test.tsx's, so this only finds the new lines and measures them at each width.
const LOST_SETTINGS =
  "This Warden has lost its GitHub app settings, so another account can't be added. Whoever runs this Warden adds them again, with the steps below.";
for (const width of [390, 1024, 1600]) {
  test(`at ${width}px, the lost-settings line and a failed Scan's row wrap, nothing scrolling sideways (#1538)`, async ({
    page,
    signIn,
  }) => {
    await signIn(ADA);
    await page.route("**/api/github/app", (route) =>
      route.fulfill({ status: 503, json: { error: "GitHub isn't set up here" } }),
    );
    await page.route("**/api/github/installations", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: {
              installations: [{ installation_id: 42, linked_at: "2026-11-27T09:14:00.000Z" }],
            },
          })
        : route.fallback(),
    );
    const ref = `https://github.com/acme/${"long-repo-name".repeat(6)}`;
    await page.route("**/api/repos", (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: {
              repos: [
                {
                  ...repo("web"),
                  asset: { kind: "repo", ref },
                  last_scan: {
                    id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
                    module: "guard",
                    state: "failed",
                    assets: [{ kind: "repo", ref }],
                    rules: ["guard/secret-in-repo"],
                    queued_at: "2026-11-25T09:00:00.000Z",
                    started_at: "2026-11-25T09:00:20.000Z",
                    ended_at: "2026-11-25T09:14:00.000Z",
                    progress: { current: null, done: [] },
                  },
                },
              ],
            },
          })
        : route.fallback(),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/setup");

    const lost = page.getByRole("region", { name: "GitHub" }).getByText(LOST_SETTINGS);
    await expect(lost).toBeVisible();
    const failed = page.getByRole("region", { name: "Repos" }).getByText(/^Failed, /);
    await expect(failed).toBeVisible();

    const clientWidth = await expectNoSidewaysScroll(page);
    for (const line of [lost, failed]) {
      const box = (await line.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(clientWidth);
    }
  });
}

/**
 * Each listed repo's row as [ref, last Scan words]. Read with `evaluate` on the list, never `evaluateAll`: Playwright
 * runs an `evaluateAll` locator in the page's own world, where naming the region (`ariaLabelledByElements`) crashes
 * Firefox's page process; `evaluate` finds the list in Playwright's isolated world first (#285). The repo list is the
 * region's last: the Scan progress panel's lines sit above it (spec #1275, story 8).
 */
const repoRows = (page: Page) =>
  page
    .getByRole("region", { name: "Repos" })
    .getByRole("list")
    .last()
    .evaluate((list) =>
      [...list.children].map((item) => [...item.children].map((part) => part.textContent ?? "")),
    );

test("an Admin starts Scan now and sees each repo's last Scan go from failed, through under way, to failed again (story 2)", async ({
  page,
  signIn,
}) => {
  // The Scan Job is a child process of the server, and the page reads the list again only every 5 s.
  test.setTimeout(60_000);
  await signIn(HEDY, CEDAR);
  const starts: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/scans") {
      starts.push(request.postDataJSON());
    }
  });
  // Held, not faked: the request goes on to the real server once the test has seen the busy button.
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/scans", async (route) => {
    await released;
    await route.continue();
  });

  await page.goto("/setup");
  const scanNow = page.getByRole("button", { name: "Scan now" });
  await expect(scanNow).toBeEnabled();
  const before = await repoRows(page);
  expect(before.map(([ref]) => ref)).toEqual(CEDAR_REPOS);
  for (const [, words] of before) expect(words).toMatch(/^Failed, /);

  await scanNow.click();
  await expect(scanNow).toHaveAttribute("aria-busy", "true");
  await expect(scanNow).toBeDisabled();
  // The list as the server answers it after the start, not only as the 202 named it. The e2e server holds each Scan
  // Job for a moment before it runs, so that answer can't come after the Job has already failed the Scan.
  const reread = page.waitForResponse(
    (res) => res.request().method() === "GET" && new URL(res.url()).pathname === "/api/repos",
  );
  release();
  await reread;

  // The Scan progress panel (spec #1275, story 8) in place of "A Scan is under way.".
  const progress = page.getByRole("region", { name: "Repos" }).getByRole("status");
  await expect(progress).toHaveText("Starting the Scan…");
  await expect(page.getByText("A Scan is under way.")).toHaveCount(0);
  await expect(scanNow).toBeDisabled();
  for (const [, words] of await repoRows(page)) expect(words).toMatch(/^(Queued|Running)$/);
  expect(starts).toEqual([
    { module: "guard", assets: CEDAR_REPOS.map((ref) => ({ kind: "repo", ref })) },
  ]);

  // No reload: the page reads the list again every 5 s until the Scan ends, and the panel stays to say how.
  await expect(scanNow).toBeEnabled({ timeout: 45_000 });
  await expect(progress).toHaveText("The Scan failed after 0 of 2 Repos.");
  const after = await repoRows(page);
  for (const [i, [, words]] of after.entries()) {
    expect(words).toMatch(/^Failed, /);
    expect(words).not.toBe(before[i]![1]);
  }
  expect(starts).toHaveLength(1);
});

// Spec #1275, story 8: the e2e server can't read a Repo, so `GET /api/repos` and the start are answered in the browser,
// each read with the Scan as far as the test has moved it: queued, then the second of three Repos being read, then done.
test("an Admin presses Scan now on three Repos and sees the Scan start, each Repo checked with a moving bar, and the result (spec #1275, story 8)", async ({
  page,
  signIn,
}) => {
  // The page reads the list again only every 5 s.
  test.setTimeout(60_000);
  await signIn(ADA);
  const ref = (name: string) => `https://github.com/acme/${name}`;
  const asset = (name: string) => ({ kind: "repo", ref: ref(name) });
  const THREE = ["robot-arm", "planner", "docs-site"];
  const read = (name: string, found: number) => ({ asset: asset(name), outcome: "read", found });
  const progressAt = [
    { state: "queued", progress: { current: null, done: [] } },
    { state: "running", progress: { current: asset("planner"), done: [read("robot-arm", 1)] } },
    {
      state: "done",
      progress: {
        current: null,
        done: [read("robot-arm", 1), read("planner", 0), read("docs-site", 2)],
      },
    },
  ];
  /** How far the Scan is: none started yet, then each of `progressAt` in turn. */
  let at = -1;
  const theScan = () => ({
    id: "5d0c8a8e-6c39-4f7e-9f0b-8d1f4c3a2b10",
    module: "guard",
    ...progressAt[at]!,
    assets: THREE.map(asset),
    rules: ["guard/secret-in-repo"],
    queued_at: "2026-12-08T09:00:00.000Z",
    started_at: at === 0 ? null : "2026-12-08T09:00:20.000Z",
    ended_at: at === 2 ? "2026-12-08T09:01:00.000Z" : null,
  });
  await page.route("**/api/repos", (route) =>
    route.fulfill({
      json: {
        repos: THREE.map((name) => ({
          ...repo(name),
          last_scan: at < 0 ? null : theScan(),
        })),
      },
    }),
  );
  await page.route("**/api/scans", (route) => {
    at = 0;
    return route.fulfill({ status: 202, json: theScan() });
  });

  await page.goto("/setup");
  const repos = page.getByRole("region", { name: "Repos" });
  const status = repos.getByRole("status");
  const bar = repos.getByRole("progressbar", { name: "Scan progress" });
  const lines = repos.locator(".scan-progress-repos li");
  const CHECKING_FOR = "Checking for: secrets, agent permissions and agent tools.";
  await expect(repos.getByText("Never scanned")).toHaveCount(3);
  // No panel yet: only its status region, empty on the page, so a screen reader announces the start (#1321).
  await expect(status).toBeEmpty();
  await expect(bar).toHaveCount(0);

  await repos.getByRole("button", { name: "Scan now" }).click();
  await expect(status).toHaveText("Starting the Scan…");
  await expect(bar).toHaveAttribute("aria-valuetext", "0 of 3 Repos");
  await expect(repos.getByText(CHECKING_FOR)).toBeVisible();
  await expect(repos.getByText("A Scan is under way.")).toHaveCount(0);

  at = 1;
  await expect(status).toHaveText(`Checking ${ref("planner")} · 2 of 3 Repos`, {
    timeout: 10_000,
  });
  await expect(bar).toHaveAttribute("aria-valuenow", "1");
  await expect(bar).toHaveAttribute("aria-valuetext", "1 of 3 Repos");
  await expect(lines).toHaveText([
    `✓${ref("robot-arm")} 1 Finding`,
    `…${ref("planner")} checking`,
    `·${ref("docs-site")}`,
  ]);
  await expect(repos.getByText(CHECKING_FOR)).toBeVisible();

  at = 2;
  await expect(status).toHaveText("Scan done.", { timeout: 10_000 });
  await expect(bar).toHaveAttribute("aria-valuenow", "3");
  await expect(lines).toHaveText([
    `✓${ref("robot-arm")} 1 Finding`,
    `✓${ref("planner")} clean`,
    `✓${ref("docs-site")} 2 Findings`,
  ]);
  await expect(repos.getByText(CHECKING_FOR)).toBeVisible();
  await expect(repos.getByRole("button", { name: "Scan now" })).not.toHaveAttribute(
    "aria-disabled",
  );

  // The bar's fill eases as it moves, and doesn't move with reduced motion.
  const fill = repos.locator(".scan-progress-fill");
  await expect(fill).toHaveCSS("transition-property", "width");
  await expect(fill).toHaveCSS("transition-duration", "0.3s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(fill).toHaveCSS("transition-property", "none");
});

test("a Member sees each repo's last Scan, with no Scan now (story 2)", async ({
  page,
  signIn,
}) => {
  await signIn(KATHERINE, CEDAR);
  await page.goto("/setup");

  await expect(page.getByRole("region", { name: "Repos" }).getByRole("list")).toBeVisible();
  const rows = await repoRows(page);
  expect(rows.map(([ref]) => ref)).toEqual(CEDAR_REPOS);
  for (const [, words] of rows) expect(words).toMatch(/^(Queued|Running|Failed, .+|Done, .+)$/);
  await expect(page.getByRole("button", { name: "Scan now" })).toHaveCount(0);
});

// #342: Scans start on Setup, so Findings links a Lead or an Admin to its Repos, and Scan now is in view where it lands.
// On a real host Setup renders after the browser's own jump to the anchor, which then finds nothing: Clerk loads from
// its own host first. A held /api/me stands in for that here. The window is short, so Repos starts below it. Setup has
// no 1100px rule, so one width under 640px and one from it (#1412).
for (const width of [390, 1024]) {
  test(`at ${width}px, an Admin's Scan now link on Findings lands on Setup's Repos with Scan now in view (#342)`, async ({
    page,
    signIn,
  }) => {
    await page.setViewportSize({ width, height: 500 });
    await signIn(HEDY, CEDAR);
    await page.goto("/findings");

    const link = page.getByRole("link", { name: "Scan now" });
    await expect(link).toBeVisible();
    await expectTargets([link]);
    await expectNoSidewaysScroll(page);
    await page.route("**/api/me", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await route.continue();
    });
    await link.click();

    await expect(page).toHaveURL(/\/setup#setup-repos$/);
    const scanNow = page
      .getByRole("region", { name: "Repos" })
      .getByRole("button", { name: "Scan now" });
    await expect(scanNow).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("heading", { level: 2, name: "Repos" })).toBeInViewport();
    await expectNoSidewaysScroll(page);
  });
}

// Story 1 of #341 (#379): an Admin turns VDA ISA 2027.1 on or off on Setup, on the real server; nothing is faked in the
// browser. Each test starts with Cedar's Catalogue off, turned off through the API as Hedy, whatever a test before it
// left; each test that turns it on turns it off again before it ends, so other specs' Overview find it off.
const catalogues = (page: Page) => page.getByRole("region", { name: "Catalogues" });
const isa = (page: Page) =>
  catalogues(page)
    .getByRole("listitem")
    .filter({ hasText: /^VDA ISA 2027\.1, published / });
const ON_WORDS = "On: Vouch checks 4 Controls: 1.3.3, 1.3.4, 4.1.3, 5.2.4.";

test.describe("Catalogues", () => {
  test.beforeEach(() => switchCatalogue(CEDAR, false));

  test("an Admin turns VDA ISA 2027.1 on, then off, and a reload shows the stored state each time (#341 story 1)", async ({
    page,
    signIn,
  }) => {
    await signIn(HEDY, CEDAR);
    await page.goto("/setup");

    const headings = page.getByRole("heading", { level: 2 });
    await expect(headings).toHaveText([
      "GitHub",
      "Grant write access",
      "Repos",
      "Catalogues",
      "Agent hook",
      "Laptop profiles",
    ]);
    await expect(isa(page).getByText("VDA ISA 2027.1, published Sep 30, 2026")).toBeVisible();
    await expect(isa(page).getByText("Off.", { exact: true })).toBeVisible();

    await isa(page).getByRole("button", { name: "Turn on" }).click();
    await expect(isa(page).getByText(ON_WORDS, { exact: true })).toBeVisible();
    await expect(isa(page).getByText(/^Turned on /)).toBeVisible();
    await expect(isa(page).getByRole("button", { name: "Turn off" })).toBeEnabled();

    await page.reload();
    await expect(isa(page).getByText(ON_WORDS, { exact: true })).toBeVisible();
    await expect(isa(page).getByText(/^Turned on /)).toBeVisible();

    await isa(page).getByRole("button", { name: "Turn off" }).click();
    await expect(isa(page).getByText("Off.", { exact: true })).toBeVisible();
    await expect(isa(page).getByText(/^Turned off /)).toBeVisible();
    await expect(isa(page).getByRole("button", { name: "Turn on" })).toBeEnabled();

    await page.reload();
    await expect(isa(page).getByText("Off.", { exact: true })).toBeVisible();
    await expect(isa(page).getByText(/^Turned off /)).toBeVisible();
    await expect(isa(page).getByRole("button", { name: "Turn on" })).toBeEnabled();
  });

  test("a Member sees VDA ISA 2027.1 and its state, and that an Admin turns it on or off, with no button (#341 story 1)", async ({
    page,
    signIn,
  }) => {
    await signIn(KATHERINE, CEDAR);
    await page.goto("/setup");

    await expect(isa(page).getByText("VDA ISA 2027.1, published Sep 30, 2026")).toBeVisible();
    await expect(isa(page).getByText("Off.", { exact: true })).toBeVisible();
    await expect(isa(page).getByText("An Admin turns a Catalogue on or off.")).toBeVisible();
    await expect(catalogues(page).getByRole("button")).toHaveCount(0);
  });

  // Every width: each run checks focus rings, and every focus test stays (#1412).
  for (const width of [390, 1024, 1600]) {
    test(`at ${width}px, an Admin's Catalogue section, off and on, scrolls nothing sideways, with 44px targets and rings (#379)`, async ({
      page,
      signIn,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(HEDY, CEDAR);
      await page.goto("/setup");

      const licence = isa(page).getByRole("link", { name: "CC BY-ND 4.0" });
      for (const [button, next] of [
        ["Turn on", "Turn off"],
        ["Turn off", "Turn on"],
      ] as const) {
        const turn = isa(page).getByRole("button", { name: button });
        await expect(turn).toBeEnabled();
        await expectNoSidewaysScroll(page);
        await expectTargets([turn, licence]);
        await expectRings(page, [turn, licence]);
        await turn.click();
        await expect(isa(page).getByRole("button", { name: next })).toBeEnabled();
      }
      await expect(isa(page).getByText("Off.", { exact: true })).toBeVisible();
    });
  }
});

test("a Member sees an Admin connects GitHub, with no install link", async ({ page, signIn }) => {
  await signIn(GRACE);
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Pages" })
    .getByRole("link", { name: "Setup" })
    .click();

  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByText("An Admin connects GitHub.")).toBeVisible();
  await expect(page.getByText("No repos linked yet.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Install the GitHub app" })).toHaveCount(0);
});
