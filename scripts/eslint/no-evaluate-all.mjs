/**
 * warden/no-evaluate-all (#1481): flags each call of a Playwright method that reads every match through `$$eval`
 * (`evaluateAll`, `allTextContents`, `allInnerTexts`, `$$eval` itself), the way the repo's eslint config runs it on
 * e2e/. `$$eval` runs in the page's own world, where a locator through a region named by `aria-labelledby` (read as
 * `ariaLabelledByElements`) crashes Firefox's page process: #285, #1233, #1417 and #1480. The fast lane runs Chromium
 * only, so it never sees the crash.
 *
 * It flags every such call, not only one chained from a named region: a lint rule can't follow a locator through the
 * helpers and fixtures that build it, nor tell a name from `aria-labelledby` from one from `aria-label`. A call whose
 * locator has nothing named by `aria-labelledby` (CSS selectors only, or a name from `aria-label`) is kept with an
 * `eslint-disable-next-line warden/no-evaluate-all -- <why>` line saying so.
 */
const METHODS = new Set(["evaluateAll", "allTextContents", "allInnerTexts", "$$eval"]);

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Playwright reads that run in the page's own world, which crash Firefox under a region named by aria-labelledby",
    },
    messages: {
      runsInPageWorld:
        "`{{method}}` runs in the page's own world, where a locator through a region named by `aria-labelledby` " +
        "crashes Firefox's page process (#285, #1233, #1417, #1480). Use `evaluate` on one element (the list) and walk its " +
        "children, as `repoRows` in e2e/setup.spec.ts does. If nothing in this locator is named by " +
        "`aria-labelledby`, keep it with `// eslint-disable-next-line warden/no-evaluate-all -- <why>`.",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        // `locator.evaluateAll(…)` or `locator["evaluateAll"](…)`; a computed name it can't read is left alone.
        const { property } = callee;
        const method = callee.computed
          ? property.type === "Literal" && property.value
          : property.type === "Identifier" && property.name;
        if (!METHODS.has(method)) return;
        context.report({ node: property, messageId: "runsInPageWorld", data: { method } });
      },
    };
  },
};
