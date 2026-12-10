// Story 6 (#224): a Member opens a Fix PR from an Open Guard Finding's detail card, through the real server's route
// and the write app's calls, which reach the GitHub fake (`fake-github.ts`) and never GitHub. In Dahlia, whose one
// Repo Asset holds a write grant and two fixable Open Findings, `guard/agent-can-read-env` and
// `guard/blanket-bash-allow` (the global setup's `seedDahliaFixPr`). The fake logs each call it answers
// (`E2E_FAKE_GITHUB_LOG`), which these tests read.
//
// Serial, in one worker: story 6's test opens the file's one Fix PR first, and the look checks after it read that PR,
// never opening a second. Story 11 accepts and reopens the other Finding alone: Ask Warden's story 3, in another
// worker, reads the first while this file runs, and must find it Open.
import { FindingsBody, type Finding } from "@warden/contracts";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { logged, type Logged } from "./fake-github.ts";
import {
  ANNIE,
  asAdmin,
  DAHLIA,
  DAHLIA_REPO,
  DAHLIA_REPO_FULL_NAME,
  DOROTHY,
  expect,
  signInEachTest,
  SIGNS_IN_ITSELF,
  test,
} from "./session.ts";

test.describe.configure({ mode: "serial" });

const read = new Map<string, Promise<Finding>>();
/** Dahlia's Open `guard/agent-can-read-env` Finding, read through the API as its Admin once a worker. */
const dahliaFinding = () => dahliaFindingUnder("guard/agent-can-read-env");
/** Dahlia's Open `guard/blanket-bash-allow` Finding, story 11's alone (#1326). */
const storyElevenFinding = () => dahliaFindingUnder("guard/blanket-bash-allow");

function dahliaFindingUnder(ruleId: string): Promise<Finding> {
  let finding = read.get(ruleId);
  if (finding === undefined) {
    finding = readDahliaFinding(ruleId);
    read.set(ruleId, finding);
  }
  return finding;
}

async function readDahliaFinding(ruleId: string): Promise<Finding> {
  const { origin, headers } = await asAdmin(DAHLIA);
  const res = await fetch(`${origin}/api/findings`, { headers });
  if (!res.ok) throw new Error(`listing Dahlia's Findings: ${res.status} ${await res.text()}`);
  const finding = FindingsBody.parse(await res.json()).findings.find((f) => f.rule_id === ruleId);
  if (finding === undefined) throw new Error(`Dahlia has no ${ruleId} Finding`);
  return finding;
}

/** The muted line before "Open a new Fix PR" while a Fix PR shows (#1539). */
const NEW_FIX_PR_LINE =
  "Only if this one was closed without merging. While it's open, Warden gives back the same PR.";

/** The fake's paths on Dahlia's repo, as the write app calls them. */
const repoPath = (path: string) => `/repos/${DAHLIA_REPO_FULL_NAME}/${path}`;

const isTokenRequest = (call: Logged) =>
  call.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(call.path);
const isRefCreate = (call: Logged) => call.method === "POST" && call.path === repoPath("git/refs");
const isContentsWrite = (call: Logged) =>
  call.method === "PUT" && call.path.startsWith(repoPath("contents/"));
const isPullCreate = (call: Logged) => call.method === "POST" && call.path === repoPath("pulls");
/** One of the three writes a Fix PR makes: its branch, the commit on it, and the PR. */
const isWrite = (call: Logged) => isRefCreate(call) || isContentsWrite(call) || isPullCreate(call);
/** A call on Dahlia's repo, by its full name or its GitHub id: only this file's tests make one. */
const isOnDahliasRepo = (call: Logged) =>
  call.path.startsWith(repoPath("")) ||
  call.path.split("?")[0] === `/repositories/${DAHLIA_REPO.githubId}`;

/**
 * Opens Dahlia's Finding's detail card (story 6's, unless `finding` names another) from its Start here card on
 * Findings, and answers its Fix PR section.
 */
async function openFixPrSection(page: Page, finding = dahliaFinding()): Promise<Locator> {
  const { id } = await finding;
  await page.goto("/findings");
  await page.locator(`.finding-card[data-finding="${id}"]`).click();
  return page.locator(".detail-card").getByRole("region", { name: "Fix PR" });
}

// Annie is Dahlia's Member.
signInEachTest(ANNIE, DAHLIA);

test("a Member opens a Fix PR from the Finding's detail card, and a second click answers the same PR (story 6)", async ({
  page,
}) => {
  const branch = `warden/fix-${(await dahliaFinding()).id}`;
  const before = logged().length;
  const fixPr = await openFixPrSection(page);
  await fixPr.getByRole("button", { name: "Open a Fix PR" }).click();

  const line = fixPr.getByRole("status");
  await expect(line).toHaveText(/^Fix PR #\d+ opened\.$/);
  const number = Number((await line.textContent())!.match(/#(\d+)/)![1]);
  const url = `${DAHLIA_REPO.ref}/pull/${number}`;
  await expect(fixPr.getByRole("link", { name: `Fix PR #${number}` })).toHaveAttribute("href", url);
  // #1539: beside the PR it just opened, the button reads as for a new one, after the line saying when.
  await expect(fixPr.getByText(NEW_FIX_PR_LINE)).toBeVisible();
  await expect(fixPr.getByRole("button", { name: "Open a new Fix PR" })).toBeVisible();
  await expect(fixPr.getByRole("button", { name: "Open a Fix PR" })).toHaveCount(0);

  // The token for Dahlia's repo alone, then the branch, the commit on it, and the PR from it into main, in that order.
  const calls = logged().slice(before);
  const token = calls.findIndex(isTokenRequest);
  expect(calls[token]?.body).toEqual({ repository_ids: [DAHLIA_REPO.githubId] });
  const writes = calls.filter(isWrite);
  expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
    `POST ${repoPath("git/refs")}`,
    `PUT ${repoPath("contents/.claude/settings.json")}`,
    `POST ${repoPath("pulls")}`,
  ]);
  expect(calls.indexOf(writes[0]!)).toBeGreaterThan(token);
  expect(writes[0]!.body).toMatchObject({ ref: `refs/heads/${branch}` });
  expect(writes[1]!.body).toMatchObject({ branch });
  expect(writes[2]!.body).toMatchObject({ head: branch, base: "main" });

  // A second click answers the PR already open, and writes nothing more.
  const beforeSecond = logged().length;
  await fixPr.getByRole("button", { name: "Open a new Fix PR" }).click();
  await expect(line).toHaveText(`Fix PR #${number} is still open.`);
  await expect(fixPr.getByRole("link", { name: `Fix PR #${number}` })).toHaveAttribute("href", url);
  const again = logged().slice(beforeSecond);
  expect(again.filter(isTokenRequest)).toHaveLength(1);
  expect(again.filter(isWrite)).toEqual([]);

  // After a reload, the card still holds the PR's link, opened by the person reading it.
  await page.reload();
  const reloaded = await openFixPrSection(page);
  await expect(reloaded.getByRole("link", { name: `Fix PR #${number}` })).toHaveAttribute(
    "href",
    url,
  );
  await expect(reloaded.locator(".fix-pr-opened")).toContainText("Opened by you");
});

// Story 11 (#1326): a card with no "Open a Fix PR" says why. On Dahlia's other fixable Finding, never story 6's, which
// Ask Warden's story 3 reads in another worker and needs Open; it's left Open too. Dorothy, Dahlia's Admin, can accept
// and reopen.
test(
  "an Admin accepts the fixable Finding and its card says to reopen it, with no button; after Reopen, Open a Fix PR shows again (story 11)",
  SIGNS_IN_ITSELF,
  async ({ page, signIn }) => {
    await signIn(DOROTHY, DAHLIA);
    const fixPr = await openFixPrSection(page, storyElevenFinding());
    const card = page.locator(".detail-card");
    await expect(fixPr.getByRole("button", { name: "Open a Fix PR" })).toBeVisible();

    await card.getByRole("button", { name: "Accept" }).click();
    const accept = card.getByRole("form", { name: "Accept" });
    await accept
      .getByRole("textbox", { name: "Why accept this risk?" })
      .fill("Story 11: the card says why there's no Fix PR");
    await accept.getByLabel("Reopens on").fill("2099-01-15");
    await accept.getByRole("button", { name: "Accept" }).click();
    await expect(card.locator(".detail-status")).toContainText("Accepted");

    await expect(fixPr.getByText("Reopen it to get a Fix PR.")).toBeVisible();
    await expect(fixPr.getByRole("button", { name: "Open a Fix PR" })).toHaveCount(0);

    await card.getByRole("button", { name: "Reopen" }).click();
    const reopen = card.getByRole("form", { name: "Reopen" });
    await reopen
      .getByRole("textbox", { name: "Reason" })
      .fill("Story 11: open the Fix PR after all");
    await reopen.getByRole("button", { name: "Reopen" }).click();
    await expect(card.locator(".detail-status")).toContainText("Open");

    await expect(fixPr.getByRole("button", { name: "Open a Fix PR" })).toBeVisible();
    await expect(fixPr.getByText("Reopen it to get a Fix PR.")).toHaveCount(0);
  },
);

// #585: at 1024px, Enter on the Fix PR button keeps focus on the busy button while the POST waits (a disabled one would
// drop it to <body>, which jsdom doesn't show), and a second Enter sends nothing. After story 6 the PR is open, so the
// button reads "Open a new Fix PR" (#1539), and the held POST, let through once looked at, answers "still open" and
// writes nothing.
test("at 1024px, Enter on Open a new Fix PR keeps focus on the busy button while it runs, and a second Enter sends nothing (#585)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  let posts = 0;
  let letThrough!: () => void;
  const held = new Promise<void>((resolve) => (letThrough = resolve));
  await page.route("**/api/guard/findings/*/fix-pr", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posts += 1;
    await held;
    await route.fallback();
  });
  const fixPr = await openFixPrSection(page);
  const button = fixPr.getByRole("button", { name: "Open a new Fix PR" });
  await button.focus();
  await page.keyboard.press("Enter");

  await expect.poll(() => posts).toBe(1);
  // Chromium moves focus off a control that turned disabled only when it next renders: two frames, then look.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  letThrough();

  await expect(fixPr.getByRole("status")).toHaveText(/^Fix PR #\d+ is still open\.$/);
  expect(posts).toBe(1);
});

const WIDTHS = [390, 1024, 1600] as const;
const SCHEMES = ["light", "dark"] as const;

for (const width of WIDTHS) {
  // The link's --accent in each scheme, at 1024px: the card's panel floats there as at 1600px, and at 390px the targets
  // test below checks the sideways scroll (#1412).
  for (const scheme of width === 1024 ? SCHEMES : []) {
    test(`at ${width}px in ${scheme}, the Fix PR section scrolls nothing sideways, and its link wears --accent`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      const fixPr = await openFixPrSection(page);
      const link = fixPr.getByRole("link", { name: /^Fix PR #\d+$/ });
      await expect(link).toBeVisible();
      await expectNoSidewaysScroll(page);

      // The root's --accent as the browser computes a colour, read from a probe that wears it.
      const accent = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--accent)";
        document.documentElement.append(probe);
        const colour = getComputedStyle(probe).color;
        probe.remove();
        return colour;
      });
      expect(await link.evaluate((el) => getComputedStyle(el).color)).toBe(accent);
    });
  }

  // Every width: the test checks focus rings, and every focus test stays (#1412). Story 6's PR shows, so the button is
  // "Open a new Fix PR", after its line (#1539).
  test(`at ${width}px, the Fix PR link and its Open a new Fix PR button are 44px targets with a focus ring, and nothing scrolls sideways`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const fixPr = await openFixPrSection(page);
    const targets = [
      fixPr.getByRole("link", { name: /^Fix PR #\d+$/ }),
      fixPr.getByRole("button", { name: "Open a new Fix PR" }),
    ];
    await expect(targets[0]!).toBeVisible();
    await expect(fixPr.getByText(NEW_FIX_PR_LINE)).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectTargets(targets);
    await expectRings(page, targets);
  });

  // Dahlia holds a write grant, so the grants' read answers none here: the Admin's card then links to Setup (#1326).
  test(
    `at ${width}px, with no write grant, the Admin's link to Setup is a 44px target with a focus ring, and nothing scrolls sideways`,
    SIGNS_IN_ITSELF,
    async ({ page, signIn }) => {
      await signIn(DOROTHY, DAHLIA);
      await page.setViewportSize({ width, height: 900 });
      await page.route("**/api/github/write-grant", (route) =>
        route.fulfill({ status: 200, json: { installations: [] } }),
      );
      const fixPr = await openFixPrSection(page);
      const link = fixPr.getByRole("link", { name: "Let Warden open Fix PRs on Setup" });
      await expect(link).toHaveAttribute("href", "/setup#setup-write");
      // Story 6's PR shows here, so no button by either name (#1539).
      await expect(fixPr.getByRole("button", { name: /^Open a (new )?Fix PR$/ })).toHaveCount(0);
      await expectNoSidewaysScroll(page);
      await expectTargets([link]);
      await expectRings(page, [link]);
    },
  );
}

test("with reduced motion, the detail card holding the Fix PR appears without moving", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const fixPr = await openFixPrSection(page);
  await expect(fixPr.getByRole("link", { name: /^Fix PR #\d+$/ })).toBeVisible();
  expect(
    await page.locator(".detail-card").evaluate((el) => getComputedStyle(el).animationName),
  ).toBe("none");
});

test("on Dahlia's repo, across this file's tests, nothing was written to main, and nothing was merged, edited or deleted", async () => {
  const branch = `warden/fix-${(await dahliaFinding()).id}`;
  const calls = logged().filter(isOnDahliasRepo);
  expect(calls.filter(isPullCreate)).toHaveLength(1);
  // A ref is only ever made, never moved: one create (`POST git/refs`), of the Fix PR's branch.
  expect(calls.filter(isRefCreate)).toHaveLength(1);
  for (const call of calls) {
    const what = JSON.stringify(call);
    expect(["PATCH", "DELETE"], what).not.toContain(call.method);
    expect(call.path, what).not.toMatch(/\/merges?(\?|$)/);
    // Any write on a `git/ref/…` or `git/refs…` path is that create: none names `main`, in its path or its body.
    if (call.method !== "GET" && call.path.startsWith(repoPath("git/ref"))) {
      expect(`${call.method} ${call.path}`, what).toBe(`POST ${repoPath("git/refs")}`);
      expect(call.body, what).toMatchObject({ ref: `refs/heads/${branch}` });
    }
    // Every commit is on the Fix PR's branch.
    if (isContentsWrite(call)) expect(call.body, what).toMatchObject({ branch });
  }
});
