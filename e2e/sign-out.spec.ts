// Sign-out under the Content-Security-Policy (#1517): someone signed in signs out and lands signed out, and no page
// load on the way reports a CSP violation. Zod's eval probe was one on every load (blocked by `script-src`, which has
// no 'unsafe-eval' and keeps none): Firefox prints it as a console error, and every browser fires
// `securitypolicyviolation`, so the test reads both.
import type { Page } from "@playwright/test";
import { ADA, expect, signInEachTest, staySignedOutOnceSignedOut, test } from "./session.ts";

signInEachTest(ADA);

/** Each CSP violation the page reports, from its first load on, as `<directive> <blocked> <source>:<line>:<column>`. */
async function collectViolations(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeFunction("__reportCspViolation__", (line: string) => violations.push(line));
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Content-Security-Policy")) {
      violations.push(`console: ${message.text()}`);
    }
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      const report = (window as unknown as { __reportCspViolation__: (line: string) => void })
        .__reportCspViolation__;
      void report(
        `${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`,
      );
    });
  });
  return violations;
}

test("signing out lands signed out, with no Content-Security-Policy violation on any load", async ({
  page,
}) => {
  const violations = await collectViolations(page);
  await staySignedOutOnceSignedOut(page);

  await page.goto("/findings");
  const signOut = page.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();

  await signOut.click();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
  await expect(signOut).toHaveCount(0);
  expect(violations).toEqual([]);
});
