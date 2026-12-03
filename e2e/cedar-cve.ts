// An open CVE Finding in Cedar, on its own LangChain Product, and its detail card opened from the Findings page: shared
// by the specs that check the card's Patch section (patch-card, layout, keyboard).
import type { Page } from "@playwright/test";
import { FindingsBody, PatchAssessment, type Finding } from "@warden/contracts";
import { asAdmin, CEDAR, ensureProduct, exactly, expect, LANGCHAIN_SERVICE } from "./session.ts";

/** GETs `path` as Hedy, Cedar's Admin, as the page does for her; its body. */
async function asHedy(path: string): Promise<unknown> {
  const { origin, headers } = await asAdmin(CEDAR);
  const res = await fetch(`${origin}${path}`, { headers });
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Finding `id`'s assessment, as the route answers Hedy. */
export async function assessmentOf(id: string): Promise<PatchAssessment> {
  return PatchAssessment.parse(
    await asHedy(`/api/patch/findings/${encodeURIComponent(id)}/assessment`),
  );
}

/** The Open CVE Findings on Product `productId` of Cedar's, as the route answers Hedy. */
async function openCves(productId: string): Promise<Finding[]> {
  const { findings } = FindingsBody.parse(await asHedy("/api/findings"));
  return findings.filter(
    (f) =>
      f.module === "patch" &&
      f.status === "open" &&
      f.asset.kind === "product" &&
      f.asset.ref === productId &&
      /^CVE-\d{4}-\d+/.test(f.title),
  );
}

/**
 * An Open CVE Finding on Cedar's LangChain service (saved first if it isn't there), read through the API: the first
 * whose assessment `wanted` takes, when given.
 *
 * Another worker's save of the Product can be listed before the Patch Scan it runs has opened the Findings (#819), so
 * this waits until they're there. That Scan opens them all in one transaction: once any is open, every one is.
 */
export async function cedarCveFinding(
  wanted?: (assessment: PatchAssessment) => boolean,
): Promise<Finding> {
  const productId = await ensureProduct(CEDAR, LANGCHAIN_SERVICE);
  let open: Finding[] = [];
  await expect
    .poll(async () => (open = await openCves(productId)).length, {
      message: "Cedar's LangChain service's Patch Scan opens its CVE Findings",
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  for (const finding of open) {
    if (wanted === undefined || wanted(await assessmentOf(finding.id))) return finding;
  }
  throw new Error("Cedar's LangChain service has no open CVE Finding the test can use");
}

/**
 * Opens `finding` (a `cedarCveFinding`, so on Cedar's LangChain service)'s detail card from the Findings page (already
 * open, signed in to Cedar), and returns its Patch section without waiting for it. Another Cedar Product can have a
 * Finding with the same CVE title: the row is the one whose Asset shows the LangChain service's name.
 */
export async function selectCveRow(page: Page, finding: Finding) {
  await page
    .getByRole("table", { name: "All Findings" })
    .getByRole("row")
    .filter({ has: page.locator(".asset-ref", { hasText: exactly(LANGCHAIN_SERVICE.name) }) })
    .filter({ has: page.locator(".finding-title", { hasText: finding.title }) })
    .locator(".finding-link")
    .click();
  return page.locator(".detail-card").getByRole("region", { name: "Patch" });
}

/** Opens `finding`'s detail card as `selectCveRow` does, and waits for its Patch section's assessment. */
export async function openCveCard(page: Page, finding: Finding) {
  const patch = await selectCveRow(page, finding);
  await expect(patch.locator("dt", { hasText: "Who acts" })).toBeVisible();
  return patch;
}
