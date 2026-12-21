// The detail card's Fix PR section (#224, story 6): a Guard Finding's Fix PR link, read from
// `GET /api/guard/findings/:id/fix-pr`, and "Open a Fix PR" for an Open, fixable Finding while the Team holds a write
// grant (`GET /api/github/write-grant`), which sends `POST /api/guard/findings/:id/fix-pr`. It renders DetailCard,
// Warden's server faked; what each call is read into is fix-pr.test.ts's, and the card's other parts are
// DetailCard.test.tsx's.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Finding, FixPrBody, Role } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayAndTimeWords } from "../src/date-words.ts";
import { DetailCard } from "../src/DetailCard.tsx";
import { callsTo, deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";
import { finding } from "./findings-fixture.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const ID = "3f9a1c2e-0000-4000-8000-000000000001";
const FIX_PR_PATH = `/api/guard/findings/${ID}/fix-pr`;
const GRANT_PATH = "/api/github/write-grant";
const ME = "user_me";

/** An Open Guard Finding whose Rule and Location get a Fix PR. */
const OPEN: Finding = finding(ID);

const FIX_PR: FixPrBody = {
  url: "https://github.com/acme/shop-web/pull/12",
  number: 12,
  branch: `warden/fix-${ID}`,
  opened_by: ME,
  opened_at: "2026-11-24T12:30:00.000Z",
};

const GRANTED = {
  installations: [
    { installation_id: 7, granted_by: "user_admin", granted_at: "2026-11-20T09:00:00.000Z" },
  ],
};

const clerkUsers = {
  byId: new Map([
    ["user_grace", { firstName: "Grace", lastName: "Hopper", identifier: "grace@acme.test" }],
  ]),
  complete: true,
};

/** The reads of an Open fixable Finding with no Fix PR yet, in a Team holding a write grant. */
const fixable = (fields: Partial<{ fix_pr: FixPrBody | null }> = {}): Routes => ({
  fixPr: () => json(200, { fixable: true, fix_pr: null, ...fields }),
  writeGrant: () => json(200, GRANTED),
});

/** The reads of an Open fixable Finding with no Fix PR, in a Team holding no write grant. */
const noGrant: Routes = {
  fixPr: () => json(200, { fixable: true, fix_pr: null }),
  writeGrant: () => json(200, { installations: [] }),
};

/** The read of a Finding whose Rule and Location get no Fix PR, with none. */
const notFixable: Routes = { fixPr: () => json(200, { fixable: false, fix_pr: null }) };

/** What an Accepted Finding holds beside its Status. */
const ACCEPTED_FIELDS: Partial<Finding> = {
  accepted_reason: "Patched next sprint",
  accepted_until: "2099-02-22T12:00:00Z",
};

/** An Open Guard Finding on a Device. */
const ON_DEVICE: Finding = finding(ID, { ...DEMO_OBSERVATIONS.disk });

/** An Open Guard Finding on an Agent session, with no session record, so the card asks for none. */
const ON_SESSION: Finding = finding(ID, {
  ...DEMO_OBSERVATIONS.printed,
  evidence: { summary: DEMO_OBSERVATIONS.printed.evidence.summary },
});

const calls = {
  onFindingChanged: vi.fn(),
  onFindingGone: vi.fn(),
  onProposalsChanged: vi.fn(),
  onSessionEnded: vi.fn(),
};

/** Renders the card for `focused`, as a person with `role` (null: not loaded yet), with the server's routes `routes`. */
function show(focused: Finding, routes: Routes, role: Role | null = "member") {
  for (const call of Object.values(calls)) call.mockReset();
  serve({ me: meIn(OPEN.team, "member", { userId: ME }), ...routes });
  const element = (shown: Finding) => (
    <DetailCard
      finding={shown}
      proposals={{ kind: "proposals", team: shown.team, proposals: [] }}
      clerkUsers={clerkUsers}
      role={role}
      userId={ME}
      getToken={() => Promise.resolve("session-token")}
      candidates={[]}
      productName={null}
      deviceName={null}
      onClear={() => {}}
      onRetryProposals={() => {}}
      onFindingChanged={calls.onFindingChanged}
      onFindingGone={calls.onFindingGone}
      onProposalsChanged={calls.onProposalsChanged}
      refreshMe={() => {}}
      onSessionEnded={calls.onSessionEnded}
    />
  );
  const { rerender } = render(element(focused));
  return {
    card: within(screen.getByRole("region", { name: focused.title })),
    update: (shown: Finding) => rerender(element(shown)),
  };
}

type Card = ReturnType<typeof show>["card"];

/** The card's Fix PR section, once it has shown. */
const section = async (card: Card) => within(await card.findByRole("region", { name: "Fix PR" }));

/** Lets every call the card makes go out, and every answer land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The card once its reads have answered (/api/me and the Fix PR read, and the write grants when asked). */
async function shownAfterReads(card: Card, reads: number) {
  await vi.waitFor(() =>
    expect(callsTo(FIX_PR_PATH).length + callsTo(GRANT_PATH).length).toBe(reads),
  );
  await settle();
  return card;
}

const openButton = (card: Card) => card.findByRole("button", { name: "Open a Fix PR" });

/** The muted line before the button while a Fix PR shows (#1539). */
const NEW_FIX_PR_LINE =
  "Only if this one was closed without merging. While it's open, Warden gives back the same PR.";

describe("the Fix PR section's button", () => {
  it.each<Role>(["member", "lead", "admin"])(
    "on an Open, fixable Finding with a grant, a %s sees Open a Fix PR (secondary) under the heading Fix PR",
    async (role) => {
      const { card } = show(OPEN, fixable(), role);
      const fixPr = await section(card);
      expect(fixPr.getByRole("heading", { level: 4, name: "Fix PR" })).toBeVisible();
      const button = await openButton(card);
      expect(button).toHaveClass("secondary");
      expect(fixPr.getByRole("button", { name: "Open a Fix PR" })).toBe(button);
    },
  );

  it.each<[string, Routes, number]>([
    ["fixable with a grant", fixable(), 2],
    ["fixable with no grant", noGrant, 2],
    ["not fixable", notFixable, 1],
  ])(
    "while the Role hasn't loaded, shows no button and no why-not line (%s)",
    async (_, routes, reads) => {
      const { card } = show(OPEN, routes, null);
      await shownAfterReads(card, reads);
      expect(card.queryByRole("button", { name: "Open a Fix PR" })).toBeNull();
      expect(card.queryByRole("region", { name: "Fix PR" })).toBeNull();
      expect(card.queryByText(/Fix PR/)).toBeNull();
    },
  );

  it.each<[Finding["status"], boolean]>([
    ["fixed", true],
    ["fixed", false],
  ])(
    "a %s Finding with no Fix PR (fixable: %s) still shows no section",
    async (status, isFixable) => {
      const shown = finding(ID, { status });
      const { card } = show(
        shown,
        { fixPr: () => json(200, { fixable: isFixable, fix_pr: null }) },
        "admin",
      );
      await shownAfterReads(card, 1);
      expect(card.queryByRole("button", { name: "Open a Fix PR" })).toBeNull();
      expect(card.queryByRole("region", { name: "Fix PR" })).toBeNull();
      expect(card.queryByText(/Fix PR/)).toBeNull();
    },
  );

  it("a Fixed Finding holding a Fix PR shows its link and no line", async () => {
    const { card } = show(finding(ID, { status: "fixed" }), fixable({ fix_pr: FIX_PR }), "admin");
    const fixPr = await section(card);
    expect(fixPr.getByRole("link", { name: "Fix PR #12" })).toBeVisible();
    expect(fixPr.queryByText(/reopen|Repo|Rule|Admin/i)).toBeNull();
  });

  it.each<[Finding["status"], Role, Partial<Finding>]>([
    ["accepted", "lead", ACCEPTED_FIELDS],
    ["accepted", "admin", ACCEPTED_FIELDS],
    ["false_positive", "lead", {}],
    ["false_positive", "admin", {}],
  ])(
    "a %s fixable Finding tells a %s to reopen it, muted under the Fix PR heading, with no button",
    async (status, role, fields) => {
      const { card } = show(finding(ID, { status, ...fields }), fixable(), role);
      const fixPr = await section(card);
      expect(fixPr.getByRole("heading", { level: 4, name: "Fix PR" })).toBeVisible();
      expect(await fixPr.findByText("Reopen it to get a Fix PR.")).toHaveClass("muted");
      expect(fixPr.queryByRole("button")).toBeNull();
    },
  );

  it.each<[Finding["status"], Partial<Finding>]>([
    ["accepted", ACCEPTED_FIELDS],
    ["false_positive", {}],
  ])(
    "a %s fixable Finding tells a Member a Lead or an Admin can reopen it",
    async (status, fields) => {
      const { card } = show(finding(ID, { status, ...fields }), fixable(), "member");
      const fixPr = await section(card);
      expect(
        await fixPr.findByText("A Lead or an Admin can reopen it to get a Fix PR."),
      ).toHaveClass("muted");
      expect(fixPr.queryByText("Reopen it to get a Fix PR.")).toBeNull();
      expect(fixPr.queryByRole("button")).toBeNull();
    },
  );

  it("an Accepted Finding holding a Fix PR still shows its link, and no button", async () => {
    const accepted = finding(ID, { status: "accepted", ...ACCEPTED_FIELDS });
    const { card } = show(accepted, fixable({ fix_pr: FIX_PR }), "lead");
    const fixPr = await section(card);
    const link = fixPr.getByRole("link", { name: "Fix PR #12" });
    expect(link).toHaveAttribute("href", FIX_PR.url);
    expect(fixPr.queryByRole("button")).toBeNull();
    // The reopen line sits under the link.
    const line = await fixPr.findByText("Reopen it to get a Fix PR.");
    expect(line).toHaveClass("muted");
    expect(link.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("with no write grant, an Admin gets the link Let Warden open Fix PRs on Setup to Setup's Grant write access, a 44px target, and no button", async () => {
    const { card } = show(OPEN, noGrant, "admin");
    const fixPr = await section(card);
    const link = await fixPr.findByRole("link", { name: "Let Warden open Fix PRs on Setup" });
    expect(link).toHaveAttribute("href", "/setup#setup-write");
    // .fix-pr-setup is a 44px target with the focus ring (styles.css), as the Fix PR's link is.
    expect(link).toHaveClass("fix-pr-setup");
    expect(fixPr.queryByText("An Admin can let Warden open Fix PRs.")).toBeNull();
    expect(fixPr.queryByRole("button")).toBeNull();
  });

  it.each<Role>(["lead", "member"])(
    "with no write grant, a %s's card says An Admin can let Warden open Fix PRs., muted, with no link and no button",
    async (role) => {
      const { card } = show(OPEN, noGrant, role);
      const fixPr = await section(card);
      expect(await fixPr.findByText("An Admin can let Warden open Fix PRs.")).toHaveClass("muted");
      expect(fixPr.queryByRole("link")).toBeNull();
      expect(fixPr.queryByRole("button")).toBeNull();
    },
  );

  it.each<Role>(["member", "lead", "admin"])(
    "a not-fixable Open Finding on a Repo shows a %s the Fix PR heading and that Warden doesn't open Fix PRs for this Rule yet",
    async (role) => {
      const { card } = show(OPEN, notFixable, role);
      const fixPr = await section(card);
      expect(fixPr.getByRole("heading", { level: 4, name: "Fix PR" })).toBeVisible();
      expect(await fixPr.findByText("Warden doesn't open Fix PRs for this Rule yet.")).toHaveClass(
        "muted",
      );
      expect(fixPr.queryByRole("button")).toBeNull();
    },
  );

  it.each<[string, Finding]>([
    ["a Device", ON_DEVICE],
    ["an Agent session", ON_SESSION],
  ])("a Guard Finding on %s says Warden opens Fix PRs only on a Repo", async (_, shown) => {
    const { card } = show(shown, notFixable, "admin");
    const fixPr = await section(card);
    expect(await fixPr.findByText("Warden opens Fix PRs only on a Repo.")).toHaveClass("muted");
    expect(fixPr.queryByText("Warden doesn't open Fix PRs for this Rule yet.")).toBeNull();
    expect(fixPr.queryByRole("button")).toBeNull();
  });

  // The server answers fixable for a Rule's file wherever it sits, so the Asset kind keeps the button off a Device.
  it.each<[string, Finding]>([
    ["a Device", ON_DEVICE],
    ["an Agent session", ON_SESSION],
  ])(
    "a fixable Open Guard Finding on %s, in a Team with a grant, shows only the Repo line, and asks no write grant",
    async (_, shown) => {
      const { card } = show(shown, fixable(), "admin");
      const fixPr = await section(card);
      expect(await fixPr.findByText("Warden opens Fix PRs only on a Repo.")).toBeVisible();
      expect(fixPr.queryByRole("button")).toBeNull();
      expect(callsTo(GRANT_PATH)).toHaveLength(0);
    },
  );

  it("an Accepted Guard Finding on a Device says Warden opens Fix PRs only on a Repo, not to reopen it", async () => {
    const accepted = { ...ON_DEVICE, status: "accepted" as const, ...ACCEPTED_FIELDS };
    const { card } = show(accepted, notFixable, "lead");
    const fixPr = await section(card);
    expect(await fixPr.findByText("Warden opens Fix PRs only on a Repo.")).toBeVisible();
    expect(fixPr.queryByText(/reopen/i)).toBeNull();
  });

  it("shows nothing while the reads are waiting", async () => {
    const late = deferred<Response>();
    const { card } = show(OPEN, { ...fixable(), fixPr: () => late.promise });
    await vi.waitFor(() => expect(callsTo(FIX_PR_PATH)).toHaveLength(1));
    expect(card.queryByRole("region", { name: "Fix PR" })).toBeNull();
    late.resolve(json(200, { fixable: true, fix_pr: null }));
    expect(await openButton(card)).toBeVisible();
  });
});

describe("the Fix PR section's link", () => {
  it("names the Fix PR by its number, opens it in a new tab, and says Opened by you and when", async () => {
    const { card } = show(OPEN, fixable({ fix_pr: FIX_PR }));
    const fixPr = await section(card);
    const link = fixPr.getByRole("link", { name: "Fix PR #12" });
    expect(link).toHaveAttribute("href", FIX_PR.url);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    const opened = fixPr.getByText(/^Opened by you/);
    expect(opened).toHaveClass("muted");
    expect(opened).toHaveTextContent(`Opened by you, ${dayAndTimeWords(FIX_PR.opened_at)}`);
  });

  // #1539: "Open a Fix PR" beside the PR it opened read as an invitation to open a second. The card can't tell an open
  // PR from one closed without merging, so the button stays, renamed, with a line saying when to press it.
  it.each<Role>(["member", "lead", "admin"])(
    "with a Fix PR shown, a %s sees a muted line saying when to press, then Open a new Fix PR, and no Open a Fix PR",
    async (role) => {
      const { card } = show(OPEN, fixable({ fix_pr: FIX_PR }), role);
      const fixPr = await section(card);
      const button = await fixPr.findByRole("button", { name: "Open a new Fix PR" });
      expect(button).toHaveClass("secondary");
      const line = fixPr.getByText(NEW_FIX_PR_LINE);
      expect(line).toHaveClass("muted");
      expect(button).toHaveAccessibleDescription(NEW_FIX_PR_LINE);
      // The line sits after who opened it, and before the button.
      const opened = fixPr.getByText(/^Opened by you/);
      expect(opened.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(line.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(fixPr.queryByRole("button", { name: "Open a Fix PR" })).toBeNull();
    },
  );

  it("with no Fix PR, the button reads Open a Fix PR and the line doesn't show", async () => {
    const { card } = show(OPEN, fixable());
    const button = await openButton(card);
    expect(button).not.toHaveAccessibleDescription();
    expect(card.queryByText(NEW_FIX_PR_LINE)).toBeNull();
    expect(card.queryByRole("button", { name: "Open a new Fix PR" })).toBeNull();
  });

  it("an Accepted Finding holding a Fix PR shows no line about a new one", async () => {
    const accepted = finding(ID, { status: "accepted", ...ACCEPTED_FIELDS });
    const { card } = show(accepted, fixable({ fix_pr: FIX_PR }), "lead");
    const fixPr = await section(card);
    await fixPr.findByText("Reopen it to get a Fix PR.");
    expect(fixPr.queryByText(NEW_FIX_PR_LINE)).toBeNull();
  });

  it("names someone else by their name in Clerk", async () => {
    const { card } = show(OPEN, fixable({ fix_pr: { ...FIX_PR, opened_by: "user_grace" } }));
    const fixPr = await section(card);
    expect(fixPr.getByText(/^Opened by/)).toHaveTextContent(/^Opened by Grace Hopper, /);
  });

  it("names someone no longer in the Team's people a former member (#1725)", async () => {
    const { card } = show(OPEN, fixable({ fix_pr: { ...FIX_PR, opened_by: "user_gone" } }));
    const fixPr = await section(card);
    expect(fixPr.getByText(/^Opened by/)).toHaveTextContent(/^Opened by a former member, /);
  });
});

describe("the Fix PR section's reads", () => {
  // A body that doesn't parse is read as not answering too, in fix-pr.test.ts: the section shows it as it shows a 500.
  it("a 500 shows Couldn't load the Fix PR. with Retry, busy while it runs; Retry asks again", async () => {
    const again = deferred<Response>();
    const answers = [() => json(500, { error: "boom" }), () => again.promise];
    const { card } = show(OPEN, { ...fixable(), fixPr: () => answers.shift()!() });
    const fixPr = await section(card);
    expect(await fixPr.findByText("Couldn't load the Fix PR.")).toHaveClass("muted");

    const retry = fixPr.getByRole("button", { name: "Retry the Fix PR" });
    expect(retry).toHaveTextContent(/^Retry$/);
    expect(retry).toHaveClass("secondary");
    act(() => retry.focus());
    await userEvent.keyboard("{Enter}");
    // #585: busy is aria-disabled, not disabled, so focus stays on Retry; a second press asks nothing more.
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toBeEnabled();
    expect(retry).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(retry);
    expect(callsTo(FIX_PR_PATH)).toHaveLength(2);

    again.resolve(json(200, { fixable: true, fix_pr: null }));
    expect(await openButton(card)).toBeVisible();
    expect(fixPr.queryByText("Couldn't load the Fix PR.")).toBeNull();
  });

  it("a write grants' read that fails shows Couldn't load the Fix PR. too", async () => {
    const { card } = show(OPEN, { ...fixable(), writeGrant: () => json(500, {}) });
    expect(await (await section(card)).findByText("Couldn't load the Fix PR.")).toBeVisible();
  });

  it("a 404 shows nothing", async () => {
    const { card } = show(OPEN, { fixPr: () => json(404, { error: "No such Finding" }) });
    await shownAfterReads(card, 1);
    expect(card.queryByRole("region", { name: "Fix PR" })).toBeNull();
  });

  it("a 429 from the Team check says to try again in 30 seconds, with Retry", async () => {
    const { card } = show(OPEN, { ...fixable(), me: () => json(429, {}, { "Retry-After": "30" }) });
    const fixPr = await section(card);
    expect(fixPr.getByText("Too many sign-in attempts. Try again in 30 seconds.")).toBeVisible();
    expect(fixPr.getByRole("button", { name: "Retry the Fix PR" })).toBeVisible();
  });

  it("a 401 ends the session", async () => {
    show(OPEN, { fixPr: () => json(401, { error: "signed out" }) });
    await vi.waitFor(() => expect(calls.onSessionEnded).toHaveBeenCalledOnce());
  });
});

// #737: an answer that takes Retry away would drop focus to <body>; it stays in the card.
describe("focus after the Fix PR section's Retry", () => {
  /** The card's region, which focus must stay in. */
  const cardRegion = () => screen.getByRole("region", { name: OPEN.title });
  const heading = () => screen.getByRole("heading", { level: 4, name: "Fix PR" });

  /**
   * The card on `focused` after a 500, its Retry reached and pressed from the keyboard, with Retry's ask answering
   * `again`.
   */
  async function retried(again: () => Response | Promise<Response>, focused: Finding = OPEN) {
    const answers = [() => json(500, { error: "boom" }), again];
    const shown = show(focused, { ...fixable(), fixPr: () => answers.shift()!() });
    const retry = await (
      await section(shown.card)
    ).findByRole("button", {
      name: "Retry the Fix PR",
    });
    act(() => retry.focus());
    await userEvent.keyboard("{Enter}");
    return { ...shown, retry };
  }

  it("a read that shows Open a Fix PR moves focus to the Fix PR heading, in the card", async () => {
    const { card } = await retried(() => json(200, { fixable: true, fix_pr: null }));
    await openButton(card);
    expect(card.queryByRole("button", { name: "Retry the Fix PR" })).toBeNull();
    expect(heading()).toHaveFocus();
    // It takes focus but stays out of the Tab order.
    expect(heading()).toHaveAttribute("tabindex", "-1");
    expect(cardRegion()).toContainElement(document.activeElement as HTMLElement);
  });

  it("a read that shows nothing (a Fixed Finding, not fixable) moves focus to the card's title", async () => {
    const fixed = finding(ID, { status: "fixed" });
    const { card } = await retried(() => json(200, { fixable: false, fix_pr: null }), fixed);
    await vi.waitFor(() => expect(card.queryByRole("region", { name: "Fix PR" })).toBeNull());
    expect(card.getByRole("heading", { level: 3, name: fixed.title })).toHaveFocus();
    expect(cardRegion()).toContainElement(document.activeElement as HTMLElement);
  });

  it("a read that shows a why-not line (an Open Finding, not fixable) moves focus to the Fix PR heading", async () => {
    const { card } = await retried(() => json(200, { fixable: false, fix_pr: null }));
    await card.findByText("Warden doesn't open Fix PRs for this Rule yet.");
    expect(card.queryByRole("button", { name: "Retry the Fix PR" })).toBeNull();
    expect(heading()).toHaveFocus();
    expect(cardRegion()).toContainElement(document.activeElement as HTMLElement);
  });
});

describe("opening a Fix PR", () => {
  it("a 201 shows Fix PR #12 opened. with focus on it, and the link from the answer", async () => {
    const { card } = show(OPEN, { ...fixable(), openFixPr: () => json(201, FIX_PR) });
    await userEvent.click(await openButton(card));
    const fixPr = await section(card);
    const line = await fixPr.findByText("Fix PR #12 opened.");
    expect(line).toHaveClass("card-line");
    expect(line).toHaveAttribute("role", "status");
    expect(line).toHaveFocus();
    expect(fixPr.getByRole("link", { name: "Fix PR #12" })).toHaveAttribute("href", FIX_PR.url);
    // #1539: the PR it opened now shows, so the button is renamed, with its line.
    expect(fixPr.getByText(NEW_FIX_PR_LINE)).toHaveClass("muted");
    expect(fixPr.getByRole("button", { name: "Open a new Fix PR" })).toBeVisible();
    expect(fixPr.queryByRole("button", { name: "Open a Fix PR" })).toBeNull();
  });

  it("a 200 shows Fix PR #12 is still open.", async () => {
    const { card } = show(OPEN, { ...fixable(), openFixPr: () => json(200, FIX_PR) });
    await userEvent.click(await openButton(card));
    expect(await card.findByText("Fix PR #12 is still open.")).toHaveFocus();
    expect(card.getByRole("link", { name: "Fix PR #12" })).toBeVisible();
  });

  // #585: busy is aria-disabled, not disabled, so focus stays on the button (a real browser drops it from a disabled
  // one to <body>, which e2e/fix-pr.spec.ts shows; jsdom doesn't).
  it("while the POST runs, the button keeps focus, reads as busy (aria-disabled), and a second Enter or click sends nothing", async () => {
    const held = deferred<Response>();
    const { card } = show(OPEN, { ...fixable(), openFixPr: () => held.promise });
    const button = await openButton(card);
    act(() => button.focus());
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(button).toHaveAttribute("aria-busy", "true"));
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toBeEnabled();
    expect(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(button);
    const posts = () => callsTo(FIX_PR_PATH).filter(([, init]) => init?.method === "POST");
    expect(posts()).toHaveLength(1);

    held.resolve(json(201, FIX_PR));
    await card.findByText("Fix PR #12 opened.");
    expect(button).not.toBeDisabled();
    expect(posts()).toHaveLength(1);
  });

  it("a 409 shows the server's words in an alert, asks both reads again and says the Finding changed; a grant gone hides the button", async () => {
    const grants = [() => json(200, GRANTED), () => json(200, { installations: [] })];
    const words =
      "The write app was uninstalled from GitHub; grant write access again on Setup to open Fix PRs";
    const { card } = show(OPEN, {
      fixPr: () => json(200, { fixable: true, fix_pr: null }),
      writeGrant: () => grants.shift()!(),
      openFixPr: () => json(409, { error: words }),
    });
    await userEvent.click(await openButton(card));
    const fixPr = await section(card);
    const line = await fixPr.findByRole("alert");
    expect(line).toHaveTextContent(`${words}.`);
    expect(line).toHaveClass("card-line", "refused");
    expect(calls.onFindingChanged).toHaveBeenCalledOnce();

    const grantLine = await fixPr.findByText("An Admin can let Warden open Fix PRs.");
    expect(grantLine).toBeVisible();
    // The refusal sits under the why-not line.
    expect(grantLine.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fixPr.queryByRole("button", { name: "Open a Fix PR" })).toBeNull();
    expect(callsTo(FIX_PR_PATH).filter(([, init]) => init?.method !== "POST")).toHaveLength(2);
    expect(callsTo(GRANT_PATH)).toHaveLength(2);
    // The button it was pressed on went: focus goes to the refusal, not to the page.
    expect(line).toHaveFocus();
  });

  it.each<[string, () => Response, string]>([
    // A 502 and a 503 are read as a 400 is, in fix-pr.test.ts.
    ["a 400", () => json(400, { error: "No Fix PR for this Rule" }), "No Fix PR for this Rule."],
    ["a 400 with no words", () => new Response(null, { status: 400 }), "Warden refused this."],
    [
      "a 429 with Retry-After 30",
      () => json(429, { error: "slow down" }, { "Retry-After": "30" }),
      "Too many Fix PRs. Try again in 30 seconds.",
    ],
  ])("%s shows its refusal line", async (_, answer, words) => {
    const { card } = show(OPEN, { ...fixable(), openFixPr: answer });
    await userEvent.click(await openButton(card));
    const line = await (await section(card)).findByRole("alert");
    expect(line).toHaveTextContent(new RegExp(`^${words.replace(/[.?]/g, "\\$&")}$`));
    expect(calls.onFindingChanged).not.toHaveBeenCalled();
  });

  it("a 404 says the Finding is no longer in the Team, and the page asks again", async () => {
    const { card } = show(OPEN, {
      ...fixable(),
      openFixPr: () => json(404, { error: "No such Finding" }),
    });
    await userEvent.click(await openButton(card));
    expect(await card.findByRole("alert")).toHaveTextContent(
      "This Finding is no longer in your Team.",
    );
    expect(calls.onFindingGone).toHaveBeenCalledOnce();
  });

  it("no answer to the POST says a Fix PR may have been opened, and asks the Fix PR read again", async () => {
    const { card } = show(OPEN, {
      ...fixable(),
      openFixPr: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await userEvent.click(await openButton(card));
    const alert = await card.findByRole("alert");
    expect(alert.textContent).toBe(
      "Warden's server didn't answer, so a Fix PR may have been opened. Warden looked again: if it was, it shows here.",
    );
    await vi.waitFor(() =>
      expect(callsTo(FIX_PR_PATH).filter(([, init]) => init?.method !== "POST")).toHaveLength(2),
    );
  });

  it("a 401 ends the session", async () => {
    const { card } = show(OPEN, {
      ...fixable(),
      openFixPr: () => json(401, { error: "signed out" }),
    });
    await userEvent.click(await openButton(card));
    await vi.waitFor(() => expect(calls.onSessionEnded).toHaveBeenCalledOnce());
  });

  // That no POST is sent is fix-pr.test.ts's (openFixPrInTeam); here, what the section says.
  it("when /api/me names another Team before the POST, says the server isn't answering", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let team = OPEN.team;
      const { card } = show(OPEN, {
        ...fixable(),
        me: () => meIn(team, "member", { userId: ME })(),
        openFixPr: () => json(201, FIX_PR),
      });
      const button = await openButton(card);
      team = "org_left";
      button.click();
      await vi.runAllTimersAsync();
      expect(await card.findByRole("alert")).toHaveTextContent(
        /^Warden's server isn't answering\. Try again\.$/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, () => Response, string]>([
    [
      "a Team not opened",
      () => json(409, { error: "not opened" }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a 429",
      () => json(429, {}, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
  ])("the Team check's %s before the POST says so", async (_, me, words) => {
    const answers = [meIn(OPEN.team, "member", { userId: ME }), me];
    const { card } = show(OPEN, {
      ...fixable(),
      me: () => answers.shift()!(),
      openFixPr: () => json(201, FIX_PR),
    });
    await userEvent.click(await openButton(card));
    expect(await card.findByRole("alert")).toHaveTextContent(words);
  });

  it("the section's line doesn't take the card's own: after a refused Fix PR, a decision's Done line takes focus", async () => {
    const { card } = show(
      OPEN,
      {
        ...fixable(),
        openFixPr: () => json(400, { error: "No Fix PR for this Rule" }),
        findingAction: () => json(200, { ...OPEN, status: "false_positive" }),
      },
      "lead",
    );
    await userEvent.click(await openButton(card));
    await card.findByRole("alert");

    await userEvent.click(card.getByRole("button", { name: "Mark False positive" }));
    await userEvent.type(card.getByRole("textbox", { name: "Reason" }), "A test fixture");
    await userEvent.click(card.getByRole("button", { name: "Mark False positive" }));
    expect(await card.findByText("Marked a False positive.")).toHaveFocus();
  });
});
