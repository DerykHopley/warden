// The Name your Team page (spec #845, stories 3 to 6 and 10, slice 3 #878): a person names a Team and lands on Me
// (#945) as its Admin, or reads why Warden won't create it. Each test signs in itself, most with no Team, as Clerk signs
// in someone in no Organization (`signInWithNoTeamOn`); the stand-in's switch to the new Team is answered by the test.
// The server's Organization create goes to the Clerk fake (`fake-clerk.ts`), which logs it (`E2E_FAKE_CLERK_LOG`), and
// its Discord check to the Discord fake (`fake-discord.ts`). Ruth, on the Team creators list, is this file's alone;
// the Discord fake's people (`DISCORD_PEOPLE`) are this file's too: e2e/team-creation-api.spec.ts has its own (#949).
import { appendFileSync, readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import type { Logged } from "./fake-clerk.ts";
import { DISCORD_PEOPLE } from "./fake-discord.ts";
import {
  ACME,
  ADA,
  expect,
  RUTH,
  signInOn,
  signInWithNoTeamOn,
  SIGNS_IN_ITSELF,
  test,
  type Person,
} from "./session.ts";

/** The file `variable` names, which the global setup left for the test workers. */
function fileFrom(variable: string): string {
  const file = process.env[variable];
  if (!file) throw new Error(`${variable} is unset: run the browser tests with \`pnpm e2e\``);
  return file;
}

/** Every call the server's Clerk fake has logged so far, in the order it answered them. */
const clerkLogged = (): Logged[] =>
  readFileSync(fileFrom("E2E_FAKE_CLERK_LOG"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);

/** The Organization creates the Clerk fake logged for `userId`: Clerk's SDK sends `createdBy` as `created_by`. */
const createsBy = (userId: string) =>
  clerkLogged().filter(
    (call) =>
      call.method === "POST" &&
      call.path.split("?")[0] === "/v1/organizations" &&
      (call.body as { created_by?: unknown } | null)?.created_by === userId,
  );

/** One of the Discord fake's people as the stand-in signs them in: a name for the header. */
const discordPerson = (
  staged: (typeof DISCORD_PEOPLE)[keyof typeof DISCORD_PEOPLE],
  firstName: string,
  lastName: string,
): Person => ({
  userId: staged.userId,
  firstName,
  lastName,
  email: `${firstName.toLowerCase()}@discord-e2e.test`,
});

const SHAFI = discordPerson(DISCORD_PEOPLE.inServer, "Shafi", "Goldwasser");
const LENORE = discordPerson(DISCORD_PEOPLE.outside, "Lenore", "Blum");
const LESLIE = discordPerson(DISCORD_PEOPLE.noDiscord, "Leslie", "Lamport");
const CYNTHIA = discordPerson(DISCORD_PEOPLE.noGuildsScope, "Cynthia", "Dwork");
const HYPATIA = discordPerson(DISCORD_PEOPLE.discordDown, "Hypatia", "Alexandria");

/** The stand-in's switcher where Clerk lists a person's Invitations, when they have no Team. */
const INVITATIONS = "Invitations (the stand-in's switcher)";

/** The Name your Team form's controls on `page`. */
function nameForm(page: Page) {
  const form = page.getByRole("form", { name: "Name your Team" });
  return {
    form,
    name: form.getByRole("textbox", { name: "Team name" }),
    create: form.getByRole("button", { name: "Create" }),
  };
}

/** Names a Team `name` on the open page and presses Create. */
async function create(page: Page, name: string) {
  const { name: field, create: button } = nameForm(page);
  await field.fill(name);
  await button.click();
}

/** Lands on Me (#945), with `teamName` and "Admin" in the header and the first-day path at step 1 (#1358). */
async function expectMeOf(page: Page, baseURL: string, teamName: string) {
  await expect(page).toHaveURL(new URL("/me", baseURL).href);
  const banner = page.getByRole("banner");
  await expect(banner).toContainText(teamName);
  await expect(banner).toContainText("Admin");
  await expectFirstDayStart(page);
}

/** An Admin's first-day path on Me (#1358): the section, its column of steps, and the card of the step it shows. */
function firstDayPath(page: Page) {
  const firstDay = page.getByRole("region", { name: "Your first day" });
  return {
    firstDay,
    column: firstDay.getByRole("list", { name: "Your steps" }),
    // The card is the one section inside the first day's, named by its step's title.
    card: firstDay.getByRole("region"),
  };
}

/** A new Team's path at step 1 (#1358): the four steps in order, and step 1's card with its trust box. */
async function expectFirstDayStart(page: Page) {
  const { column, card } = firstDayPath(page);
  await expect(column.getByRole("button")).toHaveText([
    "Connect GitHub",
    "Choose Repos",
    "Run your first Scan",
    "Invite your Team",
  ]);
  await expect(column.getByRole("button", { name: "Connect GitHub" })).toHaveAttribute(
    "aria-current",
    "step",
  );
  await expect(card).toHaveAccessibleName("Connect GitHub");
  await expect(card.getByText("Step 1 of 4", { exact: true })).toBeVisible();
  await expect(
    card.getByText(
      "Install Warden's GitHub app on your Organization. Warden only reads: it never changes your code.",
    ),
  ).toBeVisible();
  await expect(card.getByText("What you'll get: Warden can see your Repos.")).toBeVisible();
  await expect(card.getByRole("link", { name: "Connect GitHub on Setup" })).toHaveAttribute(
    "href",
    "/setup#setup-github",
  );
  // Story 2's trust box, always shown on step 1, and no "What does this mean?" there.
  await expect(card.getByRole("term")).toHaveText([
    "Warden can:",
    "Warden can't:",
    "It keeps:",
    "You choose:",
  ]);
  await expect(card.getByRole("definition")).toHaveText([
    "read your Repos' code to check it.",
    "change your code, or see issues, pull requests, settings or your Organization's members.",
    "no copy of your code. A Finding keeps only the file, the line and a masked snippet, never a secret's value.",
    'which Repos it sees: on GitHub, pick "Only select repositories". Uninstall it any time on GitHub, and access ends at once.',
  ]);
  await expect(
    card.getByText(
      "You need to be an owner of your GitHub Organization. If you're not, GitHub asks an owner to approve it, and this step shows done once they have.",
    ),
  ).toBeVisible();
  await expect(card.getByText("What does this mean?")).toHaveCount(0);
}

/** Ask Warden on the page: its closed button, or its open panel. */
const askWarden = (page: Page) =>
  page
    .getByRole("button", { name: "Ask Warden", exact: true })
    .or(page.getByRole("complementary", { name: "Ask Warden" }));

test.describe("Name your Team (spec #845)", () => {
  test(
    "story 3 and 10: a Team creator names a Team with a joiner, lands on Me with the first-day path as Admin, then creates a second from New Team",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      const createsBefore = createsBy(RUTH.userId).length;
      await signInWithNoTeamOn(page, baseURL!, RUTH);
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Or create your own Team" })).toBeVisible();

      // An emoji ZWJ sequence: the joiner sits between two visible characters, as #855 allows.
      const first = "Ruth's 👩‍💻 Team";
      await create(page, first);
      await expectMeOf(page, baseURL!, first);
      const creates = createsBy(RUTH.userId).slice(createsBefore);
      expect(creates).toHaveLength(1);
      expect(creates[0]!.body).toMatchObject({ name: first, created_by: RUTH.userId });

      // Spec #1275's story 3 (#1358): step 3's "What does this mean?" starts closed and opens to the facts behind it.
      const { column, card } = firstDayPath(page);
      await column.getByRole("button", { name: "Run your first Scan" }).click();
      await expect(card).toHaveAccessibleName("Run your first Scan");
      const means = card.locator("details");
      await expect(means).not.toHaveAttribute("open");
      await means.getByText("What does this mean?").click();
      await expect(
        means.getByText(
          "Warden checks with rules, not an AI model. It changes nothing in your Repos. Only your Team sees the Findings.",
        ),
      ).toBeVisible();

      // Story 10: in a Team now, she follows New Team from the header and creates another.
      await page.getByRole("banner").getByRole("link", { name: "New Team" }).click();
      await expect(page).toHaveURL(new URL("/teams/new", baseURL).href);
      await expect(page.getByRole("heading", { level: 1, name: "Name your Team" })).toBeVisible();
      await expect(page.getByRole("banner")).toContainText(first);

      const second = "Ruth's second Team";
      await create(page, second);
      await expectMeOf(page, baseURL!, second);
      expect(createsBy(RUTH.userId).slice(createsBefore)).toHaveLength(2);
    },
  );

  test(
    "story 4: someone in the Discord server creates a Team and lands on Me as Admin",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      const createsBefore = createsBy(SHAFI.userId).length;
      await signInWithNoTeamOn(page, baseURL!, SHAFI);
      await page.goto("/");
      const name = "Shafi's Team";
      await create(page, name);
      await expectMeOf(page, baseURL!, name);
      expect(createsBy(SHAFI.userId).slice(createsBefore)).toHaveLength(1);
    },
  );

  test(
    "#937: a new person whose session waits on Clerk's choose-organization task is sent to Name your Team, not Clerk's task screen, and lands on Me in their Team",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      const createsBefore = createsBy(SHAFI.userId).length;
      await signInWithNoTeamOn(page, baseURL!, SHAFI, "choose-organization");
      // Where a new person signs in: the email form, then the signed-out overview. The shell shows a session that waits
      // on the task Name your Team at the address it's at, with nothing navigating for it first.
      for (const address of ["/?sign-in=email", "/"]) {
        await page.goto(address);
        await expect(page.getByRole("heading", { name: "Or create your own Team" })).toBeVisible();
        await expect(page.getByRole("main").getByText(INVITATIONS)).toBeVisible();
        await expect(page).toHaveURL(new URL(address, baseURL).href);
      }
      // Clerk's own sign-in, once it has made a session with the task, loads the ClerkProvider's `taskUrls` address for
      // it; with none, it shows its own task screen. The stand-in can't stage that, so the test reads the address.
      const taskUrl = await page.evaluate(
        () =>
          (window as { __WARDEN_E2E_TASK_URLS__?: Record<string, string> })
            .__WARDEN_E2E_TASK_URLS__?.["choose-organization"],
      );
      expect(taskUrl).toBe("/me");

      const name = "Shafi's first Team";
      await create(page, name);
      await expectMeOf(page, baseURL!, name);
      expect(createsBy(SHAFI.userId).slice(createsBefore)).toHaveLength(1);
    },
  );

  test(
    "#945: a creator's first day shows the pages to start with in the header until they hide it, and every page after",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInWithNoTeamOn(page, baseURL!, RUTH);
      await page.goto("/");
      await create(page, "Ruth's first-day Team");
      await expectMeOf(page, baseURL!, "Ruth's first-day Team");
      const pages = page.getByRole("banner").getByRole("navigation", { name: "Pages" });
      const links = pages.getByRole("link");
      // A new Team has no Product and no Scan yet.
      await expect(links).toHaveText(["Overview", "People", "Setup", "Me"]);

      // Spec #1275's story 6 (#1358): show every page hides the path, focus on Show your first day again.
      const { firstDay } = firstDayPath(page);
      await firstDay.getByRole("button", { name: "I know my way around: show every page" }).click();
      const showAgain = page.getByRole("button", { name: "Show your first day again" });
      await expect(showAgain).toBeFocused();
      await expect(firstDay).toHaveCount(0);
      await expect(links).toHaveText(["Findings", "Overview", "Products", "People", "Setup", "Me"]);
      await page.reload();
      await expect(showAgain).toBeVisible();
      await expect(firstDay).toHaveCount(0);
      await expect(links).toHaveText(["Findings", "Overview", "Products", "People", "Setup", "Me"]);

      await showAgain.click();
      await expect(links).toHaveText(["Overview", "People", "Setup", "Me"]);
      await expectFirstDayStart(page);
      await expect(page.getByRole("heading", { level: 2, name: "Your first day" })).toBeFocused();
    },
  );

  // Ruth's fourth Team in this file, under the 5 tries an hour the Team creation limit allows one person.
  test(
    "spec #1275 story 7 (#1358): an Admin walks the first-day path with Next, Previous and the column, sends nothing, and a reload opens at the current step",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInWithNoTeamOn(page, baseURL!, RUTH);
      await page.goto("/");
      await create(page, "Ruth's first-day Team");
      await expectMeOf(page, baseURL!, "Ruth's first-day Team");
      // Looking at a step is never stored: no place saved, and nothing but reads of the first day.
      const sent: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (
          pathname === "/api/me/first-day/place" ||
          (pathname === "/api/me/first-day" && request.method() !== "GET")
        ) {
          sent.push(`${request.method()} ${pathname}`);
        }
      });
      // While the path shows, Me has no Ask Warden (the chat's rule, kept for the path).
      await expect(askWarden(page)).toHaveCount(0);

      const { firstDay, column, card } = firstDayPath(page);
      const title = card.getByRole("heading", { level: 3 });
      const previous = card.getByRole("button", { name: "← Previous step" });
      const next = card.getByRole("button", { name: "Next step →" });
      await expect(previous).toHaveCount(0);
      await next.click();
      await expect(card).toHaveAccessibleName("Choose Repos");
      await expect(card.getByText("Step 2 of 4", { exact: true })).toBeVisible();
      await expect(title).toBeFocused();
      await expect(column.getByRole("button", { name: "Choose Repos" })).toHaveAttribute(
        "aria-current",
        "step",
      );
      await previous.click();
      await expect(card).toHaveAccessibleName("Connect GitHub");
      await expect(previous).toHaveCount(0);

      const invite = column.getByRole("button", { name: "Invite your Team" });
      await invite.click();
      await expect(card).toHaveAccessibleName("Invite your Team");
      await expect(invite).toHaveAttribute("aria-current", "step");
      await expect(column.locator('[aria-current="step"]')).toHaveCount(1);
      await expect(next).toHaveCount(0);
      await expect(card.getByRole("link", { name: "Invite on People" })).toHaveAttribute(
        "href",
        /^\/people/,
      );

      // Step 3 shows every kind of control the path has: the column, its link, its disclosure, Back, Previous and Next.
      await column.getByRole("button", { name: "Run your first Scan" }).click();
      await expect(card).toHaveAccessibleName("Run your first Scan");
      const controls = firstDay
        .getByRole("button")
        .or(firstDay.getByRole("link"))
        .or(firstDay.locator("summary"));
      await expect(controls).toHaveCount(10);
      await expectTargets(await controls.all());
      await expectRings(page, await controls.all());

      // From 760px the column sits left of the card; under it, above the card. Nothing scrolls sideways.
      for (const { width, beside } of [
        { width: 1600, beside: true },
        { width: 1024, beside: true },
        { width: 390, beside: false },
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const steps = (await column.boundingBox())!;
        const shown = (await card.boundingBox())!;
        if (beside) {
          expect(steps.x + steps.width, `at ${width}px`).toBeLessThanOrEqual(shown.x);
          expect(steps.y, `at ${width}px`).toBeLessThan(shown.y + shown.height);
        } else {
          expect(steps.y + steps.height, `at ${width}px`).toBeLessThanOrEqual(shown.y);
        }
        expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      // A reload opens at the current step, step 1 for a new Team, whatever step was shown.
      await page.reload();
      await expect(card).toHaveAccessibleName("Connect GitHub");
      await expect(column.getByRole("button", { name: "Connect GitHub" })).toHaveAttribute(
        "aria-current",
        "step",
      );
      expect(sent).toEqual([]);

      // Ask Warden is on every other page while the first day shows, and back on Me once it's hidden.
      await page.goto("/setup");
      await expect(page.getByRole("heading", { level: 1, name: "Setup" })).toBeVisible();
      await expect(askWarden(page).first()).toBeVisible();
      await page.goto("/me");
      await expect(card).toHaveAccessibleName("Connect GitHub");
      await expect(askWarden(page)).toHaveCount(0);
      await firstDay.getByRole("button", { name: "I know my way around: show every page" }).click();
      await expect(page.getByRole("button", { name: "Show your first day again" })).toBeFocused();
      await expect(askWarden(page).first()).toBeVisible();
    },
  );

  // Shafi's third Team in this file: Team creation allows one person 5 tries an hour, and this file uses all of Ruth's.
  test(
    "#952: a returning Admin whose first day shows lands on Me at /, and on Overview once she hides it",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInWithNoTeamOn(page, baseURL!, SHAFI);
      await page.goto("/");
      await create(page, "Shafi's returning Team");
      await expectMeOf(page, baseURL!, "Shafi's returning Team");

      // Back at `/`, no longer a first visit: her first day still shows, so it's Me, not Overview.
      await page.goto("/");
      await expectMeOf(page, baseURL!, "Shafi's returning Team");

      const { firstDay } = firstDayPath(page);
      await firstDay.getByRole("button", { name: "I know my way around: show every page" }).click();
      await expect(page.getByRole("button", { name: "Show your first day again" })).toBeVisible();
      await page.goto("/");
      await expect(page).toHaveURL(new URL("/overview", baseURL).href);
      await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
    },
  );

  for (const { story, person, words, before } of [
    {
      story: "story 5",
      person: LENORE,
      words:
        "Creating a Team is open to the Discord server's members; you can still join a Team by Invitation.",
      before: () => {},
    },
    {
      story: "story 5",
      person: LESLIE,
      words: "Sign in with Discord to create a Team; you can still join a Team by Invitation.",
      before: () => {},
    },
    {
      story: "story 6",
      person: HYPATIA,
      words: "Discord didn't answer; try again.",
      // Down for her token only: every other test still finds Discord up.
      before: () =>
        appendFileSync(fileFrom("E2E_FAKE_DISCORD_DOWN"), `${DISCORD_PEOPLE.discordDown.token}\n`),
    },
    {
      story: "story 6",
      person: CYNTHIA,
      words: "Sign in with Discord again, so Warden can see your servers.",
      before: () => {},
    },
  ]) {
    test(
      `${story}: ${person.firstName} reads "${words}" under the form, below her Invitations, and no Team is created`,
      SIGNS_IN_ITSELF,
      async ({ page, baseURL }) => {
        before();
        const createsBefore = createsBy(person.userId).length;
        await signInWithNoTeamOn(page, baseURL!, person);
        await page.goto("/");
        const name = `${person.firstName}'s Team`;
        await create(page, name);

        const line = page.getByRole("alert").filter({ hasText: words });
        await expect(line).toHaveText(words);
        const { form, name: field } = nameForm(page);
        await expect(field).toHaveValue(name);
        await expect(page).toHaveURL(new URL("/", baseURL).href);
        // Her Invitations still show, above the form.
        const invitations = page.getByRole("main").getByText(INVITATIONS);
        await expect(invitations).toBeVisible();
        const above = (await invitations.boundingBox())!;
        const formBox = (await form.boundingBox())!;
        expect(above.y + above.height).toBeLessThanOrEqual(formBox.y);
        expect(createsBy(person.userId).slice(createsBefore)).toEqual([]);
      },
    );
  }

  test(
    'story 3: a spaces-only name reads "Give your Team a name." under the form, keeps the spaces, and creates nothing (#889)',
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      // Ruth is on the Team creators list, so only the name stops her: a name the server let through would be created.
      const createsBefore = createsBy(RUTH.userId).length;
      await signInWithNoTeamOn(page, baseURL!, RUTH);
      await page.goto("/");
      // The field's `required` lets spaces through; the server's words are the one source.
      await create(page, "   ");

      const words = "Give your Team a name.";
      await expect(page.getByRole("alert").filter({ hasText: words })).toHaveText(words);
      await expect(nameForm(page).name).toHaveValue("   ");
      await expect(page).toHaveURL(new URL("/", baseURL).href);
      expect(createsBy(RUTH.userId).slice(createsBefore)).toEqual([]);
    },
  );

  test(
    "with no Team, the page meets the accessibility floor and scrolls nothing sideways, before and with a refusal line",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInWithNoTeamOn(page, baseURL!, LESLIE);
      await page.goto("/");
      const { name, create: button } = nameForm(page);
      const check = async () => {
        for (const width of [390, 1024, 1600]) {
          await page.setViewportSize({ width, height: 900 });
          await expectTargets([name, button]);
          await expectRings(page, [name, button]);
          await expectNoSidewaysScroll(page);
        }
      };
      await expect(name).toBeVisible();
      await check();

      await create(page, "Leslie's wide Team");
      await expect(
        page.getByRole("alert").filter({ hasText: "Sign in with Discord to create a Team" }),
      ).toBeVisible();
      await check();
    },
  );

  test(
    "in a Team, New Team and the page under the header meet the accessibility floor at each width",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInOn(page, baseURL!, ADA, ACME);
      await page.goto("/teams/new");
      const newTeam = page.getByRole("banner").getByRole("link", { name: "New Team" });
      const { name, create: button } = nameForm(page);
      await expect(name).toBeVisible();
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await expectTargets([newTeam, name, button]);
        await expectRings(page, [newTeam, name, button]);
        await expectNoSidewaysScroll(page);
      }
    },
  );
});
