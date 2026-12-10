// The warden/no-evaluate-all rule (#1481): its cases, then the repo's own eslint config, which runs it on e2e/ only.
// Run: node --test scripts/eslint/no-evaluate-all.test.mjs (scripts/test/no-evaluate-all.test.sh, in the fast lane).
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rule from "./no-evaluate-all.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const flagged = (method) => ({ messageId: "runsInPageWorld", data: { method } });

ruleTester.run("no-evaluate-all", rule, {
  valid: [
    // The fix: `evaluate` on one element, walking its children.
    `const rows = await page.getByRole("region", { name: "Repos" }).getByRole("list").evaluate((list) =>
      [...list.children].map((item) => item.textContent));`,
    "await expect(page.getByRole('list').getByRole('listitem')).toHaveText(['a', 'b']);",
    "const texts = await page.locator('li').allTextContents;",
    // A computed name the rule can't read is left alone.
    "await locator[method]((all) => all.length);",
  ],
  invalid: [
    {
      code: `await page.getByRole("region", { name: "What Warden checked" }).locator("dd").evaluateAll((all) => all.length);`,
      errors: [flagged("evaluateAll")],
    },
    {
      code: `const panel = page.getByRole("complementary", { name: "Ask Warden" });
const texts = await panel.locator(".chat-message").allTextContents();`,
      errors: [flagged("allTextContents")],
    },
    {
      code: "const texts = await (list as Locator).allInnerTexts();",
      errors: [flagged("allInnerTexts")],
    },
    {
      code: "const hrefs = await page.$$eval('a', (all) => all.map((a) => a.href));",
      errors: [flagged("$$eval")],
    },
    {
      // Optional chaining is the same call.
      code: "await maybe?.evaluateAll((all) => all.length);",
      errors: [flagged("evaluateAll")],
    },
    {
      // Bracket access is the same call.
      code: "await someObject['evaluateAll']();",
      errors: [flagged("evaluateAll")],
    },
  ],
});

test("the repo's eslint config runs the rule on e2e/ and on nothing else", async () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const eslint = new ESLint({ cwd: root });
  const code =
    "export const texts = (list: { allTextContents(): Promise<string[]> }) => list.allTextContents();\n";
  const ruleIds = async (filePath) =>
    (await eslint.lintText(code, { filePath }))[0].messages.map((message) => message.ruleId);

  assert.deepEqual(await ruleIds("e2e/some.spec.ts"), ["warden/no-evaluate-all"]);
  assert.deepEqual(await ruleIds("server/src/some.ts"), []);
});
