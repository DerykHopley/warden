// The People spec's story 9 (spec #561): an Admin clears a person's laptop link from People, and that person's Me page
// asks for the link again. In Juniper, as Lynn, its Admin: Lois, its Member, opened by the global setup, links her
// laptop through the API first, with her own session, as her Me page's Link does (that page is e2e/me.spec.ts's).
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import {
  expect,
  JUNIPER,
  LOIS,
  LYNN,
  sessionToken,
  signingKey,
  signInEachTest,
  signInOn,
  test,
} from "./session.ts";

signInEachTest(LYNN, JUNIPER);

const WIDTHS = [390, 1024, 1600] as const;

/** Links Lois's laptop user name as she would from Me: a link a rerun already made answers 200, a new one 201. */
async function linkLois(baseURL: string) {
  const origin = new URL(baseURL).origin;
  const token = await sessionToken(await signingKey(), origin, LOIS, JUNIPER, "member");
  const res = await fetch(`${origin}/api/me/pseudonym`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ userName: "lois-e2e-laptop" }),
  });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`linking Lois's laptop: ${res.status} ${await res.text()}`);
  }
}

test("an Admin clears a person's laptop link on People, and their Me asks for the link again (story 9)", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  await linkLois(baseURL!);
  await page.goto("/people");
  const lois = page.getByRole("row", { name: /Lois Haibt/ });
  const clear = lois.getByRole("button", { name: "Clear link for Lois Haibt" });
  await expect(lois.getByText(/^Laptop linked on /)).toBeVisible();

  // At each width, Clear link is a 44px target in Lois's row, and nothing scrolls sideways.
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
    await expectTargets([clear]);
    await page
      .getByRole("table", { name: "The Team's people" })
      .screenshot({ path: testInfo.outputPath(`clear-link-${width}.png`) });
  }
  await expectRings(page, [clear]);

  await clear.click();
  await expect(lois.getByText(/^Laptop linked on /)).toHaveCount(0);
  await expect(clear).toHaveCount(0);

  // Lois's own Me, in a browser of her own: her first-day path's step 2 is no longer done, and its link form is back.
  const context = await browser.newContext();
  try {
    const hers = await context.newPage();
    await signInOn(hers, baseURL!, LOIS, JUNIPER);
    await hers.goto("/me");
    const firstDay = hers.getByRole("region", { name: "Your first day" });
    const stepTwo = firstDay
      .getByRole("list", { name: "Your steps" })
      .getByRole("button", { name: /^Link your laptop/ });
    await expect(stepTwo).toHaveText("Link your laptop (optional)");
    await stepTwo.click();
    await expect(firstDay.getByRole("textbox", { name: "Your laptop user name" })).toBeVisible();
  } finally {
    await context.close();
  }
});
