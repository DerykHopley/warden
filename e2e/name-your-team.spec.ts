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

/** Lands on Me (#945), with `teamName` and "Admin" in the header and the first day at its first question. */
async function expectMeOf(page: Page, baseURL: string, teamName: string) {
  await expect(page).toHaveURL(new URL("/me", baseURL).href);
  const banner = page.getByRole("banner");
  await expect(banner).toContainText(teamName);
  await expect(banner).toContainText("Admin");
  await expectFirstDayStart(page);
}

/** Warden's conversation in the first day, at its first question, its answers as tiles. */
async function expectFirstDayStart(page: Page) {
  const conversation = page.getByRole("list", { name: "Conversation" });
  await expect(conversation.getByText("Do you build with AI coding agents?")).toBeVisible();
  await expect(page.getByRole("group", { name: "Your answer" }).getByRole("button")).toHaveText([
    "Yes",
    "Not now",
  ]);
}

/**
 * The PUT that saves the conversation at `step`: the conversation's links load a new page, so a test waits for it before one. Saves
 * go one after another, so the step is matched: an earlier answer's save can still be on its way.
 */
const placeSaved = (page: Page, step: string) =>
  page.waitForResponse((res) => {
    const req = res.request();
    if (new URL(res.url()).pathname !== "/api/me/first-day/place") return false;
    if (req.method() !== "PUT") return false;
    const { place } = req.postDataJSON() as { place: { at: { at: string; step?: string } } };
    return place.at.at === "step" && place.at.step === step;
  });

test.describe("Name your Team (spec #845)", () => {
  test(
    "story 3 and 10: a Team creator names a Team with a joiner, lands on Me with the conversation as Admin, then creates a second from New Team",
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

      // The conversation's answers and its quiet other ways: each a target, each ringed.
      const firstDay = page.getByRole("region", { name: "Your first day" });
      const answers = firstDay
        .getByRole("group", { name: "Your answer" })
        .getByRole("button")
        .or(firstDay.getByRole("group", { name: "Or" }).getByRole("button"));
      await expect(answers).toHaveCount(5);
      await expectTargets(await answers.all());
      await expectRings(page, await answers.all());
      for (const width of [390, 1024, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
      }

      await firstDay.getByRole("button", { name: "Hide this" }).click();
      await expect(links).toHaveText(["Findings", "Overview", "Products", "People", "Setup", "Me"]);
      await page.reload();
      await expect(links).toHaveText(["Findings", "Overview", "Products", "People", "Setup", "Me"]);

      await page.getByRole("button", { name: "Show your first day again" }).click();
      await expect(links).toHaveText(["Overview", "People", "Setup", "Me"]);
      await expectFirstDayStart(page);
    },
  );

  // Ruth's fourth Team in this file, under the 5 tries an hour the Team creation limit allows one person.
  test(
    "#945: an Admin answers the conversation, takes a step's page, comes back, and the conversation carries on where she was",
    SIGNS_IN_ITSELF,
    async ({ page, baseURL }) => {
      await signInWithNoTeamOn(page, baseURL!, RUTH);
      await page.goto("/");
      await create(page, "Ruth's first-day Team");
      await expectMeOf(page, baseURL!, "Ruth's first-day Team");
      // The conversation is a chat of its own: no Ask Warden panel beside it.
      await expect(page.getByRole("button", { name: "Ask Warden" })).toHaveCount(0);

      const conversation = page.getByRole("list", { name: "Conversation" });
      const answers = page.getByRole("group", { name: "Your answer" });
      await answers.getByRole("button", { name: "Yes", exact: true }).click();
      await expect(conversation.getByText("Shall we install it?")).toBeVisible();
      const saved = placeSaved(page, "connect-github");
      await answers.getByRole("button", { name: "Yes, install Guard" }).click();
      await saved;

      // A new Team has done none of Guard's steps: the conversation starts at the first, current in Guard's card under it.
      // The conversation walks Guard's 4 steps; the card has a 5th, the Admin's own laptop, which it doesn't (#1214).
      await expect(conversation.getByText("Guard, step 1 of 4: Connect GitHub")).toBeVisible();
      const yourModules = page.getByRole("region", { name: "Your modules" });
      const guard = yourModules.getByRole("region", { name: "Guard" });
      await expect(guard.getByText("0 of 5 done")).toBeVisible();
      await expect(guard.locator('li[aria-current="step"]')).toHaveText("Connect GitHub");

      // Me's full width: at 1600px Your modules is a column beside the chat, reaching the content's right edge (1480px,
      // centred), with no empty strip; at 1024 and 390px it stacks under the chat.
      const firstDay = page.getByRole("region", { name: "Your first day" });
      for (const { width, beside } of [
        { width: 1600, beside: true },
        { width: 1024, beside: false },
        { width: 390, beside: false },
      ]) {
        await page.setViewportSize({ width, height: 900 });
        const chat = (await firstDay.boundingBox())!;
        const modules = (await yourModules.boundingBox())!;
        if (beside) {
          expect(modules.x, `at ${width}px`).toBeGreaterThanOrEqual(chat.x + chat.width);
          expect(modules.x + modules.width, `at ${width}px`).toBeCloseTo(
            (width + 1480) / 2 - 16,
            0,
          );
        } else {
          expect(modules.y, `at ${width}px`).toBeGreaterThanOrEqual(chat.y + chat.height);
        }
        expect(await expectNoSidewaysScroll(page), `at ${width}px`).toBeLessThanOrEqual(width);
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      await answers.getByRole("link", { name: "Take me there" }).click();
      await expect(page).toHaveURL(new URL("/setup#setup-github", baseURL).href);
      await page.goBack();

      await expect(
        conversation.getByText("Welcome back. Let's carry on where you left off."),
      ).toBeVisible();
      await expect(conversation.getByText("Guard, step 1 of 4: Connect GitHub")).toBeVisible();
      const next = placeSaved(page, "choose-repos");
      await answers.getByRole("button", { name: "Skip to the next step" }).click();
      await next;
      await expect(conversation.getByText("Guard, step 2 of 4: Choose Repos")).toBeVisible();

      await page.reload();
      await expect(conversation.getByText("Guard, step 2 of 4: Choose Repos")).toBeVisible();
      await expect(guard.locator('li[aria-current="step"]')).toHaveText("Choose Repos");

      // Start over drops Guard from the place, and the new Team has done none of its steps: no module is started.
      await page.getByRole("button", { name: "Start over" }).click();
      await expectFirstDayStart(page);
      await expect(yourModules).toHaveCount(0);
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

      const firstDay = page.getByRole("region", { name: "Your first day" });
      await firstDay.getByRole("button", { name: "Hide this" }).click();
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
