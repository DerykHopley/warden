// The People page: the Team's people with names from Clerk, and the Admin's Role picker with each answer it can get.
// Most cases render PeoplePage alone with spy props; the app-level cases cover what crosses into the shell.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NO_SUCH_LAPTOP_PROFILE, type Role } from "@warden/contracts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { dayWords } from "../src/date-words.ts";
import { PeoplePage } from "../src/People.tsx";
import {
  authorizations,
  callsTo,
  deferred,
  fetchMock,
  json,
  meIn,
  noContent,
  serve,
  TEAM_NOT_CREATED,
  type Routes,
} from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

const joinedAt = "2026-11-20T09:00:00.000Z";
/** When Grace linked her laptop, in the tests that give her a link. */
const linkedAt = "2026-11-25T09:00:00.000Z";
// Oldest first, as the server sends them. user_1 is the person signed in.
const members = (roles: Partial<Record<string, Role>> = {}) => ({
  members: [
    { userId: "user_1", role: roles.user_1 ?? "admin", joinedAt },
    { userId: "user_2", role: roles.user_2 ?? "member", joinedAt },
    { userId: "user_3", role: roles.user_3 ?? "member", joinedAt },
  ],
});

/** A Clerk Organization membership, as `clerk.memberships` holds one. */
const aMembership = (userId: string, firstName: string, lastName: string, identifier: string) => ({
  publicUserData: { userId, firstName, lastName, identifier },
});

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = "sess_1";
  clerk.auth.orgId = "org_a";
  clerk.orgNames = { org_a: "Acme" };
  // user_1 has a name in Clerk, user_2 only an email, user_3 no Clerk membership at all.
  clerk.memberships = [
    {
      publicUserData: {
        userId: "user_1",
        firstName: "Ada",
        lastName: "Lovelace",
        identifier: "ada@example.com",
      },
    },
    {
      publicUserData: {
        userId: "user_2",
        firstName: null,
        lastName: null,
        identifier: "grace@example.com",
      },
    },
  ];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** Picks `label` in a Role picker, and presses Change Role when the pick asks first: to or from Admin (#1537). */
async function pickRole(select: HTMLElement, label: string) {
  await userEvent.selectOptions(select, label);
  const confirm = screen.queryByRole("group", { name: /^Make / });
  if (confirm !== null) {
    await userEvent.click(within(confirm).getByRole("button", { name: "Change Role" }));
  }
}

const row = (name: string) => {
  const tr = screen.getByText(name).closest("tr");
  if (tr === null) throw new Error(`${name} isn't in a table row`);
  return within(tr);
};

/**
 * Renders PeoplePage alone as `role` in org_a, with the members list, /api/me (in org_a), no pending invitations, no
 * laptop links and no Laptop profiles answered unless `routes` says otherwise. With `roleOnRefresh`, `refreshMe` renders the page again as that Role, as
 * the app does once the server answers: later, never inside the render or effect that asked.
 */
function renderPeople(role: Role, routes: Routes = {}, roleOnRefresh?: Role) {
  serve({
    members: () => json(200, members({ user_1: role })),
    me: meIn("org_a", role),
    invitations: () => json(200, { invitations: [] }),
    pseudonymLinks: () => json(200, { links: [], claims: [] }),
    laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
    devices: () => json(200, { devices: [] }),
    ...routes,
  });
  const me = { userId: "user_1", team: "org_a", role, level: "quick" as const, firstVisit: false };
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me,
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(() => {
      if (roleOnRefresh !== undefined) {
        setTimeout(() => rerender(<PeoplePage {...props} me={{ ...me, role: roleOnRefresh }} />));
      }
    }),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  const { rerender } = render(<PeoplePage {...props} />);
  return {
    ...props,
    /** Renders the page again as `role`, as the app does once the header's Role changes. */
    showAs: (role: Role) => rerender(<PeoplePage {...props} me={{ ...me, role }} />),
    /** Renders the page again in `team`, as the app does once the Team switcher changes it. */
    showInTeam: (team: string) => rerender(<PeoplePage {...props} me={{ ...me, team }} />),
  };
}

/** As renderPeople, once the table shows; then Grace's Role select. */
async function openGracePicker(routes: Routes) {
  const props = renderPeople("admin", routes);
  await screen.findByRole("table");
  return { props, select: screen.getByRole("combobox", { name: "Role for grace@example.com" }) };
}

const failsWith = (status: number, error: string) => () => json(status, { error });

/** A call that ends with no answer at all. */
const noAnswer = () => Promise.reject(new TypeError("Failed to fetch"));

const REFRESH_FAILED = "Couldn't refresh the Team's people.";
const RETRY_PEOPLE = "Retry loading the Team's people";

/** The wrapper that gives every refused read's line above the People table its gap above the table (#702). */
const ABOVE_TABLE = "refused-above-table";

/**
 * A read of the people again after a write got no answer (#647): the table keeps the last list, with a line and its
 * own Retry above it, in the wrapper that spaces them from the table (#702), and the first load's "isn't answering"
 * never shows.
 */
async function expectTableKeptAfterFailedRefresh() {
  const failed = await screen.findByText(REFRESH_FAILED);
  const table = screen.getByRole("table", { name: "In the Team" });
  expect(failed.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(table).getByText("grace@example.com")).toBeInTheDocument();
  const retry = screen.getByRole("button", { name: RETRY_PEOPLE });
  expect(retry.parentElement).toHaveClass(ABOVE_TABLE);
  expect(failed.parentElement).toBe(retry.parentElement);
  expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
}

describe("PeoplePage", () => {
  it("lists each person with their name from Clerk, else their email, else their user id", async () => {
    renderPeople("member");
    await screen.findByRole("table");

    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0]?.textContent)).toEqual([
      "Ada Lovelace",
      "grace@example.com",
      "user_3",
    ]);
    expect(screen.getByText("user_3").tagName).toBe("CODE");
    expect(callsTo("/api/team/members")[0]?.[1]).toEqual({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });
  });

  it("shows 'left the Team' beside the name of a person marked left, and nobody else's (story 4)", async () => {
    // The kept last Admin has left the Clerk Organization, so Clerk has no name for them: their user id shows.
    renderPeople("member", {
      members: () =>
        json(200, {
          members: [
            { userId: "user_3", role: "admin", joinedAt, left: true },
            { userId: "user_1", role: "member", joinedAt },
          ],
        }),
    });
    await screen.findByRole("table");

    const nameCells = within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1)
      .map((r) => within(r).getAllByRole("cell")[0]);
    expect(nameCells.map((cell) => cell?.textContent)).toEqual([
      "user_3 left the Team",
      "Ada Lovelace",
    ]);
    expect(screen.getByText("user_3").tagName).toBe("CODE");
  });

  it("lists each person in the Clerk Organization with no Role yet under the table, as the table names them, with no Role picker (#634)", async () => {
    // user_4 is named in Clerk; user_5 has no Clerk membership the page can read, so their user id shows.
    clerk.memberships.push(aMembership("user_4", "Lin", "Chen", "lin@example.com"));
    renderPeople("admin", {
      members: () =>
        json(200, { ...members(), notOpened: [{ userId: "user_4" }, { userId: "user_5" }] }),
    });
    const table = await screen.findByRole("table", { name: "In the Team" });

    const notOpened = screen.getByRole("list", { name: "Hasn't opened Warden yet" });
    expect(
      within(notOpened)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Lin Chen", "user_5"]);
    expect(within(notOpened).getByText("user_5").tagName).toBe("CODE");
    // Only the list carries the heading's name: a section named too would be read out twice.
    expect(screen.getAllByLabelText("Hasn't opened Warden yet")).toEqual([notOpened]);
    expect(
      table.compareDocumentPosition(notOpened) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // On an Admin's page the table's people have pickers, but for the only Admin (#970); these have none, and aren't
    // in the table.
    expect(screen.getAllByRole("combobox", { name: /^Role for / })).toHaveLength(2);
    expect(within(table).queryByText("Lin Chen")).not.toBeInTheDocument();
    expect(within(notOpened).queryByRole("combobox")).not.toBeInTheDocument();
  });

  describe("in a Clerk Organization past one page of memberships (#648)", () => {
    // 150 people, two of Clerk's pages: user_150 is on the second.
    beforeEach(() => {
      clerk.memberships = Array.from({ length: 150 }, (_, i) =>
        aMembership(`user_${i + 1}`, "Person", String(i + 1), `person${i + 1}@example.com`),
      );
    });
    const withUser150 = () => json(200, { ...members(), notOpened: [{ userId: "user_150" }] });

    it("names a person on Clerk's second page", async () => {
      renderPeople("admin", { members: withUser150 });
      const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });

      expect(await within(notOpened).findByText("Person 150")).toBeInTheDocument();
      expect(row("Person 2").getByRole("combobox")).toBeInTheDocument();
      expect(clerk.membershipPagesAsked).toEqual([1, 2]);
    });

    it("when the second page fails, keeps the first page's names and shows the rest by user id", async () => {
      clerk.failingMembershipPages = new Set([2]);
      renderPeople("admin", { members: withUser150 });
      const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });
      await vi.waitFor(() => expect(clerk.membershipPagesAsked).toEqual([1, 2]));
      // Let the failed read land and the page render after it, so an ask made then would be counted below.
      await act(() => new Promise((done) => setTimeout(done)));

      expect(within(notOpened).getByText("user_150")).toBeInTheDocument();
      expect(row("Person 2").getByRole("combobox")).toBeInTheDocument();
      // A failed page isn't asked for again until the people are read again.
      expect(clerk.membershipPagesAsked).toEqual([1, 2]);
    });
  });

  it("shows no not-opened list when everyone in the Clerk Organization has opened Warden (#634)", async () => {
    renderPeople("admin", { members: () => json(200, { ...members(), notOpened: [] }) });
    await screen.findByRole("table", { name: "In the Team" });
    expect(
      screen.queryByRole("list", { name: "Hasn't opened Warden yet" }),
    ).not.toBeInTheDocument();
  });

  it.each<[Role, string]>([
    ["member", "Member"],
    ["lead", "Lead"],
  ])("shows a %s every Role as text, with no picker", async (role, word) => {
    renderPeople(role);
    await screen.findByRole("table");

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(row("Ada Lovelace").getByText(word)).toBeInTheDocument();
    expect(row("grace@example.com").getByText("Member")).toBeInTheDocument();
  });

  describe("the Team's only Admin (#970)", () => {
    const listOf =
      (...people: { userId: string; role: Role; left?: boolean }[]) =>
      () =>
        json(200, { members: people.map((person) => ({ ...person, joinedAt })) });

    it("on an Admin's page with one person, an Admin, shows 'Admin' and no Role picker", async () => {
      renderPeople("admin", { members: listOf({ userId: "user_1", role: "admin" }) });
      await screen.findByRole("table");

      expect(screen.queryByRole("combobox", { name: /^Role for / })).not.toBeInTheDocument();
      expect(row("Ada Lovelace").getByText("Admin")).toBeInTheDocument();
    });

    it("on an Admin's page with one Admin and one Member, only the Member's row has a picker", async () => {
      renderPeople("admin", {
        members: listOf({ userId: "user_1", role: "admin" }, { userId: "user_2", role: "member" }),
      });
      await screen.findByRole("table");

      expect(row("Ada Lovelace").queryByRole("combobox")).not.toBeInTheDocument();
      expect(row("Ada Lovelace").getByText("Admin")).toBeInTheDocument();
      expect(row("grace@example.com").getByRole("combobox")).toHaveValue("member");
    });

    it.each([
      ["two Admins", { userId: "user_2", role: "admin" as const }, "grace@example.com"],
      // The kept last Admin who left the Clerk Organization counts: the server drops them once another is made.
      [
        "an Admin and a kept Admin who left",
        { userId: "user_3", role: "admin" as const, left: true },
        "user_3",
      ],
    ])("with %s, both rows have pickers", async (_, other, otherName) => {
      renderPeople("admin", { members: listOf({ userId: "user_1", role: "admin" }, other) });
      await screen.findByRole("table");

      expect(row("Ada Lovelace").getByRole("combobox")).toHaveValue("admin");
      expect(row(otherName).getByRole("combobox")).toHaveValue("admin");
    });

    it("once the Member's row is changed to Admin, both Admin rows show pickers without a reload", async () => {
      renderPeople("admin", {
        members: listOf({ userId: "user_1", role: "admin" }, { userId: "user_2", role: "member" }),
        changeRole: () => json(200, { userId: "user_2", role: "admin", joinedAt }),
      });
      await screen.findByRole("table");
      expect(row("Ada Lovelace").queryByRole("combobox")).not.toBeInTheDocument();

      await pickRole(row("grace@example.com").getByRole("combobox"), "Admin");

      expect(await row("Ada Lovelace").findByRole("combobox")).toHaveValue("admin");
      expect(row("grace@example.com").getByRole("combobox")).toHaveValue("admin");
      expect(callsTo("/api/team/members")).toHaveLength(1);
    });
  });

  it("lets an Admin give someone a Role, busy (aria-disabled) and focused while the change runs, a second pick sending nothing (#689)", async () => {
    const answer = deferred<Response>();
    const { props, select } = await openGracePicker({ changeRole: () => answer.promise });
    // Grace's and user_3's: Ada, the only Admin, has none (#970).
    expect(within(screen.getByRole("table")).getAllByRole("combobox")).toHaveLength(2);
    await userEvent.selectOptions(select, "Lead");

    const [url, init] = callsTo("/api/team/members/user_2/role")[0] ?? [];
    expect(url).toBe("/api/team/members/user_2/role");
    expect(init).toMatchObject({
      method: "PUT",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({ role: "lead" });
    // #689, as #585: busy is aria-disabled, not disabled, so focus stays on the picker; a pick while it runs is dropped.
    expect(select).toHaveAttribute("aria-busy", "true");
    expect(select).toHaveAttribute("aria-disabled", "true");
    expect(select).toBeEnabled();
    expect(document.activeElement).toBe(select);
    await userEvent.selectOptions(select, "Admin");
    expect(callsTo("/api/team/members/user_2/role")).toHaveLength(1);
    expect(select).toHaveValue("lead");

    answer.resolve(json(200, { userId: "user_2", role: "lead", joinedAt }));
    await vi.waitFor(() => expect(select).not.toHaveAttribute("aria-busy", "true"));
    expect(select).not.toHaveAttribute("aria-disabled");
    expect(select).toHaveValue("lead");
    // Someone else's Role changed, so the Admin's own answer isn't asked for again.
    expect(props.refreshMe).not.toHaveBeenCalled();
  });

  it("on a 502, keeps the old Role and says Clerk couldn't be reached", async () => {
    const { select } = await openGracePicker({
      changeRole: failsWith(502, "Clerk didn't take the change; nothing changed"),
    });
    await pickRole(select, "Admin");

    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "Clerk couldn't be reached, so nothing changed. Try again.",
    );
    expect(select).toHaveValue("member");
    expect(select).not.toHaveAttribute("aria-disabled");

    // The Role the person already has is still sent, and its 502 still said.
    await userEvent.selectOptions(select, "Member");
    await vi.waitFor(() => expect(callsTo("/api/team/members/user_2/role")).toHaveLength(2));
    expect(JSON.parse(String(callsTo("/api/team/members/user_2/role")[1]?.[1]?.body))).toEqual({
      role: "member",
    });
    await vi.waitFor(() => expect(select).not.toHaveAttribute("aria-disabled"));
    expect(row("grace@example.com").getByRole("alert")).toHaveTextContent(
      "Clerk couldn't be reached, so nothing changed. Try again.",
    );
    expect(select).toHaveValue("member");
  });

  it("on a 409, keeps the old Role and says a Team needs an Admin; the next change clears it", async () => {
    const answers = [
      json(409, { error: "A Team needs at least one Admin" }),
      json(200, { userId: "user_2", role: "lead", joinedAt }),
    ];
    const { select } = await openGracePicker({ changeRole: () => answers.shift()! });

    await pickRole(select, "Admin");
    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "A Team needs at least one Admin.",
    );
    expect(select).toHaveValue("member");

    await userEvent.selectOptions(select, "Lead");
    await vi.waitFor(() => expect(select).toHaveValue("lead"));
    expect(row("grace@example.com").queryByRole("alert")).not.toBeInTheDocument();
  });

  it("on a 409 last_admin, asks again for the list, so an Admin the server dropped as departed goes (#612)", async () => {
    // Grace, an Admin, has left the Clerk Organization: the change drops her, then refuses Ada's own demotion.
    const lists = [
      members({ user_2: "admin" }),
      { members: members().members.filter((m) => m.userId !== "user_2") },
    ];
    renderPeople("admin", {
      members: () => json(200, lists.shift() ?? lists[0]),
      changeRole: () => json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
    });
    await screen.findByRole("table");
    const select = screen.getByRole("combobox", { name: "Role for Ada Lovelace" });
    await pickRole(select, "Lead");

    await vi.waitFor(() => expect(screen.queryByText("grace@example.com")).not.toBeInTheDocument());
    expect(callsTo("/api/team/members")).toHaveLength(2);
    expect(row("Ada Lovelace").getByRole("alert")).toHaveTextContent(
      "A Team needs at least one Admin.",
    );
    // Ada is now the only Admin: her Role shows as its word, the refusal still under it (#970).
    expect(row("Ada Lovelace").queryByRole("combobox")).not.toBeInTheDocument();
    expect(row("Ada Lovelace").getByRole("cell", { name: /^Admin/ })).toBeInTheDocument();
  });

  it.each<Role>(["member", "lead", "admin"])(
    "on a %s's page, heads the table with the h2 'In the Team', which names it (#1537)",
    async (role) => {
      renderPeople(role);
      const table = await screen.findByRole("table", { name: "In the Team" });

      const heading = screen.getByRole("heading", { level: 2, name: "In the Team" });
      expect(
        heading.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(table).toHaveAttribute("aria-labelledby", heading.id);
      expect(table).not.toHaveAttribute("aria-label");
    },
  );

  it("puts the refused laptop links' and Laptop profiles' lines under the h2 'In the Team', above its table (#1537)", async () => {
    renderPeople("admin", { pseudonymLinks: noAnswer, laptopProfiles: noAnswer });
    const links = await screen.findByText("Couldn't load the laptop links.");
    const profiles = await screen.findByText("Couldn't load the Laptop profiles.");

    const heading = screen.getByRole("heading", { level: 2, name: "In the Team" });
    const table = screen.getByRole("table", { name: "In the Team" });
    for (const line of [links, profiles]) {
      expect(heading.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(line.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  describe("a Role change to or from Admin asks first (#1537)", () => {
    const roleCalls = () => callsTo("/api/team/members/user_2/role");

    /** Grace, a Lead (or `graceRole`), in an Admin's table; her picker, and the confirm once it opens. */
    async function openLeadPicker(routes: Routes = {}, graceRole: Role = "lead") {
      const opened = await openGracePicker({
        members: () => json(200, members({ user_2: graceRole })),
        changeRole: () => json(200, { userId: "user_2", role: "admin", joinedAt }),
        ...routes,
      });
      return { ...opened, confirm: () => screen.queryByRole("group", { name: /^Make / }) };
    }

    it("picking Admin for a Lead asks 'Make <name> an Admin?' with Change Role and Cancel, and sends nothing until Change Role", async () => {
      const { select, confirm } = await openLeadPicker();

      await userEvent.selectOptions(select, "Admin");

      const group = confirm();
      expect(group).not.toBeNull();
      expect(within(group!).getByText("Make grace@example.com an Admin?")).toBeInTheDocument();
      // Under the picker, in Grace's row.
      expect(row("grace@example.com").getByRole("group")).toBe(group);
      expect(
        select.compareDocumentPosition(group!) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      const changeRole = within(group!).getByRole("button", { name: "Change Role" });
      const cancel = within(group!).getByRole("button", { name: "Cancel" });
      expect(changeRole).toHaveClass("primary");
      expect(cancel).toHaveClass("secondary");
      expect(group).toHaveClass("delete-confirm");
      // It opens on Cancel, the safe choice, as Delete's and the hook's confirms do.
      expect(document.activeElement).toBe(cancel);
      // The picker shows the pick while it asks.
      expect(select).toHaveValue("admin");
      expect(roleCalls()).toHaveLength(0);

      await userEvent.click(changeRole);

      await vi.waitFor(() => expect(roleCalls()).toHaveLength(1));
      expect(JSON.parse(String(roleCalls()[0]?.[1]?.body))).toEqual({ role: "admin" });
      expect(confirm()).toBeNull();
      await vi.waitFor(() => expect(select).not.toHaveAttribute("aria-busy", "true"));
      expect(select).toHaveValue("admin");
      expect(roleCalls()).toHaveLength(1);
    });

    it("Change Role leaves focus on the picker, busy until the answer, then the row shows the refusal line as today", async () => {
      const answer = deferred<Response>();
      const { select, confirm } = await openLeadPicker({ changeRole: () => answer.promise });
      await userEvent.selectOptions(select, "Admin");

      await userEvent.click(within(confirm()!).getByRole("button", { name: "Change Role" }));

      expect(document.activeElement).toBe(select);
      expect(select).toHaveAttribute("aria-busy", "true");
      expect(select).toHaveValue("admin");
      answer.resolve(json(502, { error: "Clerk didn't take the change; nothing changed" }));
      expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
        "Clerk couldn't be reached, so nothing changed. Try again.",
      );
      expect(select).toHaveValue("lead");
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        "Cancel",
        () =>
          userEvent.click(
            within(screen.getByRole("group")).getByRole("button", { name: "Cancel" }),
          ),
      ],
      ["Esc", () => userEvent.keyboard("{Escape}")],
    ])(
      "%s puts the picker back on Lead, sends nothing, and leaves focus on the picker",
      async (_, dismiss) => {
        const { select, confirm } = await openLeadPicker();
        await userEvent.selectOptions(select, "Admin");
        expect(confirm()).not.toBeNull();

        await dismiss();

        expect(confirm()).toBeNull();
        expect(select).toHaveValue("lead");
        expect(document.activeElement).toBe(select);
        expect(roleCalls()).toHaveLength(0);
      },
    );

    it("picking Lead for an Admin asks 'Make <name> a Lead?' first", async () => {
      const { select, confirm } = await openLeadPicker(
        { changeRole: () => json(200, { userId: "user_2", role: "lead", joinedAt }) },
        "admin",
      );

      await userEvent.selectOptions(select, "Lead");

      expect(within(confirm()!).getByText("Make grace@example.com a Lead?")).toBeInTheDocument();
      expect(roleCalls()).toHaveLength(0);
      await userEvent.click(within(confirm()!).getByRole("button", { name: "Change Role" }));
      await vi.waitFor(() => expect(roleCalls()).toHaveLength(1));
      expect(JSON.parse(String(roleCalls()[0]?.[1]?.body))).toEqual({ role: "lead" });
    });

    it("picking Member for an Admin asks 'Make <name> a Member?' first", async () => {
      const { select, confirm } = await openLeadPicker({}, "admin");

      await userEvent.selectOptions(select, "Member");

      expect(within(confirm()!).getByText("Make grace@example.com a Member?")).toBeInTheDocument();
      expect(roleCalls()).toHaveLength(0);
    });

    it("picking Member for a Lead sends at once, with no confirm", async () => {
      const { select, confirm } = await openLeadPicker({
        changeRole: () => json(200, { userId: "user_2", role: "member", joinedAt }),
      });

      await userEvent.selectOptions(select, "Member");

      expect(confirm()).toBeNull();
      await vi.waitFor(() => expect(roleCalls()).toHaveLength(1));
      expect(JSON.parse(String(roleCalls()[0]?.[1]?.body))).toEqual({ role: "member" });
    });

    it("a Role change of the person signed in closes the confirm, sending nothing", async () => {
      const { props, select, confirm } = await openLeadPicker();
      await userEvent.selectOptions(select, "Admin");
      expect(confirm()).not.toBeNull();

      act(() => props.showAs("lead"));
      // A Lead's page has no pickers; back as Admin, the row asks nothing.
      act(() => props.showAs("admin"));

      expect(confirm()).toBeNull();
      expect(screen.getByRole("combobox", { name: "Role for grace@example.com" })).toHaveValue(
        "lead",
      );
      expect(roleCalls()).toHaveLength(0);
    });

    it("names a person with no Clerk name by their user id, as code, as the table does", async () => {
      const { confirm } = await openLeadPicker();
      const userThree = screen.getByRole("combobox", { name: "Role for user_3" });

      await userEvent.selectOptions(userThree, "Admin");

      const group = confirm();
      expect(group).toHaveAccessibleName("Make user_3 an Admin?");
      expect(within(group!).getByText("user_3").tagName).toBe("CODE");
    });

    it("closed by the signed-in person's Role change, hands focus from Cancel to the row's Role word, not <body>", async () => {
      const { props, select, confirm } = await openLeadPicker();
      await userEvent.selectOptions(select, "Admin");
      expect(document.activeElement).toBe(
        within(confirm()!).getByRole("button", { name: "Cancel" }),
      );

      act(() => props.showAs("lead"));

      expect(confirm()).toBeNull();
      const roleWord = row("grace@example.com").getByText("Lead", { selector: ".role-word" });
      expect(document.activeElement).toBe(roleWord);
    });

    it("closed by a fresh read that changes the person's Role, hands focus from Cancel to the picker, not <body>", async () => {
      // user_3's refused change asks for the people again; that read lands while Grace's confirm is open.
      const fresh = deferred<Response>();
      let reads = 0;
      const { select, confirm } = await openLeadPicker({
        members: () => (reads++ === 0 ? json(200, members({ user_2: "lead" })) : fresh.promise),
        changeRole: () =>
          json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
      });
      await userEvent.selectOptions(
        screen.getByRole("combobox", { name: "Role for user_3" }),
        "Lead",
      );
      await vi.waitFor(() => expect(callsTo("/api/team/members")).toHaveLength(2));
      await userEvent.selectOptions(select, "Admin");
      expect(document.activeElement).toBe(
        within(confirm()!).getByRole("button", { name: "Cancel" }),
      );

      await act(async () => fresh.resolve(json(200, members({ user_2: "member" }))));

      await vi.waitFor(() => expect(select).toHaveValue("member"));
      expect(confirm()).toBeNull();
      expect(document.activeElement).toBe(select);
      expect(roleCalls()).toHaveLength(0);
    });

    it("a Team change closes the confirm, sending nothing", async () => {
      const { props, select, confirm } = await openLeadPicker();
      await userEvent.selectOptions(select, "Admin");
      expect(confirm()).not.toBeNull();

      act(() => props.showInTeam("org_b"));

      expect(confirm()).toBeNull();
      expect(roleCalls()).toHaveLength(0);
    });
  });

  describe("focus when a row's Role picker goes (#993)", () => {
    it("after a refused own demotion that leaves the only Admin, moves focus from the picker to the row's Role text, out of the Tab order", async () => {
      // Grace, an Admin, has left the Clerk Organization: the change drops her, then refuses Ada's own demotion.
      const lists = [
        members({ user_2: "admin" }),
        { members: members().members.filter((m) => m.userId !== "user_2") },
      ];
      renderPeople("admin", {
        members: () => json(200, lists.shift() ?? lists[0]),
        changeRole: () =>
          json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
      });
      await screen.findByRole("table");
      const select = screen.getByRole("combobox", { name: "Role for Ada Lovelace" });
      select.focus();
      // Change Role hands focus back to the picker, busy while the change runs (#1537).
      await pickRole(select, "Lead");

      await vi.waitFor(() => expect(select).not.toBeInTheDocument());
      const roleText = row("Ada Lovelace").getByText("Admin");
      expect(document.activeElement).toBe(roleText);
      expect(roleText.tabIndex).toBe(-1);
    });

    it("moves nothing when the picker that goes doesn't have focus", async () => {
      // Ada demotes Grace, the other Admin: Ada is now the only Admin, so her picker goes while Grace's has focus.
      const { select } = await openGracePicker({
        members: () => json(200, members({ user_2: "admin" })),
        changeRole: () => json(200, { userId: "user_2", role: "lead", joinedAt }),
      });
      const adaPicker = screen.getByRole("combobox", { name: "Role for Ada Lovelace" });
      await pickRole(select, "Lead");

      await vi.waitFor(() => expect(adaPicker).not.toBeInTheDocument());
      expect(document.activeElement).toBe(select);
    });
  });

  it("on a 409 coded team_not_opened, says the Team wasn't created on Warden, not the last-Admin line", async () => {
    const { select } = await openGracePicker({
      changeRole: () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "team_not_opened",
        }),
    });
    await userEvent.selectOptions(select, "Lead");

    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    );
    expect(screen.queryByText("A Team needs at least one Admin.")).not.toBeInTheDocument();
    expect(select).toHaveValue("member");
  });

  it("once /api/me names another Team, sends no Role change and says the server isn't answering (#603)", async () => {
    // The page rendered in org_a; then the Team switches, and Clerk's token now names org_left.
    let team = "org_a";
    const { select } = await openGracePicker({
      me: () => meIn(team)(),
      changeRole: () => json(200, { userId: "user_2", role: "lead", joinedAt }),
    });
    team = "org_left";
    await userEvent.selectOptions(select, "Lead");

    expect(
      await row("grace@example.com").findByRole("alert", {}, { timeout: 3000 }),
    ).toHaveTextContent("Warden's server isn't answering. Try again.");
    expect(callsTo("/api/team/members/user_2/role")).toHaveLength(0);
    expect(select).toHaveValue("member");
  });

  it("on a 403, keeps the old Role, says only an Admin can, and asks again for the person's Role", async () => {
    const { props, select } = await openGracePicker({
      changeRole: failsWith(403, "Your Role can't do this"),
    });
    await userEvent.selectOptions(select, "Lead");

    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "Only an Admin can change Roles.",
    );
    expect(select).toHaveValue("member");
    expect(props.refreshMe).toHaveBeenCalledOnce();
  });

  it("on a 403 coded no_team, keeps the old Role and says to choose a Team in the row, not that only an Admin can (#612)", async () => {
    const { select } = await openGracePicker({
      changeRole: () => json(403, { error: "Choose a Team first", code: "no_team" }),
    });
    await userEvent.selectOptions(select, "Lead");

    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(screen.queryByText("Only an Admin can change Roles.")).not.toBeInTheDocument();
    expect(select).toHaveValue("member");
  });

  it("on a 404, says the person left, asks again for the list, and the message outlasts their row", async () => {
    const lists = [members(), { members: members().members.filter((m) => m.userId !== "user_2") }];
    const { select } = await openGracePicker({
      members: () => json(200, lists.shift() ?? lists[0]),
      changeRole: failsWith(404, "No such member"),
    });
    await userEvent.selectOptions(select, "Lead");

    await vi.waitFor(() => expect(screen.queryByText("grace@example.com")).not.toBeInTheDocument());
    expect(callsTo("/api/team/members")).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent("This person is no longer in the Team.");
  });

  it.each<[string, () => Response, string]>([
    [
      "a 409 last_admin",
      () => json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
      "A Team needs at least one Admin.",
    ],
    ["a 404", failsWith(404, "No such member"), "This person is no longer in the Team."],
  ])(
    "on %s whose list read again gets no answer, keeps the table and the change's line, and says the list couldn't be refreshed (#647)",
    async (_, refusal, line) => {
      const answers = [() => json(200, members()), noAnswer];
      const { select } = await openGracePicker({
        members: () => answers.shift()!(),
        changeRole: refusal,
      });
      await userEvent.selectOptions(select, "Lead");

      await expectTableKeptAfterFailedRefresh();
      expect(callsTo("/api/team/members")).toHaveLength(2);
      expect(screen.getByText(line)).toBeInTheDocument();
    },
  );

  it("when the list read again after a Role change answers 403 no_team, keeps the table with the Team line above it, not the refresh-failed line (#647)", async () => {
    const answers = [
      () => json(200, members()),
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
    ];
    const { select } = await openGracePicker({
      members: () => answers.shift()!(),
      changeRole: () => json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
    });
    await userEvent.selectOptions(select, "Lead");

    const said = await screen.findByText("Choose a Team first, from the switcher above.");
    const table = screen.getByRole("table", { name: "In the Team" });
    expect(said.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(said.parentElement).toHaveClass(ABOVE_TABLE);
    expect(screen.queryByText(REFRESH_FAILED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: RETRY_PEOPLE })).not.toBeInTheDocument();
  });

  it("after the list read again gets no answer, a Role change that succeeds shows the new Role in the kept table (#647)", async () => {
    const answers = [() => json(200, members()), noAnswer];
    const changes = [
      () => json(409, { error: "A Team needs at least one Admin", code: "last_admin" }),
      () => json(200, { userId: "user_3", role: "lead", joinedAt }),
    ];
    const { select } = await openGracePicker({
      members: () => answers.shift()!(),
      changeRole: () => changes.shift()!(),
    });
    await pickRole(select, "Admin");
    await expectTableKeptAfterFailedRefresh();

    const user3 = screen.getByRole("combobox", { name: "Role for user_3" });
    await userEvent.selectOptions(user3, "Lead");
    await vi.waitFor(() => expect(user3).not.toHaveAttribute("aria-busy", "true"));
    expect(user3).toHaveValue("lead");
    // The refresh still failed, so its line stays until a read answers.
    expect(screen.getByText(REFRESH_FAILED)).toBeInTheDocument();
  });

  it("asks again for a list that holds a person marked left once a Role changes, so the kept Admin goes once there's another (story 4)", async () => {
    // user_3 left the Clerk Organization and is kept as the Team's Admin until another is made.
    const lists = [
      {
        members: [
          { userId: "user_3", role: "admin", joinedAt, left: true },
          { userId: "user_1", role: "admin", joinedAt },
          { userId: "user_2", role: "member", joinedAt },
        ],
      },
      {
        members: [
          { userId: "user_1", role: "admin", joinedAt },
          { userId: "user_2", role: "admin", joinedAt },
        ],
      },
    ];
    const { select } = await openGracePicker({
      members: () => json(200, lists.shift() ?? lists[0]),
      changeRole: () => json(200, { userId: "user_2", role: "admin", joinedAt }),
    });
    expect(screen.getByText("user_3")).toBeInTheDocument();

    await pickRole(select, "Admin");

    await vi.waitFor(() => expect(screen.queryByText("user_3")).not.toBeInTheDocument());
    expect(callsTo("/api/team/members")).toHaveLength(2);
    expect(select).toHaveValue("admin");
  });

  it("when the change gets no answer, keeps the old Role and says the server isn't answering", async () => {
    const { select } = await openGracePicker({
      changeRole: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await userEvent.selectOptions(select, "Lead");

    expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(
      "Warden's server isn't answering. Try again.",
    );
    expect(select).toHaveValue("member");
  });

  it("when the list gets no answer, says so, and Retry keeps the line until it answers (#747)", async () => {
    const second = deferred<Response>();
    const answers: (() => Promise<Response>)[] = [noAnswer, () => second.promise];
    renderPeople("member", { members: () => answers.shift()!() });

    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("Warden's server isn't answering")).toBeInTheDocument();
    expect(screen.queryByText("Loading the Team's people…")).not.toBeInTheDocument();

    second.resolve(json(200, members({ user_1: "member" })));
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
  });

  it("when the list never loaded, Retry pressed from the keyboard leaves focus on the table once it answers (#747)", async () => {
    const answers = [noAnswer, () => json(200, members({ user_1: "member" }))];
    renderPeople("member", { members: () => answers.shift()!() });
    await screen.findByText("Warden's server isn't answering");

    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await userEvent.keyboard("{Enter}");

    const table = await screen.findByRole("table", { name: "In the Team" });
    expect(table.contains(document.activeElement)).toBe(true);
  });

  it("when the list never loaded and Retry finds no one, focus is on the line that says so (#747)", async () => {
    const answers = [noAnswer, () => json(200, { members: [] })];
    renderPeople("member", { members: () => answers.shift()!() });
    await screen.findByText("Warden's server isn't answering");

    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await userEvent.keyboard("{Enter}");

    const empty = await screen.findByText("No one in this Team has opened Warden yet.");
    expect(document.activeElement).toBe(empty);
  });

  // The line a Retry that found no one focuses draws the People table's focus ring, not the browser's 1px outline
  // (#759): the main stylesheet, as the browser computes it, gives both the same ring.
  it("draws the focused line that says no one is in the Team with the People table's focus ring (#759)", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(import.meta.dirname, "../src/styles.css"), "utf8");
    document.head.append(style);
    try {
      const ring = (element: Element) => {
        const { outlineWidth, outlineStyle, outlineColor, outlineOffset } =
          getComputedStyle(element);
        return { outlineWidth, outlineStyle, outlineColor, outlineOffset };
      };
      const answers = [noAnswer, () => json(200, { members: [] })];
      renderPeople("member", { members: () => answers.shift()!() });
      await screen.findByText("Warden's server isn't answering");
      act(() => screen.getByRole("button", { name: "Retry" }).focus());
      await userEvent.keyboard("{Enter}");
      const empty = await screen.findByText("No one in this Team has opened Warden yet.");
      expect(document.activeElement).toBe(empty);
      const emptyRing = ring(empty);

      // The table's ring, focused the same way.
      const table = document.createElement("table");
      table.className = "people";
      table.tabIndex = -1;
      document.body.append(table);
      act(() => table.focus());
      expect(emptyRing).toEqual(ring(table));
      expect(emptyRing).toMatchObject({ outlineWidth: "3px", outlineStyle: "solid" });
      table.remove();
    } finally {
      style.remove();
    }
  });

  it("when the list never loaded and Retry gets no answer again, Retry pressed from the keyboard keeps focus (#747)", async () => {
    renderPeople("member", { members: noAnswer });
    await screen.findByText("Warden's server isn't answering");

    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(callsTo("/api/team/members")).toHaveLength(2));
    const retry = await screen.findByRole("button", { name: "Retry" });
    await vi.waitFor(() => expect(retry).not.toHaveAttribute("aria-busy"));
    expect(screen.getByText("Warden's server isn't answering")).toBeInTheDocument();
    expect(document.activeElement).toBe(retry);
  });

  it("when the list gets no answer, Retry reads Clerk's names again too, so someone who joined since shows by name (#648)", async () => {
    const answers = [
      noAnswer,
      () => json(200, { ...members(), notOpened: [{ userId: "user_4" }] }),
    ];
    renderPeople("admin", { members: () => answers.shift()!() });
    await screen.findByText("Warden's server isn't answering");
    // Lin joins the Clerk Organization after the page read its names.
    clerk.memberships.push(aMembership("user_4", "Lin", "Chen", "lin@example.com"));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });
    expect(await within(notOpened).findByText("Lin Chen")).toBeInTheDocument();
  });

  it("when the list answers 403, says to choose a Team, not that the server isn't answering", async () => {
    renderPeople("member", { members: failsWith(403, "Choose a Team first") });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(screen.queryByText(/isn't answering/)).not.toBeInTheDocument();
  });

  it("when the list answers 409, says the Team wasn't created on Warden", async () => {
    renderPeople("member", {
      members: failsWith(
        409,
        "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
      ),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    );
    expect(screen.queryByText(/isn't answering/)).not.toBeInTheDocument();
  });
});

describe("The invitation form", () => {
  const EMAIL = "karen@example.com";
  const invited = (body: unknown) => json(201, { id: "orginv_1", ...(body as object) });

  /** As renderPeople for an Admin, once the form shows; then its parts. */
  async function openInvitationForm(routes: Routes, roleOnRefresh?: Role) {
    const props = renderPeople("admin", routes, roleOnRefresh);
    const form = await screen.findByRole("form", { name: "Invite someone" });
    const parts = within(form);
    return {
      props,
      form,
      email: parts.getByRole("textbox", { name: "Email address" }),
      role: parts.getByRole("combobox", { name: "Role" }),
      send: parts.getByRole("button", { name: "Send" }),
    };
  }

  /** The line under the form, outside the form itself: in the page from the start, empty until a Send answers. */
  const lineUnder = (form: HTMLElement) => form.nextElementSibling;
  const SENT = "Invitation sent to karen@example.com.";
  const ALREADY = "That address is already invited";
  /** Each Send that reached the server; the pending list's reads share the path. */
  const sends = () => callsTo("/api/team/invitations").filter(([, i]) => i?.method === "POST");

  it.each<Role>(["member", "lead"])("isn't shown to a %s", async (role) => {
    renderPeople(role);
    await screen.findByRole("table");

    expect(screen.queryByRole("form", { name: "Invite someone" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("offers an Admin Member, Lead and Admin, with Member chosen, above the table", async () => {
    const { form, role } = await openInvitationForm({});
    expect(
      within(role)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Member", "Lead", "Admin"]);
    expect(role).toHaveValue("member");
    const table = await screen.findByRole("table");
    expect(form.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("sends the email and Role, then clears the form and says the invitation was sent", async () => {
    const sent: unknown[] = [];
    const { form, email, role, send } = await openInvitationForm({
      invite: (body) => (sent.push(body), invited(body)),
    });
    await userEvent.type(email, EMAIL);
    await userEvent.selectOptions(role, "Lead");
    await userEvent.click(send);

    await vi.waitFor(() => expect(lineUnder(form)).toHaveTextContent(SENT));
    expect(lineUnder(form)).toHaveAttribute("role", "status");
    expect(sent).toEqual([{ emailAddress: EMAIL, role: "lead" }]);
    expect(email).toHaveValue("");
    expect(role).toHaveValue("member");
  });

  it("keeps its status line in the page before any Send, and changes only that line's words", async () => {
    const { form, email, send } = await openInvitationForm({ invite: invited });
    const line = within(form.parentElement!).getByRole("status");
    expect(line).toBeEmptyDOMElement();

    await userEvent.type(email, EMAIL);
    await userEvent.click(send);
    await vi.waitFor(() => expect(line).toHaveTextContent(SENT));
    expect(lineUnder(form)).toBe(line);
  });

  it("on success, keeps an address typed while the call ran, and its Role", async () => {
    const answer = deferred<Response>();
    const { form, email, role, send } = await openInvitationForm({ invite: () => answer.promise });
    await userEvent.type(email, EMAIL);
    await userEvent.selectOptions(role, "Lead");
    await userEvent.click(send);
    await userEvent.clear(email);
    await userEvent.type(email, "lin@example.com");

    answer.resolve(invited({ emailAddress: EMAIL, role: "lead" }));
    await vi.waitFor(() => expect(lineUnder(form)).toHaveTextContent(SENT));
    expect(email).toHaveValue("lin@example.com");
    expect(role).toHaveValue("lead");
  });

  it("clears a refused line once the address is edited", async () => {
    const { form, email, send } = await openInvitationForm({
      invite: () => json(409, { error: ALREADY }),
    });
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);
    expect(await screen.findByRole("alert")).toBe(lineUnder(form));

    await userEvent.type(email, "m");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(lineUnder(form)).toBeEmptyDOMElement();
  });

  it("while the call runs, Send is busy and keeps focus, and a second press sends nothing", async () => {
    const answer = deferred<Response>();
    const { email, send } = await openInvitationForm({ invite: () => answer.promise });
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    expect(send).toHaveAttribute("aria-busy", "true");
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toBeEnabled();
    expect(send).toHaveFocus();
    await userEvent.click(send);
    await userEvent.keyboard("{Enter}");
    expect(sends()).toHaveLength(1);

    answer.resolve(invited({ emailAddress: EMAIL, role: "member" }));
    await vi.waitFor(() => expect(send).not.toHaveAttribute("aria-busy"));
    expect(send).not.toHaveAttribute("aria-disabled");
    expect(send).toHaveFocus();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    [
      "a 400, in the server's words",
      () => json(400, { error: "emailAddress: Invalid email address" }),
      "emailAddress: Invalid email address.",
    ],
    [
      "a 409 for an address already invited",
      () => json(409, { error: ALREADY, code: "already_invited" }),
      "karen@example.com is already invited.",
    ],
    [
      "a 409 for an address already in the Team (#634)",
      () => json(409, { error: "That address is already in the Team", code: "already_member" }),
      "karen@example.com is already in the Team. They'll show in the list once they open Warden.",
    ],
    [
      "a 409 for a Team not opened",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "team_not_opened",
        }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a 403 for someone Clerk no longer lists in the Team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "a 429",
      () => json(429, { error: "limit" }, { "Retry-After": "90" }),
      "Too many invitations. Try again in 2 minutes.",
    ],
    [
      "a 502",
      () => json(502, { error: "Clerk didn't send the invitation" }),
      "Clerk couldn't be reached, so no invitation was sent. Try again.",
    ],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering. Try again.",
    ],
  ])(
    "on %s, says so under the form, keeps the email, and sends again",
    async (_, refusal, line) => {
      const answers = [refusal, () => invited({ emailAddress: EMAIL, role: "member" })];
      const { form, email, send } = await openInvitationForm({
        invite: () => answers.shift()!(),
      });
      await userEvent.type(email, EMAIL);
      await userEvent.click(send);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(line);
      expect(lineUnder(form)).toBe(alert);
      expect(email).toHaveValue(EMAIL);
      expect(send).not.toHaveAttribute("aria-busy");

      await userEvent.click(send);
      await vi.waitFor(() => expect(lineUnder(form)).toHaveTextContent(SENT));
      expect(sends()).toHaveLength(2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  const ALREADY_MEMBER = () =>
    json(409, { error: "That address is already in the Team", code: "already_member" });

  it("on a 409 for an address already in the Team, reads the people again, so someone who joined Clerk since shows as not opened (#634)", async () => {
    const answers = [
      () => json(200, members()),
      () => json(200, { ...members(), notOpened: [{ userId: "user_4" }] }),
    ];
    const { email, send } = await openInvitationForm({
      members: () => answers.shift()!(),
      invite: ALREADY_MEMBER,
    });
    await screen.findByRole("table", { name: "In the Team" });
    expect(
      screen.queryByRole("list", { name: "Hasn't opened Warden yet" }),
    ).not.toBeInTheDocument();
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });
    expect(within(notOpened).getByText("user_4")).toBeInTheDocument();
    expect(callsTo("/api/team/members")).toHaveLength(2);
  });

  it("on a 409 for an address already in the Team, reads Clerk's names again too, so someone who joined since shows by name (#648)", async () => {
    const answers = [
      () => json(200, members()),
      () => json(200, { ...members(), notOpened: [{ userId: "user_4" }] }),
    ];
    const { email, send } = await openInvitationForm({
      members: () => answers.shift()!(),
      invite: ALREADY_MEMBER,
    });
    await screen.findByRole("table", { name: "In the Team" });
    // Lin joins the Clerk Organization after the page read its names.
    clerk.memberships.push(aMembership("user_4", "Lin", "Chen", "lin@example.com"));
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });
    expect(await within(notOpened).findByText("Lin Chen")).toBeInTheDocument();
  });

  it("on a 409 for an address already in the Team whose people read again gets no answer, keeps the table and the refusal, and Retry reads them again with the table still shown (#647)", async () => {
    const third = deferred<Response>();
    const answers = [() => json(200, members()), noAnswer, () => third.promise];
    const { form, email, send } = await openInvitationForm({
      members: () => answers.shift()!(),
      invite: ALREADY_MEMBER,
    });
    await screen.findByRole("table", { name: "In the Team" });
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    await expectTableKeptAfterFailedRefresh();
    expect(lineUnder(form)).toHaveTextContent(
      "karen@example.com is already in the Team. They'll show in the list once they open Warden.",
    );

    // Retry keeps the table and its line while it asks, rather than showing loading in their place: busy, not disabled,
    // so focus stays on it (#714), and a second press asks nothing more.
    const retry = screen.getByRole("button", { name: RETRY_PEOPLE });
    await userEvent.click(retry);
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(retry);
    expect(screen.queryByText("Loading the Team's people…")).not.toBeInTheDocument();
    expect(screen.getByRole("table", { name: "In the Team" })).toBeInTheDocument();

    third.resolve(json(200, { ...members(), notOpened: [{ userId: "user_4" }] }));
    const notOpened = await screen.findByRole("list", { name: "Hasn't opened Warden yet" });
    expect(within(notOpened).getByText("user_4")).toBeInTheDocument();
    expect(screen.queryByText(REFRESH_FAILED)).not.toBeInTheDocument();
    expect(callsTo("/api/team/members")).toHaveLength(3);
  });

  it("on a 409 for the address of someone in the table, says only that they're already in the Team (#634)", async () => {
    // grace@example.com is user_2's address in Clerk, and user_2 has a Role: no "once they open Warden".
    const { form, email, send } = await openInvitationForm({ invite: ALREADY_MEMBER });
    await screen.findByRole("table", { name: "In the Team" });
    await userEvent.type(email, "Grace@Example.com");
    await userEvent.click(send);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/^Grace@Example\.com is already in the Team\.$/);
    expect(lineUnder(form)).toBe(alert);
  });

  const NOT_AN_ADMIN = () => json(403, { error: "Your Role can't do this" });

  it("on a 403, asks again for the person's Role, and says only an Admin invites people once the form has gone", async () => {
    const { props, email, send } = await openInvitationForm({ invite: NOT_AN_ADMIN }, "lead");
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    expect(await screen.findByRole("alert")).toHaveTextContent("Only an Admin invites people.");
    expect(props.refreshMe).toHaveBeenCalledOnce();
    expect(screen.queryByRole("form", { name: "Invite someone" })).not.toBeInTheDocument();
  });

  it("on a 403 while still an Admin, says so under the form, keeps the email, and sends again", async () => {
    const answers = [NOT_AN_ADMIN, () => invited({ emailAddress: EMAIL, role: "member" })];
    const { form, email, send } = await openInvitationForm({ invite: () => answers.shift()!() });
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Only an Admin invites people.");
    expect(form.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(email).toHaveValue(EMAIL);

    await userEvent.click(send);
    await vi.waitFor(() => expect(lineUnder(form)).toHaveTextContent(SENT));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("when the session ended, ends it", async () => {
    const { props, email, send } = await openInvitationForm({
      invite: () => json(401, { error: "Not signed in" }),
    });
    await userEvent.type(email, EMAIL);
    await userEvent.click(send);

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
    expect(props.refreshMe).not.toHaveBeenCalled();
  });
});

describe("Invited, not joined yet (story 2)", () => {
  const KAREN = {
    id: "orginv_karen",
    emailAddress: "karen@example.com",
    role: "lead",
    invitedAt: "2026-11-27T09:00:00.000Z",
  } as const;
  const LIN = {
    id: "orginv_lin",
    emailAddress: "lin@example.com",
    role: "member",
    invitedAt: "2026-11-28T09:00:00.000Z",
  } as const;
  const pending =
    (...invitations: object[]) =>
    () =>
      json(200, { invitations });
  const HEADING = { name: "Invited, not joined yet" };
  const revokeOf = (email: string) =>
    screen.getByRole("button", { name: `Revoke the invitation to ${email}` });
  const invitationRow = (email: string) => {
    const tr = screen.getByText(email).closest("tr");
    if (tr === null) throw new Error(`${email} isn't in a table row`);
    return within(tr);
  };
  const reads = () => callsTo("/api/team/invitations").filter(([, i]) => i?.method === "GET");
  const deletes = () =>
    fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);

  /** As renderPeople for an Admin with Karen and Lin invited, once their rows show. */
  async function openInvitations(routes: Routes = {}) {
    const props = renderPeople("admin", { invitations: pending(KAREN, LIN), ...routes });
    await screen.findByRole("heading", HEADING);
    return props;
  }

  it.each<Role>(["member", "lead"])(
    "a %s sees no section, and the page never asks for the list",
    async (role) => {
      renderPeople(role, { invitations: pending(KAREN) });
      await screen.findByRole("table");

      expect(screen.queryByRole("heading", HEADING)).not.toBeInTheDocument();
      expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument();
      expect(callsTo("/api/team/invitations")).toHaveLength(0);
    },
  );

  it("an Admin sees each pending invitation's email, Role, day sent and Revoke, under the form and above the table", async () => {
    await openInvitations();

    expect(invitationRow(KAREN.emailAddress).getByText("Lead")).toBeInTheDocument();
    expect(
      invitationRow(KAREN.emailAddress).getByText(dayWords(KAREN.invitedAt)),
    ).toBeInTheDocument();
    expect(invitationRow(LIN.emailAddress).getByText("Member")).toBeInTheDocument();
    expect(revokeOf(KAREN.emailAddress)).toBeInTheDocument();
    expect(revokeOf(LIN.emailAddress)).toBeInTheDocument();

    const heading = screen.getByRole("heading", HEADING);
    const form = screen.getByRole("form", { name: "Invite someone" });
    const people = await screen.findByRole("table", { name: "In the Team" });
    expect(form.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.compareDocumentPosition(people) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows nothing while the list loads, and no section when there are none", async () => {
    const answer = deferred<Response>();
    renderPeople("admin", { invitations: () => answer.promise });
    await screen.findByRole("table");
    expect(screen.queryByRole("heading", HEADING)).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading/)).not.toBeInTheDocument();

    answer.resolve(json(200, { invitations: [] }));
    await vi.waitFor(() => expect(reads()).toHaveLength(1));
    expect(screen.queryByRole("heading", HEADING)).not.toBeInTheDocument();
  });

  it("when the list gets no answer, says so with Retry, and Retry shows the list", async () => {
    const answers = [() => Promise.reject(new TypeError("Failed to fetch")), pending(KAREN)];
    renderPeople("admin", { invitations: () => answers.shift()!() });

    expect(await screen.findByText("Warden's server isn't answering")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", HEADING)).toBeInTheDocument();
    expect(screen.queryByText("Warden's server isn't answering")).not.toBeInTheDocument();
  });

  it("Retry pressed from the keyboard leaves focus in the section once the list shows (#747)", async () => {
    const answers = [noAnswer, pending(KAREN)];
    renderPeople("admin", { invitations: () => answers.shift()!() });
    await screen.findByText("Warden's server isn't answering");

    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await userEvent.keyboard("{Enter}");

    const heading = await screen.findByRole("heading", HEADING);
    const section = heading.closest("section");
    expect(section?.contains(document.activeElement)).toBe(true);
  });

  it("Retry pressed from the keyboard that finds no invitations leaves focus in the invitation form (#747)", async () => {
    const answers = [noAnswer, pending()];
    renderPeople("admin", { invitations: () => answers.shift()!() });
    await screen.findByText("Warden's server isn't answering");

    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
    const form = screen.getByRole("form", { name: "Invite someone" });
    expect(form.contains(document.activeElement)).toBe(true);
  });

  it("when Clerk can't be reached for the list, says so with Retry", async () => {
    const answers = [
      () => json(502, { error: "Clerk couldn't be reached, so no invitations were listed" }),
      pending(KAREN),
    ];
    renderPeople("admin", { invitations: () => answers.shift()!() });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Clerk couldn't be reached, so the invitations weren't listed.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", HEADING)).toBeInTheDocument();
  });

  it("a sent invitation reads the list again, so it shows without a reload", async () => {
    const lists = [pending(), pending(KAREN)];
    renderPeople("admin", {
      invitations: () => (lists.shift() ?? pending(KAREN))(),
      invite: (body) => json(201, { id: KAREN.id, ...(body as object) }),
    });
    const form = await screen.findByRole("form", { name: "Invite someone" });
    await userEvent.type(
      within(form).getByRole("textbox", { name: "Email address" }),
      KAREN.emailAddress,
    );
    await userEvent.click(within(form).getByRole("button", { name: "Send" }));

    expect(await screen.findByRole("heading", HEADING)).toBeInTheDocument();
    expect(revokeOf(KAREN.emailAddress)).toBeInTheDocument();
    expect(reads()).toHaveLength(2);
  });

  it("Revoke sends the DELETE, and the row goes", async () => {
    await openInvitations({ revokeInvitation: () => noContent() });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    await vi.waitFor(() => expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument());
    expect(screen.getByText(LIN.emailAddress)).toBeInTheDocument();
    expect(deletes()).toEqual([`/api/team/invitations/${KAREN.id}`]);
    expect(authorizations(`/api/team/invitations/${KAREN.id}`)).toEqual(["Bearer session-token"]);
  });

  const SENT_TO_KAREN = `Invitation sent to ${KAREN.emailAddress}.`;

  /** As openInvitations with Lin invited, once the form has sent Karen's invitation and both rows show; then its line. */
  async function sendKarensInvitation() {
    const lists = [pending(LIN), pending(KAREN, LIN)];
    await openInvitations({
      invitations: () => (lists.shift() ?? pending(KAREN, LIN))(),
      invite: (body) => json(201, { id: KAREN.id, ...(body as object) }),
      revokeInvitation: () => noContent(),
    });
    const form = screen.getByRole("form", { name: "Invite someone" });
    await userEvent.type(
      within(form).getByRole("textbox", { name: "Email address" }),
      KAREN.emailAddress,
    );
    await userEvent.click(within(form).getByRole("button", { name: "Send" }));
    const line = form.nextElementSibling!;
    await vi.waitFor(() => expect(line).toHaveTextContent(SENT_TO_KAREN));
    await screen.findByText(KAREN.emailAddress);
    return line;
  }

  it("revoking the invitation the form just sent clears its 'Invitation sent to' line, without a reload (#632)", async () => {
    const line = await sendKarensInvitation();
    await userEvent.click(revokeOf(KAREN.emailAddress));

    await vi.waitFor(() => expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument());
    expect(line).toBeEmptyDOMElement();
    expect(reads()).toHaveLength(2);
  });

  it("revoking another invitation leaves the form's 'Invitation sent to' line (#632)", async () => {
    const line = await sendKarensInvitation();
    await userEvent.click(revokeOf(LIN.emailAddress));

    await vi.waitFor(() => expect(screen.queryByText(LIN.emailAddress)).not.toBeInTheDocument());
    expect(line).toHaveTextContent(SENT_TO_KAREN);
  });

  it("a list read already under way when a revoke lands can't bring the revoked row back", async () => {
    const NEW = { ...LIN, id: "orginv_new", emailAddress: "new@example.com" };
    const stale = deferred<Response>();
    const lists = [pending(KAREN, LIN), () => stale.promise];
    await openInvitations({
      invitations: () => (lists.shift() ?? pending(LIN, NEW))(),
      invite: (body) => json(201, { id: NEW.id, ...(body as object) }),
      revokeInvitation: () => noContent(),
    });
    // A sent invitation reads the list again; that read is still out when Karen's revoke lands.
    const form = screen.getByRole("form", { name: "Invite someone" });
    await userEvent.type(
      within(form).getByRole("textbox", { name: "Email address" }),
      NEW.emailAddress,
    );
    await userEvent.click(within(form).getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(reads()).toHaveLength(2));
    await userEvent.click(revokeOf(KAREN.emailAddress));
    await vi.waitFor(() => expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument());

    // Clerk read the list before the revoke, so its answer still holds Karen.
    stale.resolve(json(200, { invitations: [KAREN, LIN, NEW] }));

    expect(await screen.findByText(NEW.emailAddress)).toBeInTheDocument();
    expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument();
  });

  it("while its call runs, Revoke is busy, keeps focus, and a second press sends nothing", async () => {
    const answer = deferred<Response>();
    await openInvitations({ revokeInvitation: () => answer.promise });
    const revoke = revokeOf(KAREN.emailAddress);
    await userEvent.click(revoke);
    await vi.waitFor(() => expect(deletes()).toHaveLength(1));

    expect(revoke).toHaveAttribute("aria-busy", "true");
    expect(revoke).toHaveAttribute("aria-disabled", "true");
    expect(revoke).toBeEnabled();
    expect(revoke).toHaveFocus();
    await userEvent.click(revoke);
    await userEvent.keyboard("{Enter}");
    expect(deletes()).toHaveLength(1);

    answer.resolve(noContent());
    await vi.waitFor(() => expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument());
  });

  it("on a 404, says in the row that it was already accepted, revoked or expired, and reads the list again", async () => {
    const lists = [pending(KAREN, LIN), pending(LIN)];
    await openInvitations({
      invitations: () => (lists.shift() ?? pending(LIN))(),
      revokeInvitation: () => json(404, { error: "No such invitation" }),
    });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    // Clerk no longer lists it, so once the list read again answers, it has nothing left to revoke.
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: `Revoke the invitation to ${KAREN.emailAddress}` }),
      ).not.toBeInTheDocument(),
    );
    expect(reads()).toHaveLength(2);
    // Its line stays to be read.
    expect(invitationRow(KAREN.emailAddress).getByRole("alert")).toHaveTextContent(
      "This invitation was already accepted, revoked or has expired.",
    );
  });

  it("on a 404 whose list read again can't reach Clerk, keeps the row's line beside Clerk's notice", async () => {
    const lists = [
      pending(KAREN, LIN),
      () => json(502, { error: "Clerk couldn't be reached, so no invitations were listed" }),
    ];
    await openInvitations({
      invitations: () => (lists.shift() ?? pending(LIN))(),
      revokeInvitation: () => json(404, { error: "No such invitation" }),
    });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    expect(
      await screen.findByText("Clerk couldn't be reached, so the invitations weren't listed."),
    ).toBeInTheDocument();
    expect(invitationRow(KAREN.emailAddress).getByRole("alert")).toHaveTextContent(
      "This invitation was already accepted, revoked or has expired.",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("an address invited again after its invitation was gone shows once, with Revoke", async () => {
    const AGAIN = { ...KAREN, id: "orginv_karen_again" };
    const lists = [pending(KAREN, LIN), pending(LIN), pending(AGAIN, LIN)];
    await openInvitations({
      invitations: () => (lists.shift() ?? pending(AGAIN, LIN))(),
      invite: (body) => json(201, { id: AGAIN.id, ...(body as object) }),
      revokeInvitation: () => json(404, { error: "No such invitation" }),
    });
    await userEvent.click(revokeOf(KAREN.emailAddress));
    await vi.waitFor(() => expect(reads()).toHaveLength(2));

    const form = screen.getByRole("form", { name: "Invite someone" });
    await userEvent.type(
      within(form).getByRole("textbox", { name: "Email address" }),
      KAREN.emailAddress,
    );
    await userEvent.click(within(form).getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(reads()).toHaveLength(3));

    await vi.waitFor(() =>
      expect(screen.getAllByRole("cell", { name: KAREN.emailAddress })).toHaveLength(1),
    );
    expect(revokeOf(KAREN.emailAddress)).toBeInTheDocument();
  });

  it("when the list answers 403, says only an Admin sees invitations, and asks again for the person's Role", async () => {
    const props = renderPeople(
      "admin",
      { invitations: () => json(403, { error: "Your Role can't do this" }) },
      "lead",
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Only an Admin sees invitations.");
    expect(props.refreshMe).toHaveBeenCalledOnce();
    expect(screen.queryByRole("form", { name: "Invite someone" })).not.toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    [
      "a 403 coded no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "a 502",
      () => json(502, { error: "Clerk couldn't be reached, so the invitation wasn't revoked" }),
      "Clerk couldn't be reached, so the invitation wasn't revoked. Try again.",
    ],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering. Try again.",
    ],
  ])("on %s, says so in the row, keeps it, and Revoke sends again", async (_, refusal, line) => {
    const answers = [refusal, () => noContent()];
    await openInvitations({ revokeInvitation: () => answers.shift()!() });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    expect(await invitationRow(KAREN.emailAddress).findByRole("alert")).toHaveTextContent(line);
    expect(revokeOf(KAREN.emailAddress)).not.toHaveAttribute("aria-busy");

    await userEvent.click(revokeOf(KAREN.emailAddress));
    await vi.waitFor(() => expect(screen.queryByText(KAREN.emailAddress)).not.toBeInTheDocument());
    expect(deletes()).toHaveLength(2);
  });

  it("on a 403, says only an Admin revokes invitations in the page notice, and asks again for the person's Role", async () => {
    const props = await openInvitations({
      revokeInvitation: () => json(403, { error: "Your Role can't do this" }),
    });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin revokes invitations.",
    );
    expect(invitationRow(KAREN.emailAddress).queryByRole("alert")).not.toBeInTheDocument();
    expect(props.refreshMe).toHaveBeenCalledOnce();
  });

  it("when the session ended, ends it", async () => {
    const props = await openInvitations({
      revokeInvitation: () => json(401, { error: "Not signed in" }),
    });
    await userEvent.click(revokeOf(KAREN.emailAddress));

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
    expect(props.refreshMe).not.toHaveBeenCalled();
  });
});

describe("Laptop links (story 9)", () => {
  const GRACE = "grace@example.com";
  const MARKER = `Laptop linked on ${dayWords(linkedAt)}`;
  /** The marker's start: its day is a `<time>` inside it, so a whole-text match finds no element. */
  const MARKED = /^Laptop linked on/;
  const graceLinked = () =>
    json(200, { links: [{ userId: "user_2", linkedAt, verified: false }], claims: [] });
  const clearOf = (name: string) => screen.getByRole("button", { name: `Clear link for ${name}` });
  const linkReads = () => callsTo("/api/team/pseudonym-links");
  const clears = () => callsTo("/api/team/members/user_2/pseudonym");

  /** As renderPeople for an Admin with Grace linked (unless `routes` says otherwise), once her Clear link shows. */
  async function openLinks(routes: Routes = {}, roleOnRefresh?: Role) {
    const props = renderPeople("admin", { pseudonymLinks: graceLinked, ...routes }, roleOnRefresh);
    await screen.findByRole("button", { name: `Clear link for ${GRACE}` });
    return props;
  }

  it.each<Role>(["member", "lead"])(
    "a %s sees no link marker and no Clear link, and the page never asks for the links",
    async (role) => {
      renderPeople(role, { pseudonymLinks: graceLinked });
      await screen.findByRole("table");

      expect(screen.queryByText(/Laptop linked/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Clear link for/ })).not.toBeInTheDocument();
      expect(linkReads()).toHaveLength(0);
    },
  );

  it("an Admin sees the marker and Clear link in a linked person's row only, the link's accessible name starting with its visible words (WCAG 2.5.3)", async () => {
    await openLinks();

    expect(row(GRACE).getByText(MARKED)).toHaveTextContent(MARKER);
    const clear = row(GRACE).getByRole("button");
    expect(clear).toHaveTextContent(/^Clear link$/);
    expect(clear).toHaveAccessibleName(`Clear link for ${GRACE}`);
    expect(row("Ada Lovelace").queryByText(/Laptop linked/)).not.toBeInTheDocument();
    expect(row("Ada Lovelace").queryByRole("button")).not.toBeInTheDocument();
  });

  it("while a clear runs, Clear link is busy, keeps focus, and a second press sends nothing; cleared, the marker goes", async () => {
    const answer = deferred<Response>();
    await openLinks({ clearPseudonymLink: () => answer.promise });
    const clear = clearOf(GRACE);
    await userEvent.click(clear);
    await vi.waitFor(() => expect(clears()).toHaveLength(1));

    expect(clear).toHaveAttribute("aria-busy", "true");
    expect(clear).toHaveAttribute("aria-disabled", "true");
    expect(clear).toBeEnabled();
    expect(clear).toHaveFocus();
    await userEvent.click(clear);
    await userEvent.keyboard("{Enter}");
    expect(clears()).toHaveLength(1);

    answer.resolve(noContent());
    await vi.waitFor(() => expect(screen.queryByText(MARKED)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^Clear link for/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(linkReads()).toHaveLength(1);
  });

  it("on a 404, says in the row the person has no link any more, the marker goes, and the links are read again", async () => {
    await openLinks({
      pseudonymLinks: () =>
        linkReads().length > 1 ? json(200, { links: [], claims: [] }) : graceLinked(),
      clearPseudonymLink: () => json(404, { error: "No link to clear" }),
    });
    await userEvent.click(clearOf(GRACE));

    expect(await row(GRACE).findByRole("alert")).toHaveTextContent(
      "This person has no laptop link any more.",
    );
    expect(row(GRACE).queryByText(MARKED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Clear link for/ })).not.toBeInTheDocument();
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
  });

  it("on a 404 whose links read again gets no answer, keeps the table and the row's line, with the links' line and Retry above it (#647)", async () => {
    await openLinks({
      pseudonymLinks: () => (linkReads().length > 1 ? noAnswer() : graceLinked()),
      clearPseudonymLink: () => json(404, { error: "No link to clear" }),
    });
    await userEvent.click(clearOf(GRACE));

    const failed = await screen.findByText("Couldn't load the laptop links.");
    const table = screen.getByRole("table", { name: "In the Team" });
    expect(failed.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row(GRACE).getByRole("alert")).toHaveTextContent(
      "This person has no laptop link any more.",
    );
    expect(
      screen.getByRole("button", { name: "Retry loading the laptop links" }).parentElement,
    ).toHaveClass(ABOVE_TABLE);
    expect(screen.queryByText(/isn't answering/)).not.toBeInTheDocument();
  });

  it("a link cleared here stays gone when a links read asked before the clear answers after it; a person that read lists again loses their no-link line", async () => {
    const reread = deferred<Response>();
    const user2 = { userId: "user_2", linkedAt, verified: false };
    const user3 = { userId: "user_3", linkedAt, verified: false };
    await openLinks({
      pseudonymLinks: () =>
        linkReads().length > 1 ? reread.promise : json(200, { links: [user2, user3], claims: [] }),
      clearPseudonymLink: (userId) =>
        userId === "user_3" ? json(404, { error: "No link to clear" }) : noContent(),
    });
    // user_3's 404 reads the links again; that read is held while Grace's link is cleared.
    await userEvent.click(clearOf("user_3"));
    expect(await row("user_3").findByRole("alert")).toHaveTextContent(
      "This person has no laptop link any more.",
    );
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    await userEvent.click(clearOf(GRACE));
    await vi.waitFor(() => expect(row(GRACE).queryByText(MARKED)).not.toBeInTheDocument());

    // Clerk answered the read before Grace's clear, so it still lists her; and user_3 has linked again since.
    reread.resolve(json(200, { links: [user2, user3], claims: [] }));
    expect(await row("user_3").findByText(MARKED)).toBeInTheDocument();
    expect(row("user_3").queryByRole("alert")).not.toBeInTheDocument();
    expect(row(GRACE).queryByText(MARKED)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: `Clear link for ${GRACE}` }),
    ).not.toBeInTheDocument();
  });

  it("a person whose link was cleared here shows linked again once a links read asked after the clear lists them (#849 review)", async () => {
    const user2 = { userId: "user_2", linkedAt, verified: false };
    const user3 = { userId: "user_3", linkedAt, verified: false };
    await openLinks({
      pseudonymLinks: () =>
        linkReads().length > 1
          ? json(200, { links: [user2], claims: [] })
          : json(200, { links: [user2, user3], claims: [] }),
      clearPseudonymLink: (userId) =>
        userId === "user_3" ? json(404, { error: "No link to clear" }) : noContent(),
    });
    await userEvent.click(clearOf(GRACE));
    await vi.waitFor(() => expect(row(GRACE).queryByText(MARKED)).not.toBeInTheDocument());

    // user_3's 404 reads the links again, after Grace's clear: she has linked again since (a Guard Local login).
    await userEvent.click(clearOf("user_3"));
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    expect(await row(GRACE).findByText(MARKED)).toBeInTheDocument();
    expect(clearOf(GRACE)).toBeInTheDocument();
  });

  it("a refused clear's line goes once the Role isn't Admin, and doesn't come back when it's Admin again", async () => {
    const props = await openLinks({
      clearPseudonymLink: () => json(502, { error: "Clerk couldn't be reached" }),
    });
    await userEvent.click(clearOf(GRACE));
    await row(GRACE).findByRole("alert");

    props.showAs("lead");
    await vi.waitFor(() => expect(screen.queryByText(MARKED)).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    props.showAs("admin");
    expect(await row(GRACE).findByText(MARKED)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    [
      "a 502",
      () => json(502, { error: "Clerk couldn't be reached, so the link wasn't cleared" }),
      "Clerk couldn't be reached, so the link wasn't cleared. Try again.",
    ],
    [
      "a 403 coded no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering. Try again.",
    ],
  ])(
    "on %s, says so under Clear link, keeps the marker, and Clear link sends again",
    async (_, refusal, line) => {
      const answers = [refusal, () => noContent()];
      await openLinks({ clearPseudonymLink: () => answers.shift()!() });
      await userEvent.click(clearOf(GRACE));

      const alert = await row(GRACE).findByRole("alert");
      expect(alert).toHaveTextContent(line);
      expect(
        clearOf(GRACE).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(row(GRACE).getByText(MARKED)).toBeInTheDocument();
      expect(clearOf(GRACE)).not.toHaveAttribute("aria-busy");

      await userEvent.click(clearOf(GRACE));
      await vi.waitFor(() => expect(screen.queryByText(MARKED)).not.toBeInTheDocument());
      expect(clears()).toHaveLength(2);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("on a 403, says only an Admin clears laptop links in the page notice, and asks again for the person's Role", async () => {
    const props = await openLinks(
      { clearPseudonymLink: () => json(403, { error: "Your Role can't do this" }) },
      "lead",
    );
    await userEvent.click(clearOf(GRACE));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin clears laptop links.",
    );
    expect(props.refreshMe).toHaveBeenCalledOnce();
    // Asked again, the Role is Lead: the marker and Clear link go with it.
    await vi.waitFor(() => expect(screen.queryByText(MARKED)).not.toBeInTheDocument());
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("when the links read fails, the table still shows, with a line and Retry above it; Retry shows the links", async () => {
    const answers = [() => Promise.reject(new TypeError("Failed to fetch")), graceLinked];
    renderPeople("admin", { pseudonymLinks: () => answers.shift()!() });

    const failed = await screen.findByText("Couldn't load the laptop links.");
    const table = screen.getByRole("table", { name: "In the Team" });
    expect(failed.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("combobox", { name: `Role for ${GRACE}` })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Retry loading the laptop links" }));
    expect(await row(GRACE).findByText(MARKED)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load the laptop links.")).not.toBeInTheDocument();
  });

  it("when the links read again after Retry gets no answer again, Retry pressed from the keyboard keeps focus (#714)", async () => {
    renderPeople("admin", { pseudonymLinks: noAnswer });
    await screen.findByText("Couldn't load the laptop links.");

    act(() => screen.getByRole("button", { name: "Retry loading the laptop links" }).focus());
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    const retry = await screen.findByRole("button", { name: "Retry loading the laptop links" });
    await vi.waitFor(() => expect(retry).not.toHaveAttribute("aria-busy"));
    expect(screen.getByText("Couldn't load the laptop links.")).toBeInTheDocument();
    expect(document.activeElement).toBe(retry);
  });

  it.each<[string, () => Response, string, boolean]>([
    [
      "a 502",
      () => json(502, { error: "Clerk couldn't be reached" }),
      "Clerk couldn't be reached, so the laptop links weren't listed.",
      true,
    ],
    [
      "a 403 coded no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
      false,
    ],
  ])(
    "when the links read gets %s, the table still shows, with its own words above it",
    async (_, refusal, line, retry) => {
      renderPeople("admin", { pseudonymLinks: refusal });

      const said = await screen.findByText(line);
      const table = screen.getByRole("table", { name: "In the Team" });
      expect(said.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        screen.queryAllByRole("button", { name: "Retry loading the laptop links" }),
      ).toHaveLength(retry ? 1 : 0);
    },
  );

  it("when the links read is refused for not being an Admin, says so in the page notice and asks again for the Role", async () => {
    const props = renderPeople("admin", {
      pseudonymLinks: () => json(403, { error: "Your Role can't do this" }),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("Only an Admin sees laptop links.");
    // The notice renders from the refused read; the Role is asked for in the effect after that render, so wait (#683).
    await vi.waitFor(() => expect(props.refreshMe).toHaveBeenCalledOnce());
    expect(screen.getByRole("table", { name: "In the Team" })).toBeInTheDocument();
  });
});

describe("Verified links and pending claims (story 7, #849)", () => {
  const GRACE = "grace@example.com";
  const claimedAt = "2026-11-28T14:00:00.000Z";
  const MARKED = /^Laptop linked on/;
  const CLAIMED = /^Laptop login on/;
  /** Grace's claim to the user name Ada typed in, as `GET /api/team/pseudonym-links` sends it. */
  const graceClaims = (heldBy: string | null = "user_1") =>
    json(200, {
      links: heldBy === "user_1" ? [{ userId: "user_1", linkedAt, verified: false }] : [],
      claims: [{ userId: "user_2", claimedAt, heldBy }],
    });
  /** After the confirm: Grace's link, verified, and none for Ada. */
  const graceConfirmed = () =>
    json(200, { links: [{ userId: "user_2", linkedAt: claimedAt, verified: true }], claims: [] });
  const confirmOf = (name: string) =>
    screen.getByRole("button", { name: `Confirm link for ${name}` });
  const linkReads = () => callsTo("/api/team/pseudonym-links");
  const confirms = () => callsTo("/api/team/members/user_2/pseudonym-claim");

  /** As renderPeople for an Admin with Grace's claim (unless `routes` says otherwise), once her Confirm link shows. */
  async function openClaims(routes: Routes = {}, roleOnRefresh?: Role) {
    const props = renderPeople(
      "admin",
      { pseudonymLinks: () => graceClaims(), ...routes },
      roleOnRefresh,
    );
    await screen.findByRole("button", { name: `Confirm link for ${GRACE}` });
    return props;
  }

  it("a typed link reads ', unverified' after its date and a verified one doesn't, with Clear link on both", async () => {
    renderPeople("admin", {
      pseudonymLinks: () =>
        json(200, {
          links: [
            { userId: "user_2", linkedAt, verified: false },
            { userId: "user_3", linkedAt, verified: true },
          ],
          claims: [],
        }),
    });
    await screen.findAllByText(MARKED);

    expect(row(GRACE).getByText(MARKED)).toHaveTextContent(
      new RegExp(`^Laptop linked on ${dayWords(linkedAt)}, unverified$`),
    );
    expect(row("user_3").getByText(MARKED)).toHaveTextContent(
      new RegExp(`^Laptop linked on ${dayWords(linkedAt)}$`),
    );
    expect(row(GRACE).getByRole("button", { name: `Clear link for ${GRACE}` })).toBeInTheDocument();
    expect(
      row("user_3").getByRole("button", { name: "Clear link for user_3" }),
    ).toBeInTheDocument();
  });

  it("a pending claim names the person holding the user name, with Confirm link named for the claimant", async () => {
    await openClaims();

    expect(row(GRACE).getByText(CLAIMED)).toHaveTextContent(
      `Laptop login on ${dayWords(claimedAt)} claims a user name Ada Lovelace has linked`,
    );
    const confirm = confirmOf(GRACE);
    expect(confirm).toHaveTextContent(/^Confirm link$/);
    expect(confirm).toHaveClass("secondary");
    // Ada's typed link is shown unchanged beside the claim.
    expect(row("Ada Lovelace").getByText(MARKED)).toHaveTextContent(/, unverified$/);
    expect(row("Ada Lovelace").queryByText(CLAIMED)).not.toBeInTheDocument();
  });

  it("a claim whose user name nobody holds now says so", async () => {
    await openClaims({ pseudonymLinks: () => graceClaims(null) });

    expect(row(GRACE).getByText(CLAIMED)).toHaveTextContent(
      `Laptop login on ${dayWords(claimedAt)} claims a user name nobody has linked now`,
    );
  });

  it("once the holder's link is cleared here, the claim says nobody has linked the user name now (#849 review)", async () => {
    await openClaims({ clearPseudonymLink: () => noContent() });
    await userEvent.click(screen.getByRole("button", { name: "Clear link for Ada Lovelace" }));

    await vi.waitFor(() => expect(row("Ada Lovelace").queryByText(MARKED)).not.toBeInTheDocument());
    expect(row(GRACE).getByText(CLAIMED)).toHaveTextContent(
      `Laptop login on ${dayWords(claimedAt)} claims a user name nobody has linked now`,
    );
  });

  it("a refused confirm's line doesn't show under a later claim, once a links read listed no claim of the person's (#849 review)", async () => {
    const laterClaim = "2026-11-29T10:00:00.000Z";
    const adaLinked = { userId: "user_1", linkedAt, verified: false };
    const reread = deferred<Response>();
    const reads = [
      () => graceClaims(),
      // Read again after the name_taken (held until the line is seen): Grace's claim has gone.
      () => reread.promise,
      // Read again after Ada's 404: Grace's laptop logged in again, a new claim.
      () =>
        json(200, {
          links: [],
          claims: [{ userId: "user_2", claimedAt: laterClaim, heldBy: null }],
        }),
    ];
    await openClaims({
      pseudonymLinks: () => reads.shift()!(),
      confirmPseudonymClaim: () =>
        json(409, {
          error:
            "Someone else in the Team has just linked that user name, so the claim stays pending",
          code: "name_taken",
        }),
      clearPseudonymLink: () => json(404, { error: "No link to clear" }),
    });
    await userEvent.click(confirmOf(GRACE));
    await row(GRACE).findByRole("alert");
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    reread.resolve(json(200, { links: [adaLinked], claims: [] }));
    await vi.waitFor(() => expect(row(GRACE).queryByText(CLAIMED)).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "Clear link for Ada Lovelace" }));
    expect(await row(GRACE).findByText(CLAIMED)).toHaveTextContent(dayWords(laterClaim));
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a refused clear's line under a typed link goes once a confirm gives the person a verified link (#849 review)", async () => {
    const graceTyped = { userId: "user_2", linkedAt, verified: false };
    await openClaims({
      pseudonymLinks: () =>
        linkReads().length > 1
          ? graceConfirmed()
          : json(200, {
              links: [{ userId: "user_1", linkedAt, verified: false }, graceTyped],
              claims: [{ userId: "user_2", claimedAt, heldBy: "user_1" }],
            }),
      clearPseudonymLink: () => json(502, { error: "Clerk couldn't be reached" }),
      confirmPseudonymClaim: () => noContent(),
    });
    await userEvent.click(screen.getByRole("button", { name: `Clear link for ${GRACE}` }));
    await row(GRACE).findByRole("alert");

    await userEvent.click(confirmOf(GRACE));
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    expect(await row(GRACE).findByText(MARKED)).toHaveTextContent(
      new RegExp(`^Laptop linked on ${dayWords(claimedAt)}$`),
    );
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each<Role>(["member", "lead"])(
    "a %s sees no pending claim and no Confirm link",
    async (role) => {
      renderPeople(role, { pseudonymLinks: () => graceClaims() });
      await screen.findByRole("table");

      expect(screen.queryByText(CLAIMED)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Confirm link/ })).not.toBeInTheDocument();
    },
  );

  it("while a confirm runs, Confirm link is busy, keeps focus, and a second press sends nothing; confirmed, the links are read again and the rows show it", async () => {
    const answer = deferred<Response>();
    await openClaims({
      pseudonymLinks: () => (linkReads().length > 1 ? graceConfirmed() : graceClaims()),
      confirmPseudonymClaim: () => answer.promise,
    });
    const confirm = confirmOf(GRACE);
    await userEvent.click(confirm);
    await vi.waitFor(() => expect(confirms()).toHaveLength(1));

    expect(confirm).toHaveAttribute("aria-busy", "true");
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).toBeEnabled();
    expect(confirm).toHaveFocus();
    await userEvent.click(confirm);
    await userEvent.keyboard("{Enter}");
    expect(confirms()).toHaveLength(1);

    answer.resolve(noContent());
    expect(await row(GRACE).findByText(MARKED)).toHaveTextContent(
      new RegExp(`^Laptop linked on ${dayWords(claimedAt)}$`),
    );
    expect(linkReads()).toHaveLength(2);
    expect(screen.queryByText(CLAIMED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Confirm link/ })).not.toBeInTheDocument();
    expect(row("Ada Lovelace").queryByText(MARKED)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("on a 404, says under it the person has no laptop link waiting any more, and the links are read again", async () => {
    await openClaims({
      pseudonymLinks: () =>
        linkReads().length > 1 ? json(200, { links: [], claims: [] }) : graceClaims(),
      confirmPseudonymClaim: () => json(404, { error: "No pending claim to confirm" }),
    });
    await userEvent.click(confirmOf(GRACE));

    expect(await row(GRACE).findByRole("alert")).toHaveTextContent(
      "This person has no laptop link waiting any more.",
    );
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    await vi.waitFor(() => expect(screen.queryByText(CLAIMED)).not.toBeInTheDocument());
    expect(row(GRACE).getByRole("alert")).toHaveTextContent(
      "This person has no laptop link waiting any more.",
    );
  });

  it("on a 409 coded name_taken, says someone else linked the user name first, and the links are read again", async () => {
    await openClaims({
      confirmPseudonymClaim: () =>
        json(409, {
          error:
            "Someone else in the Team has just linked that user name, so the claim stays pending",
          code: "name_taken",
        }),
    });
    await userEvent.click(confirmOf(GRACE));

    const alert = await row(GRACE).findByRole("alert");
    expect(alert).toHaveTextContent(
      "Someone else in the Team has just linked that user name, so the claim stays pending.",
    );
    expect(
      confirmOf(GRACE).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await vi.waitFor(() => expect(linkReads()).toHaveLength(2));
    expect(row(GRACE).getByText(CLAIMED)).toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    [
      "a 502",
      () => json(502, { error: "Clerk couldn't be reached, so the claim wasn't confirmed" }),
      "Clerk couldn't be reached, so the claim wasn't confirmed. Try again.",
    ],
    [
      "a 403 coded no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "a 409 coded team_not_opened",
      () => json(409, TEAM_NOT_CREATED),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a 429",
      () => json(429, { error: "limit" }, { "Retry-After": "61" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering. Try again.",
    ],
  ])(
    "on %s, says so under Confirm link, keeps the claim, and Confirm link sends again",
    async (_, refusal, line) => {
      const answers = [refusal, () => noContent()];
      await openClaims({ confirmPseudonymClaim: () => answers.shift()!() });
      await userEvent.click(confirmOf(GRACE));

      const alert = await row(GRACE).findByRole("alert");
      expect(alert).toHaveTextContent(line);
      expect(
        confirmOf(GRACE).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(row(GRACE).getByText(CLAIMED)).toBeInTheDocument();
      expect(confirmOf(GRACE)).not.toHaveAttribute("aria-busy");

      await userEvent.click(confirmOf(GRACE));
      await vi.waitFor(() => expect(confirms()).toHaveLength(2));
      await vi.waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    },
  );

  it("on a 403, says only an Admin confirms laptop links in the page notice, and asks again for the person's Role", async () => {
    const props = await openClaims(
      { confirmPseudonymClaim: () => json(403, { error: "Your Role can't do this" }) },
      "lead",
    );
    await userEvent.click(confirmOf(GRACE));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin confirms laptop links.",
    );
    expect(props.refreshMe).toHaveBeenCalledOnce();
    // Asked again, the Role is Lead: the claim and Confirm link go with it.
    await vi.waitFor(() => expect(screen.queryByText(CLAIMED)).not.toBeInTheDocument());
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Laptop profiles (story 2, #818)", () => {
  const GRACE = "grace@example.com";
  const LAPTOPS = "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11";
  const CONTRACTORS = "5a1d2b63-7a1f-4e9f-8a4b-1c7a3d0e2f22";
  const aProfile = (id: string, name: string) => ({
    id,
    name,
    agents: ["claude-code"],
    mode: "flag",
    allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
    langfuseHost: "https://cloud.langfuse.com",
  });
  /** Two profiles, oldest first; Grace has the first. */
  const twoProfiles = () =>
    json(200, {
      profiles: [aProfile(LAPTOPS, "Kauri laptops"), aProfile(CONTRACTORS, "Contractors")],
      assignments: [{ userId: "user_2", laptopProfileId: LAPTOPS }],
      standingAcceptances: [],
    });
  const OPTIONS = ["No Laptop profile", "Kauri laptops", "Contractors"];
  const profileReads = () => callsTo("/api/team/laptop-profiles");
  const assignments = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/laptop-profile"));
  const pickerOf = (name: string) =>
    screen.getByRole("combobox", { name: `Laptop profile for ${name}` });
  const optionWords = (select: HTMLElement) =>
    within(select)
      .getAllByRole("option")
      .map((o) => o.textContent);
  /** Lets every answer already given land: a control that isn't shown can't be waited for. */
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  /** As renderPeople for an Admin with the two profiles (unless `routes` says otherwise), once Grace's picker shows. */
  async function openProfiles(routes: Routes = {}, roleOnRefresh?: Role) {
    const props = renderPeople("admin", { laptopProfiles: twoProfiles, ...routes }, roleOnRefresh);
    await screen.findByRole("combobox", { name: `Laptop profile for ${GRACE}` });
    return props;
  }

  it.each<Role>(["member", "lead"])(
    "a %s's page shows no profile control and never asks for the profiles",
    async (role) => {
      renderPeople(role, { laptopProfiles: twoProfiles });
      await screen.findByRole("table");
      await settle();

      expect(screen.queryByRole("combobox", { name: /Laptop profile/ })).not.toBeInTheDocument();
      expect(profileReads()).toHaveLength(0);
    },
  );

  it("an Admin's page with no profiles in the Team shows no profile control, in the form or the rows", async () => {
    renderPeople("admin", {
      laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
    });
    await screen.findByRole("table");
    await vi.waitFor(() => expect(profileReads()).toHaveLength(1));
    await settle();

    expect(screen.queryByRole("combobox", { name: /Laptop profile/ })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: `Role for ${GRACE}` })).toBeInTheDocument();
  });

  it("each row has a labelled Laptop profile select under the Role picker, the person's own profile chosen", async () => {
    await openProfiles();

    const grace = pickerOf(GRACE);
    expect(optionWords(grace)).toEqual(OPTIONS);
    expect(grace).toHaveDisplayValue("Kauri laptops");
    expect(pickerOf("Ada Lovelace")).toHaveDisplayValue("No Laptop profile");
    expect(pickerOf("user_3")).toHaveDisplayValue("No Laptop profile");
    // Its visible label, in the Role cell after the Role picker.
    const role = row(GRACE).getByRole("combobox", { name: `Role for ${GRACE}` });
    expect(grace.closest("label")).toHaveTextContent(/^Laptop profile/);
    expect(grace.closest("td")).toBe(role.closest("td"));
    expect(role.compareDocumentPosition(grace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(profileReads()).toHaveLength(1);
  });

  it("a pick sends the profile's id, and No Laptop profile sends null; each shows without a reload", async () => {
    const sent: [string, unknown][] = [];
    await openProfiles({
      assignLaptopProfile: (userId, body) => (sent.push([userId, body]), noContent()),
    });

    await userEvent.selectOptions(pickerOf("Ada Lovelace"), "Contractors");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await userEvent.selectOptions(pickerOf(GRACE), "No Laptop profile");
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    expect(sent).toEqual([
      ["user_1", { laptopProfileId: CONTRACTORS }],
      ["user_2", { laptopProfileId: null }],
    ]);
    // People's give replaces whatever the person holds: only Setup's asks only if none is held (#1247).
    for (const [, body] of sent) expect(body).not.toHaveProperty("onlyIfNoneHeld");
    await vi.waitFor(() => expect(pickerOf(GRACE)).not.toHaveAttribute("aria-busy"));
    expect(pickerOf("Ada Lovelace")).toHaveDisplayValue("Contractors");
    expect(pickerOf(GRACE)).toHaveDisplayValue("No Laptop profile");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(profileReads()).toHaveLength(1);
  });

  it("while a pick runs, the select is busy, keeps focus, and a second pick sends nothing", async () => {
    const answer = deferred<Response>();
    await openProfiles({ assignLaptopProfile: () => answer.promise });
    const grace = pickerOf(GRACE);
    await userEvent.selectOptions(grace, "Contractors");
    await vi.waitFor(() => expect(assignments()).toHaveLength(1));

    expect(grace).toHaveAttribute("aria-busy", "true");
    expect(grace).toHaveAttribute("aria-disabled", "true");
    expect(grace).toBeEnabled();
    expect(grace).toHaveFocus();
    expect(grace).toHaveDisplayValue("Contractors");
    await userEvent.selectOptions(grace, "No Laptop profile");
    expect(assignments()).toHaveLength(1);

    answer.resolve(noContent());
    await vi.waitFor(() => expect(grace).not.toHaveAttribute("aria-busy"));
    expect(grace).toHaveDisplayValue("Contractors");
  });

  // The label's `data-shown` holds the shown option's words, which its unseen `::after` sizes the cell by (#1594).
  describe("the select's label holds the shown option's words", () => {
    const shownOf = (name: string) => pickerOf(name).closest("label");

    it("the chosen profile's name, and No Laptop profile for none", async () => {
      await openProfiles();

      expect(shownOf(GRACE)).toHaveAttribute("data-shown", "Kauri laptops");
      expect(shownOf("Ada Lovelace")).toHaveAttribute("data-shown", "No Laptop profile");
    });

    it("No Laptop profile for a profile the list no longer holds", async () => {
      await openProfiles({
        laptopProfiles: () =>
          json(200, {
            profiles: [aProfile(LAPTOPS, "Kauri laptops")],
            assignments: [{ userId: "user_2", laptopProfileId: CONTRACTORS }],
            standingAcceptances: [],
          }),
      });

      expect(pickerOf(GRACE)).toHaveDisplayValue("No Laptop profile");
      expect(shownOf(GRACE)).toHaveAttribute("data-shown", "No Laptop profile");
    });

    it("the pending pick's name while it runs", async () => {
      const answer = deferred<Response>();
      await openProfiles({ assignLaptopProfile: () => answer.promise });
      await userEvent.selectOptions(pickerOf(GRACE), "Contractors");
      await vi.waitFor(() => expect(assignments()).toHaveLength(1));

      expect(pickerOf(GRACE)).toHaveAttribute("aria-busy", "true");
      expect(shownOf(GRACE)).toHaveAttribute("data-shown", "Contractors");

      answer.resolve(noContent());
      await vi.waitFor(() => expect(pickerOf(GRACE)).not.toHaveAttribute("aria-busy"));
      expect(shownOf(GRACE)).toHaveAttribute("data-shown", "Contractors");
    });
  });

  it("a refusal 404 No such member clears the row's line, says the person left in the page notice, reads the people again, and puts the select back", async () => {
    await openProfiles({ assignLaptopProfile: () => json(404, { error: "No such member" }) });
    await userEvent.selectOptions(pickerOf(GRACE), "Contractors");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This person is no longer in the Team.",
    );
    await vi.waitFor(() => expect(callsTo("/api/team/members")).toHaveLength(2));
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
    expect(pickerOf(GRACE)).toHaveDisplayValue("Kauri laptops");
  });

  it("a refusal 404 for a profile no longer in the Team says so under the select, reads the profiles again, and puts the select back", async () => {
    await openProfiles({
      assignLaptopProfile: () => json(404, { error: NO_SUCH_LAPTOP_PROFILE }),
    });
    await userEvent.selectOptions(pickerOf(GRACE), "Contractors");

    const line = await row(GRACE).findByRole("alert");
    expect(line).toHaveTextContent("This Laptop profile is no longer in your Team.");
    expect(
      pickerOf(GRACE).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await vi.waitFor(() => expect(profileReads()).toHaveLength(2));
    expect(pickerOf(GRACE)).toHaveDisplayValue("Kauri laptops");
  });

  it("a refusal 403 says only an Admin gives Laptop profiles in the page notice, and asks again for the Role", async () => {
    const props = await openProfiles(
      { assignLaptopProfile: () => json(403, { error: "Your Role can't do this" }) },
      "lead",
    );
    await userEvent.selectOptions(pickerOf(GRACE), "Contractors");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin gives Laptop profiles.",
    );
    expect(props.refreshMe).toHaveBeenCalledOnce();
    // Asked again, the Role is Lead: the profile controls go with it.
    await vi.waitFor(() =>
      expect(screen.queryByRole("combobox", { name: /Laptop profile/ })).not.toBeInTheDocument(),
    );
    expect(row(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ["no answer", noAnswer, "Warden's server isn't answering. Try again."],
    [
      "a 403 coded no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "a 409 coded team_not_opened",
      () => json(409, TEAM_NOT_CREATED),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "a 429",
      () => json(429, { error: "limit" }, { "Retry-After": "61" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
  ])(
    "a refusal %s says so under the select in the Role change's words, and puts the select back",
    async (_, refusal, words) => {
      await openProfiles({ assignLaptopProfile: refusal });
      await userEvent.selectOptions(pickerOf(GRACE), "Contractors");

      expect(await row(GRACE).findByRole("alert")).toHaveTextContent(words);
      expect(pickerOf(GRACE)).toHaveDisplayValue("Kauri laptops");
      expect(pickerOf(GRACE)).not.toHaveAttribute("aria-busy");
    },
  );

  it("when the profiles read gets no answer, the table stays without profile controls, with a line and Retry above it; Retry's answer moves focus to the table", async () => {
    const answers = [noAnswer, twoProfiles];
    renderPeople("admin", { laptopProfiles: () => answers.shift()!() });

    const failed = await screen.findByText("Couldn't load the Laptop profiles.");
    const table = screen.getByRole("table", { name: "In the Team" });
    expect(failed.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /Laptop profile/ })).not.toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry loading the Laptop profiles" });
    expect(retry.parentElement).toHaveClass(ABOVE_TABLE);

    await userEvent.click(retry);
    expect(
      await screen.findByRole("combobox", { name: `Laptop profile for ${GRACE}` }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load the Laptop profiles.")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole("table", { name: "In the Team" })).toHaveFocus(),
    );
  });

  it("when the profiles read is refused for not being an Admin, says so in the page notice and asks again for the Role", async () => {
    const props = renderPeople("admin", {
      laptopProfiles: () => json(403, { error: "Your Role can't do this" }),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin sees Laptop profiles.",
    );
    await vi.waitFor(() => expect(props.refreshMe).toHaveBeenCalledOnce());
    expect(screen.getByRole("table", { name: "In the Team" })).toBeInTheDocument();
  });

  it("when the profiles read is refused with no_team, says to choose a Team above the table, and asks nothing about the Role", async () => {
    const props = renderPeople("admin", {
      laptopProfiles: () => json(403, { error: "Choose a Team first", code: "no_team" }),
    });

    expect(await screen.findByText("Choose a Team first, from the switcher above.")).toBeVisible();
    expect(screen.queryByText("Only an Admin sees Laptop profiles.")).not.toBeInTheDocument();
    expect(props.refreshMe).not.toHaveBeenCalled();
    expect(screen.getByRole("table", { name: "In the Team" })).toBeInTheDocument();
  });

  it.each<[string, () => Response, RegExp]>([
    [
      "too many attempts",
      () => json(429, { error: "limit" }, { "Retry-After": "61" }),
      /Try again in 2 minutes/,
    ],
    [
      "no Team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      /^Choose a Team first, from the switcher above\.$/,
    ],
    [
      "the Team not opened",
      () => json(409, TEAM_NOT_CREATED),
      /^This Team wasn't set up on Warden\. Choose another Team in the Team switcher, or make one with New Team\. To join someone else's Team, ask its Admin for an Invitation\.$/,
    ],
  ])(
    "when the laptop links read and the profiles read are both refused for %s, the line shows once",
    async (_, refusal, words) => {
      renderPeople("admin", { pseudonymLinks: refusal, laptopProfiles: refusal });
      await screen.findByRole("table", { name: "In the Team" });
      await vi.waitFor(() => expect(profileReads()).toHaveLength(1));
      await vi.waitFor(() => expect(screen.getAllByText(words)).not.toHaveLength(0));
      await settle();

      expect(screen.getAllByText(words)).toHaveLength(1);
    },
  );

  it("a pick that answers while a profiles read is out stays shown when that read's older answer lands", async () => {
    // Read before Ada's pick: no one has a profile.
    const older = deferred<Response>();
    const answers = [twoProfiles, () => older.promise];
    await openProfiles({
      laptopProfiles: () => answers.shift()!(),
      assignLaptopProfile: (userId) =>
        userId === "user_2" ? json(404, { error: NO_SUCH_LAPTOP_PROFILE }) : noContent(),
    });
    // Grace's refusal reads the profiles again; Ada's pick answers before that read does.
    await userEvent.selectOptions(pickerOf(GRACE), "Contractors");
    await row(GRACE).findByRole("alert");
    await vi.waitFor(() => expect(profileReads()).toHaveLength(2));
    await userEvent.selectOptions(pickerOf("Ada Lovelace"), "Contractors");
    await vi.waitFor(() => expect(pickerOf("Ada Lovelace")).not.toHaveAttribute("aria-busy"));

    older.resolve(
      json(200, {
        profiles: [aProfile(LAPTOPS, "Kauri laptops"), aProfile(CONTRACTORS, "Contractors")],
        assignments: [],
        standingAcceptances: [],
      }),
    );
    // The older answer has landed: Grace's profile is gone in it.
    await vi.waitFor(() => expect(pickerOf(GRACE)).toHaveDisplayValue("No Laptop profile"));
    expect(pickerOf("Ada Lovelace")).toHaveDisplayValue("Contractors");
  });

  describe("in the invitation form", () => {
    const EMAIL = "karen@example.com";
    const invited = (body: unknown) => json(201, { id: "orginv_1", ...(body as object) });
    const sends = () => callsTo("/api/team/invitations").filter(([, i]) => i?.method === "POST");
    const formParts = () => within(screen.getByRole("form", { name: "Invite someone" }));

    it("shows no profile select when the Team has no profiles, and sends no laptopProfileId", async () => {
      const sent: unknown[] = [];
      renderPeople("admin", {
        laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
        invite: (body) => (sent.push(body), invited(body)),
      });
      await screen.findByRole("form", { name: "Invite someone" });
      await vi.waitFor(() => expect(profileReads()).toHaveLength(1));
      await settle();

      expect(
        formParts().queryByRole("combobox", { name: "Laptop profile" }),
      ).not.toBeInTheDocument();
      await userEvent.type(formParts().getByRole("textbox", { name: "Email address" }), EMAIL);
      await userEvent.click(formParts().getByRole("button", { name: "Send" }));
      await vi.waitFor(() => expect(sent).toEqual([{ emailAddress: EMAIL, role: "member" }]));
    });

    it("with profiles, a Laptop profile select sits between Role and Send, No Laptop profile chosen, and a send without one carries no laptopProfileId", async () => {
      const sent: unknown[] = [];
      await openProfiles({ invite: (body) => (sent.push(body), invited(body)) });
      const parts = formParts();
      const profile = parts.getByRole("combobox", { name: "Laptop profile" });
      const role = parts.getByRole("combobox", { name: "Role" });
      const send = parts.getByRole("button", { name: "Send" });

      expect(optionWords(profile)).toEqual(OPTIONS);
      expect(profile).toHaveDisplayValue("No Laptop profile");
      expect(role.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(profile.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      await userEvent.type(parts.getByRole("textbox", { name: "Email address" }), EMAIL);
      await userEvent.click(send);
      await vi.waitFor(() => expect(sent).toEqual([{ emailAddress: EMAIL, role: "member" }]));
    });

    it("sends the chosen profile's id as laptopProfileId, then sets the select back to No Laptop profile with the address", async () => {
      const sent: unknown[] = [];
      await openProfiles({ invite: (body) => (sent.push(body), invited(body)) });
      const parts = formParts();
      const email = parts.getByRole("textbox", { name: "Email address" });
      const profile = parts.getByRole("combobox", { name: "Laptop profile" });
      await userEvent.type(email, EMAIL);
      await userEvent.selectOptions(profile, "Contractors");
      await userEvent.click(parts.getByRole("button", { name: "Send" }));

      await screen.findByText(`Invitation sent to ${EMAIL}.`);
      expect(sent).toEqual([{ emailAddress: EMAIL, role: "member", laptopProfileId: CONTRACTORS }]);
      expect(email).toHaveValue("");
      expect(profile).toHaveDisplayValue("No Laptop profile");
    });

    it("a 404 for a profile no longer in the Team says so in the form's line and reads the profiles again", async () => {
      await openProfiles({ invite: () => json(404, { error: NO_SUCH_LAPTOP_PROFILE }) });
      const parts = formParts();
      await userEvent.type(parts.getByRole("textbox", { name: "Email address" }), EMAIL);
      await userEvent.selectOptions(
        parts.getByRole("combobox", { name: "Laptop profile" }),
        "Contractors",
      );
      await userEvent.click(parts.getByRole("button", { name: "Send" }));

      const line = await screen.findByRole("alert");
      expect(line).toHaveTextContent("This Laptop profile is no longer in your Team.");
      expect(line).toBe(screen.getByRole("form", { name: "Invite someone" }).nextElementSibling);
      await vi.waitFor(() => expect(profileReads()).toHaveLength(2));
      expect(sends()).toHaveLength(1);
    });

    it("a profile chosen in the form is still sent, and still shown, when a read of the profiles again gets no answer", async () => {
      const sent: unknown[] = [];
      const answers = [twoProfiles, noAnswer];
      await openProfiles({
        laptopProfiles: () => answers.shift()!(),
        // A row's refusal reads the profiles again, and that read gets no answer.
        assignLaptopProfile: () => json(404, { error: NO_SUCH_LAPTOP_PROFILE }),
        invite: (body) => (sent.push(body), invited(body)),
      });
      const parts = formParts();
      await userEvent.type(parts.getByRole("textbox", { name: "Email address" }), EMAIL);
      await userEvent.selectOptions(
        parts.getByRole("combobox", { name: "Laptop profile" }),
        "Contractors",
      );
      await userEvent.selectOptions(pickerOf(GRACE), "Contractors");
      await screen.findByText("Couldn't load the Laptop profiles.");

      expect(parts.getByRole("combobox", { name: "Laptop profile" })).toHaveDisplayValue(
        "Contractors",
      );
      await userEvent.click(parts.getByRole("button", { name: "Send" }));
      await screen.findByText(`Invitation sent to ${EMAIL}.`);
      expect(sent).toEqual([{ emailAddress: EMAIL, role: "member", laptopProfileId: CONTRACTORS }]);
    });
  });
});

describe("People's writes confirm the Team first (#603)", () => {
  const KAREN = {
    id: "orginv_karen",
    emailAddress: "karen@example.com",
    role: "lead",
    invitedAt: "2026-11-27T09:00:00.000Z",
  };

  // Each write: how to make it on the page, and where its refusal line shows.
  const writes: [string, () => Promise<HTMLElement>][] = [
    [
      "the Role change",
      async () => {
        await userEvent.selectOptions(
          await screen.findByRole("combobox", { name: "Role for grace@example.com" }),
          "Lead",
        );
        return screen.getByText("grace@example.com").closest("tr")!;
      },
    ],
    [
      "the invitation send",
      async () => {
        const form = await screen.findByRole("form", { name: "Invite someone" });
        await userEvent.type(
          within(form).getByRole("textbox", { name: "Email address" }),
          "lin@example.com",
        );
        await userEvent.click(within(form).getByRole("button", { name: "Send" }));
        return form.parentElement!;
      },
    ],
    [
      "the revoke",
      async () => {
        await userEvent.click(
          await screen.findByRole("button", { name: "Revoke the invitation to karen@example.com" }),
        );
        return screen.getByText("karen@example.com").closest("tr")!;
      },
    ],
  ];

  /** Clears Grace's laptop link. That it sends nothing past a refused Team check is members.test.ts's. */
  const clearGrace = () =>
    userEvent.click(screen.getByRole("button", { name: "Clear link for grace@example.com" }));

  const writeCalls = () =>
    fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET");

  /** As renderPeople for an Admin; the Team check answers `refusal` once People's own reads, checked too, have shown. */
  async function renderWith(refusal: () => Response) {
    let refusing = false;
    const props = renderPeople("admin", {
      me: () => (refusing ? refusal() : meIn("org_a")()),
      invitations: () => json(200, { invitations: [KAREN] }),
      changeRole: () => json(200, { userId: "user_2", role: "lead", joinedAt }),
      invite: (body) => json(201, { id: "orginv_lin", ...(body as object) }),
      revokeInvitation: () => noContent(),
      pseudonymLinks: () =>
        json(200, { links: [{ userId: "user_2", linkedAt, verified: false }], claims: [] }),
      clearPseudonymLink: () => noContent(),
    });
    await screen.findByRole("table", { name: "In the Team" });
    await screen.findByRole("button", { name: "Revoke the invitation to karen@example.com" });
    await screen.findByRole("button", { name: "Clear link for grace@example.com" });
    refusing = true;
    return props;
  }

  it.each(writes)(
    "%s shows the Team-not-opened words for the Team check's 409, and sends nothing",
    async (_, write) => {
      await renderWith(() =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        }),
      );
      const where = await write();

      expect(await within(where).findByRole("alert")).toHaveTextContent(
        "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
      );
      expect(writeCalls()).toHaveLength(0);
    },
  );

  // The invitation form's own 429 row already shows the line under the form; the Role change's and the revoke's are
  // the only ones under theirs.
  it.each(writes.filter(([name]) => name !== "the invitation send"))(
    "%s shows the wait for the Team check's 429, as too many sign-in attempts, and sends nothing",
    async (_, write) => {
      await renderWith(() => json(429, {}, { "Retry-After": "61" }));
      const where = await write();

      expect(await within(where).findByRole("alert")).toHaveTextContent(
        "Too many sign-in attempts. Try again in 2 minutes.",
      );
      expect(writeCalls()).toHaveLength(0);
    },
  );

  // The invitation send's and the revoke's own 401 cases already end the session through their sayShared; the Role
  // change has no 401 case of its own.
  it.each(writes.filter(([name]) => name === "the Role change"))(
    "%s ends the session for the Team check's 401, and sends nothing",
    async (_, write) => {
      const props = await renderWith(() => json(401, { error: "Not signed in" }));
      await write();

      await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
      expect(writeCalls()).toHaveLength(0);
    },
  );

  it.each<[string, () => Response, string]>([
    [
      "409",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
        }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "429",
      () => json(429, {}, { "Retry-After": "61" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
  ])(
    "the link clear says its line under Clear link for the Team check's %s",
    async (_, refusal, line) => {
      await renderWith(refusal);
      await clearGrace();

      expect(await row("grace@example.com").findByRole("alert")).toHaveTextContent(line);
    },
  );

  it("the link clear ends the session for the Team check's 401", async () => {
    const props = await renderWith(() => json(401, { error: "Not signed in" }));
    await clearGrace();

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
  });
});

describe("People in the app", () => {
  const header = () => within(screen.getByRole("banner"));

  function start(role: Role, routes: Routes = {}) {
    window.history.replaceState(null, "", "/people");
    serve({
      me: meIn("org_a", role),
      members: () => json(200, members({ user_1: role })),
      invitations: () => json(200, { invitations: [] }),
      pseudonymLinks: () => json(200, { links: [], claims: [] }),
      laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
      devices: () => json(200, { devices: [] }),
      ...routes,
    });
    render(<App />);
  }

  it("an Admin who makes themselves Lead sees Lead in the header and loses the pickers", async () => {
    let myRole: Role = "admin";
    start("admin", {
      // Grace is Admin too: the only Admin has no picker (#970).
      members: () => json(200, members({ user_1: myRole, user_2: "admin" })),
      me: () => meIn("org_a", myRole)(),
      changeRole: (_userId, body) => {
        myRole = (body as { role: Role }).role;
        return json(200, { userId: "user_1", role: myRole, joinedAt });
      },
    });
    expect(await header().findByText("Admin")).toBeInTheDocument();

    await pickRole(await screen.findByRole("combobox", { name: "Role for Ada Lovelace" }), "Lead");

    expect(await header().findByText("Lead")).toBeInTheDocument();
    // The app's first ask, the Team checks before the people, invitations, laptop links, Laptop profiles and Devices
    // reads, before the chat's read of the person's latest conversation and before the change, the ask again after it,
    // and the Team check before a Lead's Devices read (#896).
    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(10));
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(row("Ada Lovelace").getByText("Lead")).toBeInTheDocument();
  });

  it("when the list answers 401, ends the session", async () => {
    start("member", { members: () => json(401, { error: "Not signed in" }) });

    expect(await screen.findByText("Signing you out…")).toBeInTheDocument();
    expect(clerk.auth.signOut).toHaveBeenCalled();
  });
});
