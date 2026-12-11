// Guard Local's stories 1 and 3 on Setup (spec #562, #817, #842): an Admin adds a Laptop profile and edits it, and sets
// a Standing acceptance in one, against the real server in Kauri, a Team of its own, so Acme's "Acme laptops"
// (e2e/device-login.spec.ts's) stays as it is. Each browser project's run seeds a throwaway database of its own (one
// project per run, e2e/playwright.config.ts), but the server has no delete and these tests all add to Kauri, so each
// test's profile has a name of its own. Kauri's adds untick "Use this profile on my laptop", so Rosalind holds no
// profile whatever order they run in. The layout check fakes the list in the browser, so it measures
// the same entries at each width. Story 4 from Setup (#1222) runs in Nikau, its own Team: its Admin gives herself its
// profile there. Setup's give from a stale tab (#1247) runs in Oak, with two profiles: a give in one tab, then one
// refused in a second that read the list before it. The add form's box (#1267) runs in Pine, with none: its Admin adds
// one and uses it on her laptop in one Save. The section's words, refusals and busy states are LaptopProfilesSection.test.tsx's.
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { expectSmallLabel, labelColours, spaceBetween } from "./label-look.ts";
import {
  CECILIA,
  expect,
  HENRIETTA,
  KAURI,
  NIKAU,
  NIKAU_LAPTOPS,
  OAK,
  OAK_CONTRACTORS,
  OAK_LAPTOPS,
  PINE,
  ROSALIND,
  signInOn,
  test,
  VERA,
} from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";
// Block comes in a later release (#984): the form offers no choice, and a stored block says it flags until then (#1083).
const BLOCK_LATER = "Block comes in a later release.";
const SET_TO_BLOCK = "Set to block, which comes in a later release; until then it flags.";

const profilesSection = (page: Page) => page.getByRole("region", { name: "Laptop profiles" });
/** A listed profile's entry, found by its name's heading (the orgs' own list items have none). */
const entryOf = (section: Locator, name: string) =>
  section
    .getByRole("listitem")
    .filter({ has: section.page().getByRole("heading", { level: 3, name, exact: true }) });

// Add's box, ticked as the form opens while the Admin holds no profile (#1267).
const USE_HERE = "Use this profile on my laptop";
const hereBox = (form: Locator) => form.getByRole("checkbox", { name: USE_HERE });

/** The path of each give of a Laptop profile to a person the page sends from now on (`PUT …/laptop-profile`). */
function givesFrom(page: Page) {
  const gives: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      request.method() === "PUT" &&
      /^\/api\/team\/members\/[^/]+\/laptop-profile$/.test(pathname)
    )
      gives.push(pathname);
  });
  return gives;
}

test("story 1: an Admin adds a Laptop profile, which flags with no Mode to choose, its key never shown, then edits its name, which a reload keeps", async ({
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
  const gives = givesFrom(page);
  await page.goto("/setup");
  // Its place after "Agent hook", as the last section, is setup.spec.ts's heading list.
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  // Left ticked, Save would give it to Rosalind too (#1267).
  await hereBox(add).uncheck();
  // Mode is words, not a choice: "Flag", with Block's line under it.
  await expect(add.getByRole("combobox")).toHaveCount(0);
  await expect(add.getByText("Flag", { exact: true })).toBeVisible();
  await expect(add.getByText(BLOCK_LATER)).toBeVisible();
  await add.getByRole("textbox", { name: "Allowed Anthropic orgs" }).fill(orgs.join("\n"));
  await add.getByRole("textbox", { name: "Langfuse host" }).fill(host);
  await add.getByRole("textbox", { name: "Public key" }).fill(publicKey);
  await add.getByLabel("Secret key").fill(secretKey);
  await add.getByRole("button", { name: "Save" }).click();

  const added = entryOf(section, name);
  await expect(added.getByRole("heading", { level: 3, name })).toBeFocused();
  await expect(added.getByText(FLAG_WORDS)).toBeVisible();
  await expect(added.getByText(SET_TO_BLOCK)).toHaveCount(0);
  await expect(added.getByText("Covers: Claude Code")).toBeVisible();
  for (const org of orgs) await expect(added.getByText(org, { exact: true })).toBeVisible();
  await expect(added.getByText(host, { exact: true })).toBeVisible();
  await expect(added.getByText("Application key set")).toBeVisible();
  expect(gives).toEqual([]);
  const page1 = await page.content();
  expect(page1).not.toContain(publicKey);
  expect(page1).not.toContain(secretKey);

  await added.getByRole("button", { name: `Edit ${name}` }).click();
  const edit = section.getByRole("form", { name: `Edit ${name}` });
  await expect(edit.getByRole("textbox", { name: "Public key" })).toHaveValue("");
  await expect(edit.getByLabel("Secret key")).toHaveValue("");
  await edit.getByRole("textbox", { name: "Name" }).fill(renamed);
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

const NO_TRACES = "None: this profile sends no traces.";

test("story 1: an Admin adds a Laptop profile with no Langfuse host, which a reload keeps, then edits a host and a key into it (#1221)", async ({
  page,
  signIn,
}, testInfo) => {
  const name = `Kauri untraced ${testInfo.project.name} ${Date.now()}`;
  const host = "https://cloud.langfuse.com";
  const publicKey = `pk-lf-${randomUUID()}`;
  const secretKey = `sk-lf-${randomUUID()}`;
  const keyGroup = (form: Locator) => form.getByRole("group", { name: "Application key" });

  await signIn(ROSALIND, KAURI);
  const gives = givesFrom(page);
  await page.goto("/setup");
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  await add.getByRole("textbox", { name: "Allowed Anthropic orgs" }).fill(randomUUID());
  await hereBox(add).uncheck();
  // The key fields show only once a host is typed, and go when it's cleared.
  await expect(keyGroup(add)).toHaveCount(0);
  const hostField = add.getByRole("textbox", { name: "Langfuse host" });
  await hostField.fill(host);
  await expect(keyGroup(add)).toBeVisible();
  await hostField.fill("");
  await expect(keyGroup(add)).toHaveCount(0);
  await add.getByRole("button", { name: "Save" }).click();

  const added = entryOf(section, name);
  await expect(added.getByRole("heading", { level: 3, name })).toBeFocused();
  await expect(added.getByText(NO_TRACES)).toBeVisible();
  await expect(added.getByText("Application key set")).toHaveCount(0);
  expect(gives).toEqual([]);

  await page.reload();
  const reloaded = entryOf(profilesSection(page), name);
  await expect(reloaded.getByText(NO_TRACES)).toBeVisible();
  await expect(reloaded.getByText("Application key set")).toHaveCount(0);

  await reloaded.getByRole("button", { name: `Edit ${name}` }).click();
  const edit = profilesSection(page).getByRole("form", { name: `Edit ${name}` });
  await expect(edit.getByRole("textbox", { name: "Langfuse host" })).toHaveValue("");
  await edit.getByRole("textbox", { name: "Langfuse host" }).fill(host);
  await edit.getByRole("textbox", { name: "Public key" }).fill(publicKey);
  await edit.getByLabel("Secret key").fill(secretKey);
  await edit.getByRole("button", { name: "Save" }).click();

  const edited = entryOf(profilesSection(page), name);
  await expect(edited.getByText(host, { exact: true })).toBeVisible();
  await expect(edited.getByText("Application key set")).toBeVisible();
  await expect(edited.getByText(NO_TRACES)).toHaveCount(0);
  await page.reload();
  const kept = entryOf(profilesSection(page), name);
  await expect(kept.getByText(host, { exact: true })).toBeVisible();
  await expect(kept.getByText("Application key set")).toBeVisible();
  const content = await page.content();
  expect(content).not.toContain(publicKey);
  expect(content).not.toContain(secretKey);
});

// #1461: with a host typed, the "Application key" legend heads its key fields in --fg at weight 600, with space under
// it, so it no longer reads as a field with no control over the "Public key" field label.
test("at 1024px in light and dark, the Laptop profile form's Application key legend reads as its group's heading over the Public key field label", async ({
  page,
  signIn,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signIn(ROSALIND, KAURI);
  await page.goto("/setup");
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Langfuse host" }).fill("https://cloud.langfuse.com");

  const keyGroup = add.getByRole("group", { name: "Application key" });
  const legend = keyGroup.locator("legend");
  const underLegend = keyGroup.locator("legend + *");
  const publicKey = keyGroup.getByText("Public key", { exact: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const { fg, muted } = await labelColours(page);
    expect(fg).not.toBe(muted);
    await expectSmallLabel(legend, fg, "600");
    await expectSmallLabel(publicKey, muted, "500");
    expect(await spaceBetween(legend, underLegend)).toBeGreaterThanOrEqual(8);
  }
});

const NO_ORGS = "Add at least one Claude org UUID.";
const BAD_HOST =
  "The Langfuse host is an https:// address with nothing after the domain, such as https://cloud.langfuse.com.";

// #1215: nothing is sent until each field passes.
test("story 1: the Laptop profile form marks its required fields and says what's wrong by each field", async ({
  page,
  signIn,
}, testInfo) => {
  const name = `Kauri checked ${testInfo.project.name} ${Date.now()}`;
  const org = randomUUID();

  await signIn(ROSALIND, KAURI);
  const gives = givesFrom(page);
  await page.goto("/setup");
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await hereBox(add).uncheck();
  const nameField = add.getByRole("textbox", { name: "Name" });
  const orgsField = add.getByRole("textbox", { name: "Allowed Anthropic orgs" });
  const hostField = add.getByRole("textbox", { name: "Langfuse host" });
  const marks = add.getByText("(required)", { exact: true });

  // Name and the orgs are marked, the host isn't; the key fields are, once a host shows them.
  await expect(marks).toHaveCount(2);
  await expect(nameField).toHaveAttribute("required", "");
  await expect(orgsField).toHaveAttribute("aria-required", "true");
  await expect(hostField).not.toHaveAttribute("aria-required");
  await expect(add.getByText("claude auth status --json", { exact: true })).toBeVisible();
  await nameField.fill(name);
  await hostField.fill("not a url");
  await expect(marks).toHaveCount(4);

  // Save sends nothing: each field that's wrong says so by itself, focus on the first.
  let sent = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/team/laptop-profiles"))
      sent += 1;
  });
  await add.getByRole("button", { name: "Save" }).click();
  await expect(orgsField).toBeFocused();
  await expect(orgsField).toHaveAttribute("aria-invalid", "true");
  await expect(orgsField).toHaveAccessibleDescription(
    /^Add at least one Claude org UUID\. One org UUID/,
  );
  await expect(add.getByText(NO_ORGS)).toBeVisible();
  await expect(add.getByText(BAD_HOST)).toBeVisible();
  await expect(add.getByText("Add the public key (it starts pk-lf-).")).toBeVisible();
  await expect(add.getByText("Add the secret key (it starts sk-lf-).")).toBeVisible();
  await expect(nameField).not.toHaveAttribute("aria-invalid");
  await expect(add.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(/allowedOrgs|langfuseHost/);

  // Typing in a field takes its sentence away; Save checks again, naming the org's line.
  await orgsField.fill(`${org}\nnot-a-uuid`);
  await expect(add.getByText(NO_ORGS)).toHaveCount(0);
  await expect(add.getByText(BAD_HOST)).toBeVisible();
  await add.getByRole("button", { name: "Save" }).click();
  await expect(add.getByText("Line 2 isn't a Claude org UUID.")).toBeVisible();
  await expect(orgsField).toBeFocused();
  expect(sent).toBe(0);

  // Put right, it saves.
  await orgsField.fill(org);
  await hostField.fill("https://cloud.langfuse.com");
  await add.getByRole("textbox", { name: "Public key" }).fill(`pk-lf-${randomUUID()}`);
  await add.getByLabel("Secret key").fill(`sk-lf-${randomUUID()}`);
  await add.getByRole("button", { name: "Save" }).click();
  await expect(entryOf(section, name).getByRole("heading", { level: 3, name })).toBeFocused();
  expect(sent).toBe(1);
  expect(gives).toEqual([]);
});

/**
 * Adds a Laptop profile named `name` through the section's Add form, with one org and a key of the run's own, and its
 * box unticked, so the Admin is given nothing.
 */
async function addProfile(section: Locator, name: string) {
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  await hereBox(add).uncheck();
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
  await expect(form).toBeVisible();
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

const OVER_A_YEAR = "Pick a review date at most a year from today.";

// #1232: the server's 400 reads as the Laptop profile form's does, one plain sentence under the field it names.
test("story 3: a review date over a year out, which the server refuses, shows one sentence under Review date with focus there, at every width", async ({
  page,
  signIn,
}, testInfo) => {
  const name = `Kauri refused ${testInfo.project.name} ${Date.now()}`;
  const reason = "Contractors sign in to the client's org for the migration";

  await signIn(ROSALIND, KAURI);
  await page.goto("/setup");
  const section = profilesSection(page);
  await addProfile(section, name);
  await section.getByRole("button", { name: `Set a Standing acceptance in ${name}` }).click();
  const form = section.getByRole("form", { name: `Set a Standing acceptance in ${name}` });
  await form.getByRole("textbox", { name: "Reason" }).fill(reason);
  const dateField = form.getByLabel("Review date");
  // Past the field's max, which the form lets through (noValidate) for the server to refuse.
  await dateField.fill(dayIn(400));
  await form.getByRole("button", { name: "Set" }).click();

  await expect(form.getByText(OVER_A_YEAR)).toBeVisible();
  await expect(dateField).toBeFocused();
  await expect(dateField).toHaveAttribute("aria-invalid", "true");
  await expect(dateField).toHaveAccessibleDescription(OVER_A_YEAR);
  await expect(form.getByRole("textbox", { name: "Reason" })).not.toHaveAttribute("aria-invalid");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("reviewAt");
  await expect(form.getByRole("textbox", { name: "Reason" })).toHaveValue(reason);
  await expect(entryOf(section, name).getByText("None. Every Device Finding")).toBeVisible();

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect(form.getByText(OVER_A_YEAR)).toBeVisible();
    await expectNoSidewaysScroll(page);
  }

  // Put right, it sets, and the sentence goes with the form.
  await dateField.fill(dayIn(30));
  await expect(form.getByText(OVER_A_YEAR)).toHaveCount(0);
  await expect(dateField).not.toHaveAttribute("aria-invalid");
  await form.getByRole("button", { name: "Set" }).click();
  await expect(form).toHaveCount(0);
});

const INSTALL = "Install Guard Local on a laptop";
const YOU_HAVE = "You have this profile.";
/** Any card's "Use on my laptop" button, named for its profile (#1267). */
const USE_ANY = /^Use .+ on my laptop$/;

// #1222: Vera, Nikau's Admin, holds no profile in a Team with one (`seedNikauLaptopProfile`). The give is one per run,
// as each browser project's run seeds its own database. The give's refusals and busy states are the unit tests'.
test("story 4 from Setup: an Admin with no Laptop profile gives herself one on Setup, reads the login command with her Team's id there, and Me then shows Connect your laptop with the same command, with no visit to People", async ({
  page,
  signIn,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const install = `curl -fsSL ${origin}/api/guard-local/install.sh | sh`;
  const login = `guard-local login --team ${NIKAU.id}`;
  const gives: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/laptop-profile"))
      gives.push(new URL(request.url()).pathname);
  });

  await signIn(VERA, NIKAU);
  await page.goto("/setup");
  const section = profilesSection(page);
  // The commands show before she holds a profile.
  await expect(section.getByRole("heading", { level: 3, name: INSTALL })).toBeVisible();
  await expect(section.getByText(install, { exact: true })).toBeVisible();
  await expect(section.getByText(login, { exact: true })).toBeVisible();

  const entry = entryOf(section, NIKAU_LAPTOPS);
  await entry.getByRole("button", { name: `Use ${NIKAU_LAPTOPS} on my laptop` }).click();
  await expect(entry.getByText(YOU_HAVE)).toBeFocused();
  await expect(section.getByRole("button", { name: USE_ANY })).toHaveCount(0);
  expect(gives).toEqual([`/api/team/members/${VERA.userId}/laptop-profile`]);
  await expect(section.getByText(login, { exact: true })).toBeVisible();

  // The accessibility floor on Setup: nothing scrolls sideways, and the /device link is a 44px target with a ring.
  const device = section.getByRole("link", { name: `${origin}/device` });
  await expect(device).toHaveAttribute("href", "/device");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets([device]);
  }
  await expectRings(page, [device]);

  // Straight to Me, never People: the give is stored, so her Connect step shows the same command.
  await page.goto("/me");
  await expect(page.getByRole("heading", { level: 3, name: "Connect your laptop" })).toBeVisible();
  await expect(page.getByText(login, { exact: true })).toBeVisible();
  await expect(page.getByText(install, { exact: true })).toBeVisible();
  // Each command's Copy button (#1688) is a 44px target with a ring on Me too; what it copies is
  // GuardLocalCommands.test.tsx's, and Setup's are measured with the section's other buttons.
  const copyButtons = [
    page.getByRole("button", { name: "Copy install command" }),
    page.getByRole("button", { name: "Copy login command" }),
  ];
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets(copyButtons);
  }
  await expectRings(page, copyButtons);
});

const HELD = "You already have a Laptop profile.";

// #1247: Henrietta, Oak's Admin, holds no profile in a Team with two (`seedOakLaptopProfiles`). Two tabs of one
// browser read Setup before either gives; the second, offering Use on my laptop from its stale list, is refused and
// keeps the first.
test("Setup's give from a stale tab: after a give in one tab, a give of another profile in the other is refused, and her profile stays the first", async ({
  page,
  context,
  signIn,
  baseURL,
}) => {
  const login = `guard-local login --team ${OAK.id}`;
  await signIn(HENRIETTA, OAK);
  const second = await context.newPage();
  await signInOn(second, baseURL!, HENRIETTA, OAK);
  await page.goto("/setup");
  await second.goto("/setup");
  const first = profilesSection(page);
  const stale = profilesSection(second);
  // Both tabs offer both profiles before either gives.
  for (const section of [first, stale])
    for (const name of [OAK_LAPTOPS, OAK_CONTRACTORS])
      await expect(
        entryOf(section, name).getByRole("button", { name: `Use ${name} on my laptop` }),
      ).toBeVisible();

  await entryOf(first, OAK_LAPTOPS)
    .getByRole("button", { name: `Use ${OAK_LAPTOPS} on my laptop` })
    .click();
  await expect(entryOf(first, OAK_LAPTOPS).getByText(YOU_HAVE)).toBeFocused();

  // The second tab still offers Oak contractors from the list it read first.
  const contractors = entryOf(stale, OAK_CONTRACTORS);
  await contractors.getByRole("button", { name: `Use ${OAK_CONTRACTORS} on my laptop` }).click();
  await expect(contractors.getByRole("alert")).toHaveText(HELD);
  // It reads the list again: the one she holds, taking focus as the pressed button goes, and no button left.
  await expect(entryOf(stale, OAK_LAPTOPS).getByText(YOU_HAVE)).toBeFocused();
  await expect(contractors.getByText(YOU_HAVE)).toHaveCount(0);
  await expect(stale.getByRole("button", { name: USE_ANY })).toHaveCount(0);
  await expect(stale.getByText(login, { exact: true })).toBeVisible();

  // A reload of the first tab: she still holds Oak laptops.
  await page.reload();
  await expect(entryOf(profilesSection(page), OAK_LAPTOPS).getByText(YOU_HAVE)).toBeVisible();
  await expect(entryOf(profilesSection(page), OAK_CONTRACTORS).getByText(YOU_HAVE)).toHaveCount(0);
});

// #1267: Cecilia, Pine's Admin, holds no profile in a Team with none. One add per run, as each browser project's run
// seeds its own database. The calls' refusals and busy states are the unit tests'.
test("Setup's add with Use this profile on my laptop left ticked: one Save creates the profile and gives it to the Admin, which a reload keeps", async ({
  page,
  signIn,
}) => {
  const name = "Pine laptops";
  const creates: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/team/laptop-profiles"
    )
      creates.push(request.url());
  });
  const gives = givesFrom(page);

  await signIn(CECILIA, PINE);
  await page.goto("/setup");
  const section = profilesSection(page);
  await section.getByRole("button", { name: "Add a Laptop profile" }).click();
  const add = section.getByRole("form", { name: "Add a Laptop profile" });
  await expect(hereBox(add)).toBeChecked();
  await add.getByRole("textbox", { name: "Name" }).fill(name);
  await add.getByRole("textbox", { name: "Allowed Anthropic orgs" }).fill(randomUUID());
  await add.getByRole("button", { name: "Save" }).click();

  await expect(entryOf(section, name).getByText(YOU_HAVE)).toBeVisible();
  expect(creates).toHaveLength(1);
  expect(gives).toEqual([`/api/team/members/${CECILIA.userId}/laptop-profile`]);

  // Stored, not only shown: a reload reads it back.
  await page.reload();
  await expect(entryOf(profilesSection(page), name).getByText(YOU_HAVE)).toBeVisible();
  expect(creates).toHaveLength(1);
  expect(gives).toHaveLength(1);
});

/** The faked profile stored as block: 76 characters, near the most a name may have (80). */
const BLOCK_PROFILE = "Contractors on the long-running Kauri platform migration project, phase two";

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
      name: BLOCK_PROFILE,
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
  test(`the Laptop profiles section at ${width}px, listed and with its forms open: nothing scrolls sideways, its controls are 44px targets with a focus ring, and a block profile says it flags`, async ({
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

    // The block profile reads the Flag words and the muted line that it's set to block; the flag profile has no such line.
    const block = entryOf(section, BLOCK_PROFILE);
    await expect(block.getByText(FLAG_WORDS)).toBeVisible();
    await expect(block.getByText(SET_TO_BLOCK)).toBeVisible();
    const flag = entryOf(section, "Kauri laptops");
    await expect(flag.getByText(FLAG_WORDS)).toBeVisible();
    await expect(flag.getByText(SET_TO_BLOCK)).toHaveCount(0);

    await expectNoSidewaysScroll(page);
    // The install commands end the section (#1222), measured at each width with the rest.
    await expect(
      section.getByRole("heading", { level: 3, name: "Install Guard Local on a laptop" }),
    ).toBeVisible();
    const listed = await section.locator("button").all();
    // Add, and each profile's Edit, Set a Standing acceptance and Use on my laptop: the faked list gives Rosalind none;
    // then each install command's Copy button (#1688).
    expect(listed).toHaveLength(9);
    await expectTargets(listed);
    await expectRings(page, listed);

    await section
      .getByRole("button", { name: "Set a Standing acceptance in Kauri laptops" })
      .click();
    const setForm = section.getByRole("form", {
      name: "Set a Standing acceptance in Kauri laptops",
    });
    await expect(setForm).toBeVisible();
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
    // Name, the orgs, the host, the two keys, Save and Cancel: Mode is words, with nothing to choose.
    expect(fields).toHaveLength(7);
    await expectTargets(fields);
    await expectRings(page, fields);
    await form.getByRole("button", { name: "Cancel" }).click();

    // Add with a sentence by every field but Name (#1215): they wrap, and nothing scrolls sideways. Nothing is sent.
    await section.getByRole("button", { name: "Add a Laptop profile" }).click();
    const add = section.getByRole("form", { name: "Add a Laptop profile" });
    await add.getByRole("textbox", { name: "Name" }).fill(BLOCK_PROFILE);
    await add.getByRole("textbox", { name: "Langfuse host" }).fill("not a url");
    await add.getByRole("button", { name: "Save" }).click();
    await expect(add.getByText(BAD_HOST)).toBeVisible();
    await expect(add.getByText(NO_ORGS)).toBeVisible();
    await expectNoSidewaysScroll(page);

    // Its box (#1267), as Rosalind holds none: its label row is the 44px target, and the box shows the ring.
    const box = hereBox(add);
    await expect(box).toBeChecked();
    const row = box.locator("xpath=..");
    await expect(row).toHaveClass("check");
    await expectTargets([row]);
    await expectRings(page, [box]);
    await expectNoSidewaysScroll(page);
  });
}
