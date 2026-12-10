// Stories 1 and 2: a Member sees the Team's Products, with their Repo URLs and the frameworks they use, and nothing on
// the page that changes them; an Admin adds a Product on the page and changes it. In Cedar, the Team with no demo
// Findings. And a Product Finding's Product name links to that Product here (#210).
import type { ProductInput } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { cedarCveFinding, selectCveRow } from "./cedar-cve.ts";
import { expectSmallLabel, labelColours, spaceBetween } from "./label-look.ts";
import {
  CEDAR,
  CHAT_ASSISTANT,
  ensureProduct,
  exactly,
  expect,
  HEDY,
  KATHERINE,
  LANGCHAIN_SERVICE,
  removeProducts,
  test,
} from "./session.ts";

test.beforeAll(async () => {
  await ensureProduct(CEDAR, CHAT_ASSISTANT);
});

test("a Member sees each Product's name, Repo URLs and dependencies, with nothing to change them", async ({
  page,
  signIn,
}) => {
  await signIn(KATHERINE, CEDAR);
  await page.goto("/products");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Products");

  const entry = page
    .locator(".product")
    .filter({ has: page.getByRole("heading", { level: 2, name: "Chat assistant" }) });
  await expect(entry).toBeVisible();
  const links = entry.getByRole("list", { name: "Repo URLs" }).getByRole("link");
  await expect(links).toHaveText(CHAT_ASSISTANT.repo_urls);
  for (const url of CHAT_ASSISTANT.repo_urls) {
    await expect(links.filter({ hasText: url })).toHaveAttribute("href", url);
  }
  await expect(entry.getByRole("list", { name: "Dependencies" }).getByRole("listitem")).toHaveText([
    "Langflow 1.4.0 Self-hosted internet-facing",
    "LiteLLM version unknown Through another package",
  ]);

  // The page's own controls: none (the unit tests check each kind). The header's and the panel's buttons are the shell's.
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);
});

/** This test's own Product, saved fresh each run, so the CVE Findings it reads can only come from its save. */
const VULNERABLE: ProductInput = {
  name: "Hedy's LangChain app",
  repo_urls: [],
  dependencies: [
    { framework: "langchain", version: "0.0.200", usage: "library", internet_facing: true },
  ],
};

test("a Product's save opens its CVE Findings from the loaded snapshot, on the Team's Findings page", async ({
  page,
  signIn,
}) => {
  await removeProducts(CEDAR, [VULNERABLE.name]);
  await ensureProduct(CEDAR, VULNERABLE);
  await signIn(HEDY, CEDAR);
  await page.goto("/findings");

  // On the saved Product's Asset: a Finding carries its id, and the page shows its name. How many the snapshot gives
  // isn't fixed: a newer snapshot changes it.
  const rows = page
    .getByRole("table", { name: "All Findings" })
    .getByRole("row")
    .filter({ has: page.locator(".asset-ref", { hasText: exactly(VULNERABLE.name) }) });
  await expect(
    rows
      .locator(".finding-title")
      .filter({ hasText: /^CVE-\d{4}-\d+/ })
      .first(),
  ).toBeVisible();
});

test("a Member follows a CVE Finding's Product name from its card to that Product on Products", async ({
  page,
  signIn,
}) => {
  const finding = await cedarCveFinding();
  await signIn(KATHERINE, CEDAR);
  await page.goto("/findings");
  await selectCveRow(page, finding);

  await page
    .locator(".detail-card")
    .getByRole("link", { name: LANGCHAIN_SERVICE.name, exact: true })
    .click();

  await expect(page).toHaveURL(new RegExp(`/products#product-${finding.asset.ref}$`));
  const name = page.getByRole("heading", { level: 2, name: LANGCHAIN_SERVICE.name, exact: true });
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport();
});

/** This test's own Products, by name, so it never changes the Product another spec reads. */
const ADDED = "Hedy's research bot";
const RENAMED = "Hedy's research assistant";

test("an Admin adds a Product on the page, then changes it, and both last past a reload", async ({
  page,
  signIn,
}) => {
  await removeProducts(CEDAR, [ADDED, RENAMED]);
  await signIn(HEDY, CEDAR);
  await page.goto("/products");
  const main = page.getByRole("main");

  await main.getByRole("button", { name: "Add a Product" }).click();
  const form = main.getByRole("form", { name: "Add a Product" });
  await form.getByRole("textbox", { name: "Name" }).fill(ADDED);
  await form.getByRole("button", { name: "Add a Repo URL" }).click();
  await form.getByRole("textbox", { name: "Repo URL 1" }).fill("https://github.com/cedar/research");
  await form.getByRole("button", { name: "Add a Repo URL" }).click();
  await form
    .getByRole("textbox", { name: "Repo URL 2" })
    .fill("https://github.com/cedar/research-infra");
  // A new row is the first framework not yet picked (Langflow), a Library.
  await form.getByRole("button", { name: "Add a framework" }).click();
  await form
    .getByRole("combobox", { name: "Framework, Langflow" })
    .selectOption({ label: "LangChain" });
  await form.getByRole("textbox", { name: "Version, LangChain" }).fill("0.0.200");
  await form.getByRole("checkbox", { name: "Internet-facing, LangChain" }).check();
  await form.getByRole("button", { name: "Add a framework" }).click();
  await form
    .getByRole("combobox", { name: "Framework, Langflow" })
    .selectOption({ label: "Ollama" });
  await form
    .getByRole("combobox", { name: "Usage, Ollama" })
    .selectOption({ label: "Self-hosted" });
  await form.getByRole("button", { name: "Save" }).click();

  // The save runs the Product's Patch Scan before it answers; then the form closes and the list has the Product.
  await expect(form).toHaveCount(0);
  const entry = (name: string) =>
    main.locator(".product").filter({ has: page.getByRole("heading", { level: 2, name }) });
  await expect(entry(ADDED).getByRole("list", { name: "Repo URLs" }).getByRole("link")).toHaveText([
    "https://github.com/cedar/research",
    "https://github.com/cedar/research-infra",
  ]);
  const dependencies = (name: string) =>
    entry(name).getByRole("list", { name: "Dependencies" }).getByRole("listitem");
  await expect(dependencies(ADDED)).toHaveText([
    "LangChain 0.0.200 Library internet-facing",
    "Ollama version unknown Self-hosted",
  ]);

  // Edit opens with the Product as listed; the save sends it whole.
  await entry(ADDED)
    .getByRole("button", { name: `Edit ${ADDED}` })
    .click();
  const edit = main.getByRole("form", { name: `Edit ${ADDED}` });
  await edit.getByRole("textbox", { name: "Name" }).fill(RENAMED);
  await edit.getByRole("textbox", { name: "Version, LangChain" }).fill("0.1.0");
  await edit.getByRole("button", { name: "Remove Repo URL 2" }).click();
  await edit.getByRole("button", { name: "Remove Ollama" }).click();
  await edit.getByRole("button", { name: "Save" }).click();

  await expect(edit).toHaveCount(0);
  await page.reload();
  await expect(main.getByRole("heading", { level: 2, name: ADDED })).toHaveCount(0);
  await expect(
    entry(RENAMED).getByRole("list", { name: "Repo URLs" }).getByRole("link"),
  ).toHaveText(["https://github.com/cedar/research"]);
  await expect(dependencies(RENAMED)).toHaveText(["LangChain 0.1.0 Library internet-facing"]);
});

// #1542: a name another Product has, whatever its case and the spaces round it, is refused under Name, with a way to
// that Product. Cedar has no Lead; the form is the same for a Lead and an Admin, so its Admin adds the Product.
test("adding a second Product with an existing name shows the sentence under Name, and its button opens the existing Product's Edit", async ({
  page,
  signIn,
}) => {
  await signIn(HEDY, CEDAR);
  await page.goto("/products");
  const main = page.getByRole("main");

  await main.getByRole("button", { name: "Add a Product" }).click();
  const form = main.getByRole("form", { name: "Add a Product" });
  const name = form.getByRole("textbox", { name: "Name" });
  await name.fill(` ${CHAT_ASSISTANT.name.toLowerCase()} `);
  await form.getByRole("button", { name: "Save" }).click();

  const sentence = `Another Product is already called ${CHAT_ASSISTANT.name}.`;
  await expect(form.getByText(sentence, { exact: true })).toBeVisible();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(name).toHaveAccessibleDescription(sentence);
  await expect(name).toBeFocused();
  await expect(form.getByRole("alert")).toHaveCount(0);

  const editExisting = form.getByRole("button", { name: `Edit ${CHAT_ASSISTANT.name}` });
  for (const width of [390, 1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    await expectTargets([editExisting]);
    await expectRings(page, [editExisting]);
    await expectNoSidewaysScroll(page);
  }

  await editExisting.click();
  await expect(form).toHaveCount(0);
  const edit = main.getByRole("form", { name: `Edit ${CHAT_ASSISTANT.name}` });
  await expect(edit.getByRole("textbox", { name: "Name" })).toHaveValue(CHAT_ASSISTANT.name);
  await expect(edit.getByRole("textbox", { name: "Name" })).toBeFocused();
  await expect(edit.getByRole("textbox", { name: "Repo URL 1" })).toHaveValue(
    CHAT_ASSISTANT.repo_urls[0]!,
  );
  await edit.getByRole("button", { name: "Cancel" }).click();
  await expect(edit).toHaveCount(0);
});

// #1461: the "Frameworks" legend heads its rows' field labels in --fg at weight 600, with space under it, so it no
// longer reads as one more "Framework" label; "Repo URLs", with no field labels under it, keeps the field label look.
test("at 1024px in light and dark, the Product form's Frameworks legend reads as its group's heading over the Framework field labels", async ({
  page,
  signIn,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signIn(HEDY, CEDAR);
  await page.goto("/products");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Add a Product" }).click();
  const form = main.getByRole("form", { name: "Add a Product" });
  await form.getByRole("button", { name: "Add a framework" }).click();
  await form.getByRole("button", { name: "Add a framework" }).click();

  const frameworks = form.getByRole("group", { name: "Frameworks" }).locator("legend");
  const firstFramework = form
    .locator(".dependency-fields")
    .first()
    .getByText("Framework", { exact: true });
  const repoUrls = form.getByRole("group", { name: "Repo URLs" }).locator("legend");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const { fg, muted } = await labelColours(page);
    expect(fg).not.toBe(muted);
    await expectSmallLabel(frameworks, fg, "600");
    await expectSmallLabel(firstFramework, muted, "500");
    await expectSmallLabel(repoUrls, muted, "500");
    expect(await spaceBetween(frameworks, firstFramework)).toBeGreaterThanOrEqual(8);
  }
});

test("an Admin deletes a Product after confirming, and only that Product is gone after a reload", async ({
  page,
  signIn,
}) => {
  // This test's own Product, so it never deletes the one another spec reads.
  await removeProducts(CEDAR, [RENAMED]);
  await ensureProduct(CEDAR, {
    name: RENAMED,
    repo_urls: ["https://github.com/cedar/research"],
    dependencies: [],
  });
  await signIn(HEDY, CEDAR);
  await page.goto("/products");
  const main = page.getByRole("main");
  const heading = (name: string) => main.getByRole("heading", { level: 2, name, exact: true });

  await main.getByRole("button", { name: `Delete ${RENAMED}` }).click();
  const confirm = main.getByRole("group", {
    name: `Delete ${RENAMED}? Its CVE Findings turn Fixed.`,
  });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(confirm).toHaveCount(0);
  await expect(heading(RENAMED)).toHaveCount(0);
  await page.reload();
  await expect(heading("Chat assistant")).toBeVisible();
  await expect(heading(RENAMED)).toHaveCount(0);
});
