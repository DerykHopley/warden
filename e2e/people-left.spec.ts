// The People spec's story 4 (spec #561): someone removed from the Team's Clerk Organization drops off People the next
// time it's read. In Ivy, as Irene, its Admin: Jean, its Member, opened by the global setup, leaves by her user id
// being written to the Clerk fake's leavers file (`E2E_FAKE_CLERK_LEFT`), which the fake reads on each membership
// list, as Clerk's own Organization screens are not in the browser tests. She stays gone for the rest of the run, so
// no other test reads her row.
import { appendFileSync } from "node:fs";
import { expect, IRENE, IVY, JEAN, signInEachTest, test } from "./session.ts";

signInEachTest(IRENE, IVY);

test("someone removed from the Clerk Organization is gone from People on the next read (story 4)", async ({
  page,
}) => {
  const left = process.env.E2E_FAKE_CLERK_LEFT;
  if (!left) throw new Error("E2E_FAKE_CLERK_LEFT is unset: run the browser tests with `pnpm e2e`");
  const jean = page.getByRole("row", { name: /Jean Bartik/ });

  await page.goto("/people");
  await expect(jean).toBeVisible();

  appendFileSync(left, `${JEAN.userId}\n`);
  await page.reload();

  await expect(page.getByRole("row", { name: /Irene/ })).toBeVisible();
  await expect(jean).toHaveCount(0);
});
