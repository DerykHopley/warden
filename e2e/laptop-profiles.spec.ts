// Guard Local's stories 1 and 3 on Setup (spec #562, #817, #842): an Admin adds a Laptop profile and edits it, and sets
// a Standing acceptance in one, against the real server in Kauri, a Team of its own, so Acme's "Acme laptops"
// (e2e/device-login.spec.ts's) stays as it is. The server has no delete, and the browsers of the full lane share one
// database, so each run's profile has a name of its own. The layout check fakes the list in the browser, so it measures
// the same entries at each width. The section's words, refusals and busy states are LaptopProfilesSection.test.tsx's.
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expect, KAURI, ROSALIND, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;
const BLOCK_WORDS = "Block: flagged tool calls are stopped before they run.";
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";

const profilesSection = (page: Page) => page.getByRole("region", { name: "Laptop profiles" });
/** A listed profile's entry, found by its name's heading (the orgs' own list items have none). */
const entryOf = (section: Locator, name: string) =>
  section
    .getByRole("listitem")
    .filter({ has: section.page().getByRole("heading", { level: 3, name, exact: true }) });

test("story 1: an Admin adds a Laptop profile, its key never shown, then edits its name and mode, which a reload keeps", async ({
  page,
  signIn,
}, testInfo) => {
  const run = `${testInfo.project.name} ${Date.now()}`;
  const name = `Kauri laptops ${run}`;
  const renamed = `Kauri contractors ${run}`;
  const orgs = [randomUUID(), randomUUID()];
  const host = "https://cloud.langfuse.com";
  const publicKey = `pk-lf-${randomUUID()}`;
  const secretKey = `sk-lf-${randomUUID()}`;

  await signIn(ROSALIND, KAURI);
  await page.goto("/setup");
  // Its place between "Agent hook" and "Judge's model" is setup.spec.ts's heading list.
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  await add.getByRole("combobox", { name: "Mode" }).selectOption("Block");
  await add.getByRole("textbox", { name: "Allowed Anthropic orgs" }).fill(orgs.join("\n"));
  await add.getByRole("textbox", { name: "Langfuse host" }).fill(host);
  await add.getByRole("textbox", { name: "Public key" }).fill(publicKey);
  await add.getByLabel("Secret key").fill(secretKey);
  await add.getByRole("button", { name: "Save" }).click();

  const added = entryOf(section, name);
  await expect(added.getByRole("heading", { level: 3, name })).toBeFocused();
  await expect(added.getByText(BLOCK_WORDS)).toBeVisible();
  await expect(added.getByText("Covers: Claude Code")).toBeVisible();
  for (const org of orgs) await expect(added.getByText(org, { exact: true })).toBeVisible();
  await expect(added.getByText(host, { exact: true })).toBeVisible();
  await expect(added.getByText("Application key set")).toBeVisible();
  const page1 = await page.content();
  expect(page1).not.toContain(publicKey);
  expect(page1).not.toContain(secretKey);

  await added.getByRole("button", { name: `Edit ${name}` }).click();
  const edit = section.getByRole("form", { name: `Edit ${name}` });
  await expect(edit.getByRole("textbox", { name: "Public key" })).toHaveValue("");
  await expect(edit.getByLabel("Secret key")).toHaveValue("");
  await edit.getByRole("textbox", { name: "Name" }).fill(renamed);
  await edit.getByRole("combobox", { name: "Mode" }).selectOption("Flag");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(entryOf(section, renamed).getByText(FLAG_WORDS)).toBeVisible();

  await page.reload();
  const edited = entryOf(profilesSection(page), renamed);
  await expect(edited.getByText(FLAG_WORDS)).toBeVisible();
  for (const org of orgs) await expect(edited.getByText(org, { exact: true })).toBeVisible();
  await expect(edited.getByText("Application key set")).toBeVisible();
  await expect(
    profilesSection(page).getByRole("heading", { level: 3, name, exact: true }),
  ).toHaveCount(0);
  const page2 = await page.content();
  expect(page2).not.toContain(publicKey);
  expect(page2).not.toContain(secretKey);
});

/** Adds a Laptop profile named `name` through the section's Add form, with one org and a key of the run's own. */
async function addProfile(section: Locator, name: string) {
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  await add.getByRole("textbox", { name: "Allowed Anthropic orgs" }).fill(randomUUID());
  await add.getByRole("textbox", { name: "Langfuse host" }).fill("https://cloud.langfuse.com");
  await add.getByRole("textbox", { name: "Public key" }).fill(`pk-lf-${randomUUID()}`);
  await add.getByLabel("Secret key").fill(`sk-lf-${randomUUID()}`);
  await add.getByRole("button", { name: "Save" }).click();
  await expect(entryOf(section, name).getByRole("heading", { level: 3, name })).toBeFocused();
}

/** A day `days` on from today, as a date field holds it. */
function dayIn(days: number) {
  const day = new Date();
  day.setDate(day.getDate() + days);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/** Sets a Standing acceptance in `name`'s card: outside-org on Company devices, with `reason`, reviewed in 30 days. */
async function setAcceptance(section: Locator, name: string, reason: string) {
  await section.getByRole("button", { name: `Set a Standing acceptance in ${name}` }).click();
  const form = section.getByRole("form", { name: `Set a Standing acceptance in ${name}` });
  await expect(form.getByRole("combobox", { name: "Rule" })).toBeFocused();
  await form
    .getByRole("combobox", { name: "Rule" })
    .selectOption("Signed in to an org outside the allowed orgs");
  await form.getByRole("combobox", { name: "Devices" }).selectOption("Company devices");
  await form.getByRole("textbox", { name: "Reason" }).fill(reason);
  await form.getByLabel("Review date").fill(dayIn(30));
  await form.getByRole("button", { name: "Set" }).click();
  await expect(form).toHaveCount(0);
}

test("story 3: an Admin sets a Standing acceptance on a Laptop profile, a reload keeps it, and setting it again replaces it", async ({
  page,
  signIn,
}, testInfo) => {
  const name = `Kauri accepted ${testInfo.project.name} ${Date.now()}`;
  const reason = "Contractors sign in to the client's org for the migration";
  const renewed = "Renewed for the migration's second phase";

  await signIn(ROSALIND, KAURI);
  await page.goto("/setup");
  const section = profilesSection(page);
  await addProfile(section, name);
  await expect(entryOf(section, name).getByText("None. Every Device Finding")).toBeVisible();

  await setAcceptance(section, name, reason);
  const entries = (at: Locator) =>
    entryOf(at, name).getByRole("list", { name: "Standing acceptances" }).getByRole("listitem");
  await expect(entries(section)).toHaveCount(1);
  const set = entries(section).first();
  await expect(set).toBeFocused();
  await expect(set.getByText("Signed in to an org outside the allowed orgs")).toBeVisible();
  await expect(set.getByText("Company devices")).toBeVisible();
  await expect(set.getByText(reason)).toBeVisible();
  await expect(set.getByText(/^Review on /)).toBeVisible();

  await page.reload();
  const reloaded = profilesSection(page);
  await expect(entries(reloaded)).toHaveCount(1);
  await expect(entries(reloaded).getByText(reason)).toBeVisible();
  await expect(entries(reloaded).getByText(/^Review on /)).toBeVisible();

  await setAcceptance(reloaded, name, renewed);
  await expect(entries(reloaded)).toHaveCount(1);
  await expect(entries(reloaded).getByText(renewed)).toBeVisible();
  await expect(entries(reloaded).getByText(reason)).toHaveCount(0);
  await page.reload();
  await expect(entries(profilesSection(page))).toHaveCount(1);
  await expect(entries(profilesSection(page)).getByText(renewed)).toBeVisible();
});

/**
 * Two profiles, one with a long name, the most orgs and a long host, and two Standing acceptances, one with a long
 * reason and one past its review date, so their wrapping is measured too.
 */
const FAKED = {
  profiles: [
    {
      id: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
      name: "Kauri laptops",
      agents: ["claude-code"],
      mode: "flag",
      allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
      langfuseHost: "https://cloud.langfuse.com",
    },
    {
      id: "5a1d2b63-7a1f-4e9f-8a4b-1c7a3d0e2f22",
      // 76 characters, near the most a name may have (80).
      name: "Contractors on the long-running Kauri platform migration project, phase two",
      agents: ["claude-code"],
      mode: "block",
      allowedOrgs: Array.from(
        { length: 20 },
        (_, n) => `${String(n).padStart(8, "0")}-2d4e-4f6a-9b1c-3e5d7f9a1b2c`,
      ),
      langfuseHost: `https://langfuse.${"kauri-contractors.".repeat(6)}example`,
    },
  ],
  assignments: [],
  standingAcceptances: [
    {
      id: "6b2e3c74-8b2a-4fa0-9b5c-2d8b4e1f3a33",
      laptopProfileId: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
      ruleId: "guard/device-login-outside-org",
      deviceKind: "company",
      reason: `Contractors sign in to the client's org: ${"a long reason that wraps across lines, ".repeat(12)}and ends here.`,
      reviewAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      setBy: "user_rosalind",
      setAt: "2026-11-30T09:00:00.000Z",
    },
    {
      id: "7c3f4d85-9c3b-4ab1-8c6d-3e9c5f2a4b44",
      laptopProfileId: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
      ruleId: "guard/device-hash-mismatch",
      deviceKind: "personal",
      reason: "A-home-built-plugin-under-review-with-a-very-long-unbroken-name-that-must-wrap",
      reviewAt: "2026-01-15T00:00:00.000Z",
      setBy: "user_rosalind",
      setAt: "2025-12-01T09:00:00.000Z",
    },
  ],
};

for (const width of WIDTHS) {
  test(`the Laptop profiles section at ${width}px, listed and with its forms open: nothing scrolls sideways, and its controls are 44px targets with a focus ring`, async ({
    page,
    signIn,
  }) => {
    await signIn(ROSALIND, KAURI);
    await page.route("**/api/team/laptop-profiles", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: FAKED }) : route.abort(),
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/setup");
    const section = profilesSection(page);
    await expect(section.getByRole("heading", { level: 3, name: "Kauri laptops" })).toBeVisible();

    await expectNoSidewaysScroll(page);
    const listed = await section.locator("button").all();
    // Add, and each profile's Edit and Set a Standing acceptance.
    expect(listed).toHaveLength(5);
    await expectTargets(listed);
    await expectRings(page, listed);

    await section
      .getByRole("button", { name: "Set a Standing acceptance in Kauri laptops" })
      .click();
    const setForm = section.getByRole("form", {
      name: "Set a Standing acceptance in Kauri laptops",
    });
    await expect(setForm.getByRole("combobox", { name: "Rule" })).toBeFocused();
    // Set waits for a reason and a day; filled, every control takes focus.
    await setForm.getByRole("textbox", { name: "Reason" }).fill("Contractors");
    await setForm.getByLabel("Review date").fill(dayIn(30));
    await expectNoSidewaysScroll(page);
    const setFields = await setForm.locator("button, input, select, textarea").all();
    // Rule, Devices, Reason, Review date, Set and Cancel.
    expect(setFields).toHaveLength(6);
    await expectTargets(setFields);
    await expectRings(page, setFields);
    await setForm.getByRole("button", { name: "Cancel" }).click();

    await section.getByRole("button", { name: "Edit Kauri laptops" }).click();
    const form = section.getByRole("form", { name: "Edit Kauri laptops" });
    await expect(form.getByRole("textbox", { name: "Name" })).toBeFocused();
    await expectNoSidewaysScroll(page);
    const fields = await form.locator("button, input, select, textarea").all();
    // Name, Mode, the orgs, the host, the two keys, Save and Cancel.
    expect(fields).toHaveLength(8);
    await expectTargets(fields);
    await expectRings(page, fields);
  });
}
