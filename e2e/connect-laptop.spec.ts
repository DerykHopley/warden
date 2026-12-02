// The Guard Local spec's story 4 on Me (#910): a person with a Laptop profile sees how to install Guard Local and log
// in, in the typed-link form's place, with this server's origin and their Team's id filled in. Grace has Acme's
// profile, given in the global setup (`seedGraceLaptopProfile`); Ada, Acme's Admin, has none. Another spec may link
// Grace's laptop first (device-login.spec.ts), so this passes either way. The step's words, its states and the
// refusals are MeConnectStep.test.tsx's.
import { expectNoSidewaysScroll, expectRings, expectTargets } from "./a11y.ts";
import { ACME, ADA, expect, GRACE, test } from "./session.ts";

const WIDTHS = [390, 1024, 1600] as const;

test("Grace, given a Laptop profile, sees the Connect step's two commands for Acme, and no typed-link form (story 4)", async ({
  page,
  signIn,
  baseURL,
}) => {
  await signIn(GRACE, ACME);
  await page.goto("/me");
  const firstDay = page.getByRole("region", { name: "Your first day" });

  await expect(
    firstDay.getByRole("heading", { level: 3, name: "Connect your laptop" }),
  ).toBeVisible();
  const origin = new URL(baseURL!).origin;
  await expect(
    firstDay.getByText(`curl -fsSL ${origin}/api/guard-local/install.sh | sh`, { exact: true }),
  ).toBeVisible();
  await expect(
    firstDay.getByText(`guard-local login --team ${ACME.id}`, { exact: true }),
  ).toBeVisible();
  await expect(firstDay.getByRole("textbox", { name: "Your laptop user name" })).toHaveCount(0);

  // The accessibility floor: the /device link has a ring and a 44px target, and nothing scrolls sideways.
  const device = firstDay.getByRole("link", { name: `${origin}/device` });
  await expect(device).toHaveAttribute("href", "/device");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoSidewaysScroll(page);
    await expectTargets([device]);
  }
  await expectRings(page, [device]);
});

test("Ada, Acme's Admin with no Laptop profile, sees no Connect step (story 4)", async ({
  page,
  signIn,
}) => {
  await signIn(ADA, ACME);
  await page.goto("/me");

  // Your sessions loads with the page's read, so by then the first day, step or not, has too.
  await expect(page.getByRole("region", { name: "Your sessions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connect your laptop" })).toHaveCount(0);
  await expect(page.getByText(/^guard-local login /)).toHaveCount(0);
});
