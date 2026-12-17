// Deleting a Team and deleting an account (#1725), each end to end in the browser, its confirmation at 390, 1024 and
// 1600 px. Each test makes its own Team through the API, as a Team creator (Rózsa, Florence: this file's alone), so it
// deletes nothing another spec reads. Rózsa, her Team's Admin, deletes it on Setup by typing its name, and lands on
// Team deleted with its finish-up list; Done then offers her other Team under Choose a Team, and choosing it opens it.
// A fresh Member of Florence's Team (a user id of this run alone, joined through
// the Clerk fake's joined file) deletes her account on Me by typing the phrase, and lands signed out on the sign-in
// choice with the finish-up step. The Clerk fake (`fake-clerk.ts`) answers the deletes and logs them.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { CreatedTeamBody, DELETE_ACCOUNT_PHRASE } from "@warden/contracts";
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { logged } from "./fake-clerk.ts";
import {
  dropDeletedTeam,
  expect,
  FLORENCE,
  noTeamSessionToken,
  ROZSA,
  signingKey,
  signInOn,
  SIGNS_IN_ITSELF,
  staySignedOutOnceSignedOut,
  test,
  type Person,
  type Team,
} from "./session.ts";

/** Creates a Team named `name` through the API as `creator`, a Team creator in no Team: the Team, `creator` its Admin. */
async function createTeamAs(creator: Person, name: string, baseURL: string): Promise<Team> {
  const origin = new URL(baseURL).origin;
  const token = await noTeamSessionToken(await signingKey(), origin, creator.userId);
  const res = await fetch(`${origin}/api/teams`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`creating ${name}: ${res.status} ${await res.text()}`);
  const { team } = CreatedTeamBody.parse(await res.json());
  return { id: team, name, admin: creator, people: [creator] };
}

/**
 * The confirmation is usable at each width: scrolled to, it fits the window whole, nothing scrolls sideways, and its
 * controls are 44 px targets with focus rings, and it's at most 640 px wide (docs/design.md's typed delete confirm).
 */
async function expectConfirmAtEachWidth(page: Page, confirm: Locator) {
  const controls = [confirm.getByRole("textbox"), ...(await confirm.getByRole("button").all())];
  for (const width of [390, 1024, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    await confirm.scrollIntoViewIfNeeded();
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await expectNoSidewaysScroll(page);
    await expectTargets(controls);
    await expectRings(page, controls);
    expect((await confirm.boundingBox())!.width).toBeLessThanOrEqual(640);
  }
}

test(
  "an Admin deletes her Team on Setup by typing its name, lands on Team deleted with what's left to do, and Done offers her other Team to choose",
  SIGNS_IN_ITSELF,
  async ({ page, baseURL }) => {
    const name = `Rózsa's Team ${randomUUID().slice(0, 8)}`;
    const team = await createTeamAs(ROZSA, name, baseURL!);
    const other = await createTeamAs(
      ROZSA,
      `Rózsa's other Team ${randomUUID().slice(0, 8)}`,
      baseURL!,
    );
    await signInOn(page, baseURL!, ROZSA, team);
    await page.goto("/setup");
    const main = page.getByRole("main");

    await main.getByRole("button", { name: "Delete Team…" }).click();
    const confirm = main.getByRole("group", {
      name: `Delete ${name} and everything Warden holds for it?`,
    });
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectConfirmAtEachWidth(page, confirm);

    await confirm.getByRole("textbox", { name: "Type the Team's name to confirm" }).fill(name);
    await confirm.getByRole("button", { name: "Delete Team", exact: true }).click();

    await expect(main.getByRole("heading", { level: 1, name: "Team deleted" })).toBeVisible();
    const finishUp = main.getByRole("list", { name: "To finish" });
    await expect(finishUp.getByRole("listitem")).toHaveText([
      /^Uninstall Warden's GitHub apps/,
      /guard-local uninstall/,
    ]);
    expect(logged()).toContainEqual(
      expect.objectContaining({ method: "DELETE", path: `/v1/organizations/${team.id}` }),
    );

    // Clerk drops the deleted Organization from her session, which waits on choosing a Team again; she's still in her
    // other one. Done loads `/` afresh, where Choose a Team lists it above Name your Team's form (#1725).
    await dropDeletedTeam(page, baseURL!, ROZSA, [other]);
    await main.getByRole("button", { name: "Done" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(main.getByRole("heading", { level: 1, name: "Choose a Team" })).toBeVisible();
    const teams = main.getByRole("list", { name: "Choose a Team" });
    await expect(teams.getByRole("button")).toHaveText([other.name]);
    await expect(main.getByRole("heading", { name: "Or create your own Team" })).toBeVisible();
    const choice = teams.getByRole("button", { name: other.name });
    for (const width of [390, 1024, 1600]) {
      await page.setViewportSize({ width, height: 900 });
      await expectNoSidewaysScroll(page);
      await expectTargets([choice]);
      await expectRings(page, [choice]);
    }

    await choice.click();
    await expect(page).toHaveURL(/\/me$/);
    // The header's Team box names it (the stand-in's switcher names the active Team too).
    await expect(page.getByRole("banner").getByTitle(other.name)).toHaveText(other.name);
    await expect(main.getByRole("heading", { name: "Choose a Team" })).toHaveCount(0);
  },
);

test(
  "a Member deletes her account on Me by typing the phrase, and lands signed out with what's left to do",
  SIGNS_IN_ITSELF,
  async ({ page, baseURL }) => {
    const team = await createTeamAs(
      FLORENCE,
      `Florence's Team ${randomUUID().slice(0, 8)}`,
      baseURL!,
    );
    // This run's own Member, so deleting her account deletes no one another test signs in as.
    const member: Person = {
      userId: `user_e2e_leaving_${randomUUID().replaceAll("-", "")}`,
      firstName: "Ida",
      lastName: "Noddack",
      email: "ida@leaving.test",
    };
    const joined = process.env.E2E_FAKE_CLERK_JOINED;
    if (!joined)
      throw new Error("E2E_FAKE_CLERK_JOINED is unset: run the browser tests with `pnpm e2e`");
    appendFileSync(joined, `${team.id} ${member.userId}\n`);
    await staySignedOutOnceSignedOut(page);
    await signInOn(page, baseURL!, member, { ...team, people: [FLORENCE, member] });
    await page.goto("/me");
    const main = page.getByRole("main");

    await main.getByRole("button", { name: "Delete my account…" }).click();
    const confirm = main.getByRole("group", { name: "Delete your account for good?" });
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectConfirmAtEachWidth(page, confirm);
    // The phrase shows as it's typed, not in the field label's capitals: the server takes it as typed.
    const phrase = confirm.getByText(`“${DELETE_ACCOUNT_PHRASE}”`);
    expect(await phrase.evaluate((el) => (el as HTMLElement).innerText)).toBe(
      `“${DELETE_ACCOUNT_PHRASE}”`,
    );

    await confirm
      .getByRole("textbox", { name: `Type “${DELETE_ACCOUNT_PHRASE}” to confirm` })
      .fill(DELETE_ACCOUNT_PHRASE);
    await confirm.getByRole("button", { name: "Delete my account", exact: true }).click();

    await expect(page).toHaveURL(/\/\?sign-in=choose$/);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in to Warden" })).toBeVisible();
    const notice = page.getByRole("region", { name: "Your account is deleted" });
    await expect(notice).toContainText("guard-local uninstall");
    expect(logged()).toContainEqual(
      expect.objectContaining({ method: "DELETE", path: `/v1/users/${member.userId}` }),
    );
  },
);
