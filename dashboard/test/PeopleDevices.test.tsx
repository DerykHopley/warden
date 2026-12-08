// People's Devices section (Guard Local spec #562, story 8; #896): a Lead or an Admin sees each Device with its person,
// kind, last seen and latest report, and an Admin changes a Device's kind with its select. PeoplePage renders alone,
// with spy props, against the fake API.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DeviceKind, Role, TeamDevicesBody } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayWords } from "../src/date-words.ts";
import { PeoplePage } from "../src/People.tsx";
import {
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
const ADA = "Ada Lovelace";
const GRACE = "grace@example.com";
const ADAS_DEVICE = "6b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const GRACES_DEVICE = "7c2f3d4e-5a6b-4c7d-9e8f-0a1b2c3d4e5f";
const LOGIN_ORG = "0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c";
const GUARD_HASH = "a".repeat(64);
const SAFEAGENTS_HASH = "b".repeat(64);
const lastSeenAt = "2026-12-01T10:00:00.000Z";
const receivedAt = "2026-11-30T08:00:00.000Z";

/** Ada's Personal device, never seen, with no report; Grace's Company device, seen, with a report. By person. */
const twoDevices = (): TeamDevicesBody => ({
  devices: [
    {
      id: ADAS_DEVICE,
      userId: "user_1",
      kind: "personal",
      createdAt: joinedAt,
      lastSeenAt: null,
      latestReport: null,
    },
    {
      id: GRACES_DEVICE,
      userId: "user_2",
      kind: "company",
      createdAt: joinedAt,
      lastSeenAt,
      latestReport: {
        receivedAt,
        report: {
          agents: [{ agent: "claude-code", login_org: LOGIN_ORG }],
          guard_local: { version: "0.2.0", sha256: GUARD_HASH },
          safeagents: { sha256: SAFEAGENTS_HASH },
          plugin: null,
        },
      },
    },
  ],
});

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = "sess_1";
  clerk.auth.orgId = "org_a";
  clerk.orgNames = { org_a: "Acme" };
  // user_1 has a name in Clerk, user_2 only an email.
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
      publicUserData: { userId: "user_2", firstName: null, lastName: null, identifier: GRACE },
    },
  ];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/**
 * Renders PeoplePage alone as `role` in org_a, with two people, /api/me, no invitations, links or Laptop profiles, and
 * the two Devices unless `routes` says otherwise. With `roleOnRefresh`, `refreshMe` renders the page again as that Role.
 */
function renderPeople(role: Role, routes: Routes = {}, roleOnRefresh?: Role) {
  serve({
    members: () =>
      json(200, {
        members: [
          { userId: "user_1", role, joinedAt },
          { userId: "user_2", role: "member", joinedAt },
        ],
      }),
    me: meIn("org_a", role),
    invitations: () => json(200, { invitations: [] }),
    pseudonymLinks: () => json(200, { links: [], claims: [] }),
    laptopProfiles: () => json(200, { profiles: [], assignments: [], standingAcceptances: [] }),
    devices: () => json(200, twoDevices()),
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
  };
}

const devicesTable = () => screen.getByRole("table", { name: "Devices" });
const deviceRow = (name: string) => {
  const tr = within(devicesTable()).getByText(name).closest("tr");
  if (tr === null) throw new Error(`${name} isn't in a Devices row`);
  return within(tr);
};
const kindOf = (name: string) =>
  screen.getByRole("combobox", { name: `Kind for ${name}'s Device` });
const deviceReads = () => callsTo("/api/team/devices");
const kindChanges = () =>
  fetchMock.mock.calls.filter(([url]) => /^\/api\/team\/devices\/[^/]+\/kind$/.test(String(url)));
/** Lets every answer already given land: a section that isn't shown can't be waited for. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
/** A call that ends with no answer at all. */
const noAnswer = () => Promise.reject(new TypeError("Failed to fetch"));

/** As renderPeople for an Admin, once the Devices table shows. */
async function openDevices(routes: Routes = {}, roleOnRefresh?: Role) {
  const props = renderPeople("admin", routes, roleOnRefresh);
  await screen.findByRole("table", { name: "Devices" });
  return props;
}

describe("People's Devices (story 8, #896)", () => {
  it.each<Role>(["admin", "lead"])(
    "a %s's page lists each Device under the people table with its person, kind, last seen and latest report",
    async (role) => {
      renderPeople(role);
      const heading = await screen.findByRole("heading", { level: 2, name: "Devices" });
      const table = devicesTable();
      const people = screen.getByRole("table", { name: "The Team's people" });
      expect(
        people.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // In the server's order: Ada's first.
      const rows = within(table).getAllByRole("row").slice(1);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent(ADA);
      expect(rows[1]).toHaveTextContent(GRACE);

      const ada = deviceRow(ADA);
      expect(ada.getByText("Not seen yet")).toBeInTheDocument();
      expect(ada.getByText("Not reported yet")).toBeInTheDocument();

      const grace = deviceRow(GRACE);
      expect(grace.getByText(dayWords(lastSeenAt))).toBeInTheDocument();
      expect(grace.getByText(`Reported on ${dayWords(receivedAt)}`)).toBeInTheDocument();
      expect(grace.getByText("Guard Local 0.2.0")).toBeInTheDocument();
      const org = grace.getByText(LOGIN_ORG);
      expect(org.tagName).toBe("CODE");
      expect(org.parentElement).toHaveTextContent(`Claude Code: signed in to org ${LOGIN_ORG}`);
      expect(grace.getByText("SafeAgents installed")).toBeInTheDocument();
      expect(grace.getByText("Plugin not installed")).toBeInTheDocument();
      // No hash is shown.
      expect(table).not.toHaveTextContent(GUARD_HASH);
      expect(table).not.toHaveTextContent(SAFEAGENTS_HASH);

      if (role === "admin") {
        expect(kindOf(ADA)).toHaveDisplayValue("Personal device");
        expect(kindOf(GRACE)).toHaveDisplayValue("Company device");
        expect(
          within(kindOf(GRACE))
            .getAllByRole("option")
            .map((o) => o.textContent),
        ).toEqual(["Company device", "Personal device"]);
      } else {
        // A Lead sees the kind as words, with no select.
        expect(screen.queryByRole("combobox", { name: /Device/ })).not.toBeInTheDocument();
        expect(ada.getByText("Personal device")).toBeInTheDocument();
        expect(grace.getByText("Company device")).toBeInTheDocument();
      }
    },
  );

  it("a Device whose agent is signed out says so", async () => {
    const signedOut = twoDevices();
    signedOut.devices[1]!.latestReport!.report.agents = [{ agent: "claude-code", login_org: null }];
    renderPeople("lead", { devices: () => json(200, signedOut) });

    await screen.findByRole("table", { name: "Devices" });
    expect(deviceRow(GRACE).getByText("Claude Code: signed out")).toBeInTheDocument();
  });

  it.each<Role>(["admin", "lead"])(
    "on a %s's page, a person's second Device of one kind is numbered (2) by when it was made, in its Person cell and its select's name, so the phone-width table tells them apart (#897)",
    async (role) => {
      const ADAS_SECOND = "9e4b5f6a-7c8d-4e9f-9a0b-2c3d4e5f6071";
      const [adas, graces] = twoDevices().devices;
      // Listed newest first: the number follows `createdAt`, not the list's order.
      const body: TeamDevicesBody = {
        devices: [
          { ...adas!, id: ADAS_SECOND, kind: "company", createdAt: "2026-11-25T09:00:00.000Z" },
          { ...adas!, kind: "company" },
          graces!,
        ],
      };
      renderPeople(role, { devices: () => json(200, body) });
      await screen.findByRole("table", { name: "Devices" });

      const persons = within(devicesTable())
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("cell")[0]?.textContent);
      expect(persons).toEqual([`${ADA} (2)`, ADA, GRACE]);
      if (role === "admin") {
        expect(
          within(devicesTable())
            .getAllByRole("combobox")
            .map((select) => select.getAttribute("aria-label")),
        ).toEqual([
          `Kind for ${ADA}'s Device (2)`,
          `Kind for ${ADA}'s Device`,
          `Kind for ${GRACE}'s Device`,
        ]);
      }
    },
  );

  it("an Admin's kind selects are named by the Device's place among all its person's Devices, either kind, so a Company and a Personal device of one person differ and a select keeps its name when its kind changes (#897)", async () => {
    const ADAS_COMPANY = "9e4b5f6a-7c8d-4e9f-9a0b-2c3d4e5f6071";
    const [adas, graces] = twoDevices().devices;
    // Ada's Personal device, then her newer Company device.
    const body = (newerKind: DeviceKind): TeamDevicesBody => ({
      devices: [
        adas!,
        { ...adas!, id: ADAS_COMPANY, kind: newerKind, createdAt: "2026-11-25T09:00:00.000Z" },
        graces!,
      ],
    });
    const reads = [() => json(200, body("company")), () => json(200, body("personal"))];
    await openDevices({ devices: () => reads.shift()!(), changeDeviceKind: () => noContent() });

    const names = () =>
      within(devicesTable())
        .getAllByRole("combobox")
        .map((select) => select.getAttribute("aria-label"));
    expect(names()).toEqual([
      `Kind for ${ADA}'s Device`,
      `Kind for ${ADA}'s Device (2)`,
      `Kind for ${GRACE}'s Device`,
    ]);

    const newer = screen.getByRole("combobox", { name: `Kind for ${ADA}'s Device (2)` });
    await userEvent.selectOptions(newer, "Personal device");
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    await settle();
    // Now her second Personal device: the Person cell's per-kind number shows, the select's name stays.
    expect(newer).toHaveDisplayValue("Personal device");
    expect(newer.closest("tr")?.querySelector("td")?.textContent).toBe(`${ADA} (2)`);
    expect(names()).toEqual([
      `Kind for ${ADA}'s Device`,
      `Kind for ${ADA}'s Device (2)`,
      `Kind for ${GRACE}'s Device`,
    ]);
  });

  it("a gone Device (a 404) doesn't count in its person's numbers, as Findings' names, read from the Team's list, don't (#897)", async () => {
    const ADAS_NEWER = "9e4b5f6a-7c8d-4e9f-9a0b-2c3d4e5f6071";
    const [adas] = twoDevices().devices;
    const older = { ...adas!, kind: "company" as const };
    const newer = { ...older, id: ADAS_NEWER, createdAt: "2026-11-25T09:00:00.000Z" };
    const reads = [
      () => json(200, { devices: [older, newer] }),
      () => json(200, { devices: [newer] }),
    ];
    await openDevices({
      devices: () => reads.shift()!(),
      changeDeviceKind: (id) =>
        id === ADAS_DEVICE ? json(404, { error: "No such Device" }) : noContent(),
    });
    await userEvent.selectOptions(kindOf(ADA), "Personal device");
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    await settle();

    // The gone row stays, with its line; the newer is her only Company device the Team lists: no "(2)".
    const persons = within(devicesTable())
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getAllByRole("cell")[0]?.textContent);
    expect(persons).toEqual([ADA, ADA]);
    expect(within(devicesTable()).getAllByRole("combobox")).toHaveLength(1);
    expect(kindOf(ADA)).toBeInTheDocument();
    expect(within(devicesTable()).getByRole("alert")).toHaveTextContent(
      "This Device is no longer in your Team.",
    );
  });

  it("a Member's page shows no Devices section and never asks for the Devices", async () => {
    renderPeople("member");
    await screen.findByRole("table", { name: "The Team's people" });
    await settle();

    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
    expect(deviceReads()).toHaveLength(0);
  });

  it("a Team with no Devices shows no Devices section", async () => {
    renderPeople("admin", { devices: () => json(200, { devices: [] }) });
    await screen.findByRole("table", { name: "The Team's people" });
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(1));
    await settle();

    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Devices" })).not.toBeInTheDocument();
  });

  it("an Admin's pick sends the kind once, the select busy with focus kept and a second pick sending nothing, then shows the new kind and reads the Devices again", async () => {
    const answer = deferred<Response>();
    // The read again waits, so the new kind shown is the pick's, not the server's list.
    const readAgain = deferred<Response>();
    const reads = [() => json(200, twoDevices()), () => readAgain.promise];
    const sent: [string, unknown][] = [];
    await openDevices({
      devices: () => reads.shift()!(),
      changeDeviceKind: (id, body) => {
        sent.push([id, body]);
        return answer.promise;
      },
    });
    const grace = kindOf(GRACE);
    await userEvent.selectOptions(grace, "Personal device");
    await vi.waitFor(() => expect(kindChanges()).toHaveLength(1));

    expect(kindChanges()[0]![1]?.method).toBe("PUT");
    expect(grace).toHaveAttribute("aria-busy", "true");
    expect(grace).toHaveAttribute("aria-disabled", "true");
    expect(grace).toBeEnabled();
    expect(grace).toHaveFocus();
    expect(grace).toHaveDisplayValue("Personal device");
    await userEvent.selectOptions(grace, "Company device");
    expect(kindChanges()).toHaveLength(1);

    answer.resolve(noContent());
    await vi.waitFor(() => expect(grace).not.toHaveAttribute("aria-busy"));
    expect(sent).toEqual([[GRACES_DEVICE, { kind: "personal" }]]);
    expect(kindOf(GRACE)).toHaveDisplayValue("Personal device");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    const changed = twoDevices();
    changed.devices[1]!.kind = "personal";
    readAgain.resolve(await json(200, changed));
    await settle();
    expect(kindOf(GRACE)).toHaveDisplayValue("Personal device");
  });

  it("a refusal 404 says the Device is no longer in the Team under the select, puts it back, and reads the Devices again", async () => {
    // The read again waits, so the select is seen put back before it goes.
    const readAgain = deferred<Response>();
    const adaOnly = (): TeamDevicesBody => ({ devices: [twoDevices().devices[0]!] });
    const reads = [
      () => json(200, twoDevices()),
      () => readAgain.promise,
      () => json(200, adaOnly()),
    ];
    await openDevices({
      devices: () => reads.shift()!(),
      changeDeviceKind: (id) =>
        id === GRACES_DEVICE ? json(404, { error: "No such Device" }) : noContent(),
    });
    await userEvent.selectOptions(kindOf(GRACE), "Personal device");

    const line = await deviceRow(GRACE).findByRole("alert");
    expect(line).toHaveTextContent("This Device is no longer in your Team.");
    expect(line).toHaveClass("row-message");
    expect(kindOf(GRACE)).toHaveDisplayValue("Company device");
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    readAgain.resolve(await json(200, adaOnly()));
    // Read again without it, its row stays with its line, the kind as words: nothing is left to change.
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: `Kind for ${GRACE}'s Device` }),
      ).not.toBeInTheDocument(),
    );
    expect(deviceRow(GRACE).getByRole("alert")).toHaveTextContent(
      "This Device is no longer in your Team.",
    );
    expect(deviceRow(GRACE).getByText("Company device")).toBeInTheDocument();

    // A fresh read (another Device's kind changed) leaves its row out.
    await userEvent.selectOptions(kindOf(ADA), "Company device");
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(3));
    await vi.waitFor(() =>
      expect(within(devicesTable()).queryByText(GRACE)).not.toBeInTheDocument(),
    );
  });

  it("a refusal 404 whose read again answers at once with no Device left keeps the section and the row's line, focus moving from the select to the line", async () => {
    const reads = [() => json(200, twoDevices()), () => json(200, { devices: [] })];
    await openDevices({
      devices: () => reads.shift()!(),
      changeDeviceKind: () => json(404, { error: "No such Device" }),
    });
    await userEvent.selectOptions(kindOf(GRACE), "Personal device");
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    await settle();

    expect(within(devicesTable()).queryByText(ADA)).not.toBeInTheDocument();
    const line = deviceRow(GRACE).getByRole("alert");
    expect(line).toHaveTextContent("This Device is no longer in your Team.");
    expect(line).toHaveFocus();
  });

  it("a Devices read again refused for the Role hides the kept table, though /api/me still says Admin", async () => {
    const reads = [
      () => json(200, twoDevices()),
      () => json(403, { error: "Your Role can't do this" }),
    ];
    const props = await openDevices({
      devices: () => reads.shift()!(),
      changeDeviceKind: () => noContent(),
    });
    await userEvent.selectOptions(kindOf(GRACE), "Personal device");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only a Lead or an Admin sees Devices.",
    );
    expect(props.refreshMe).toHaveBeenCalledOnce();
    expect(screen.queryByRole("table", { name: "Devices" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: /Device/ })).not.toBeInTheDocument();
  });

  it("a refusal 403 says only an Admin changes a Device's kind in the page notice, and asks again for the Role", async () => {
    const props = await openDevices(
      { changeDeviceKind: () => json(403, { error: "Your Role can't do this" }) },
      "lead",
    );
    await userEvent.selectOptions(kindOf(GRACE), "Personal device");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only an Admin changes a Device's kind.",
    );
    expect(screen.getByRole("alert")).toHaveClass("notice");
    expect(props.refreshMe).toHaveBeenCalledOnce();
    // Asked again, the Role is Lead: the selects go, and the kind shows as words.
    await vi.waitFor(() =>
      expect(screen.queryByRole("combobox", { name: /Device/ })).not.toBeInTheDocument(),
    );
    expect(deviceRow(GRACE).getByText("Company device")).toBeInTheDocument();
    expect(deviceRow(GRACE).queryByRole("alert")).not.toBeInTheDocument();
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
    "a refusal %s says so under the select in the shared words, and puts the select back",
    async (_, refusal, words) => {
      const props = await openDevices({ changeDeviceKind: refusal });
      await userEvent.selectOptions(kindOf(GRACE), "Personal device");

      const line = await deviceRow(GRACE).findByRole("alert");
      expect(line).toHaveTextContent(words);
      expect(line).toHaveClass("row-message");
      expect(kindOf(GRACE)).toHaveDisplayValue("Company device");
      expect(kindOf(GRACE)).not.toHaveAttribute("aria-busy");
      expect(props.refreshMe).not.toHaveBeenCalled();
    },
  );

  it("a row's line goes when the Role changes", async () => {
    const props = await openDevices({ changeDeviceKind: noAnswer });
    await userEvent.selectOptions(kindOf(GRACE), "Personal device");
    await deviceRow(GRACE).findByRole("alert");

    props.showAs("lead");
    await screen.findByRole("table", { name: "Devices" });
    expect(deviceRow(GRACE).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("when the Devices read gets no answer, says so with Retry in the section's place, the people table kept; Retry is busy while it asks and its answer moves focus to the Devices table", async () => {
    const second = deferred<Response>();
    const answers: (() => Response | Promise<Response>)[] = [noAnswer, () => second.promise];
    renderPeople("admin", { devices: () => answers.shift()!() });

    const failed = await screen.findByText("Couldn't load the Devices.");
    const people = screen.getByRole("table", { name: "The Team's people" });
    expect(people.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Devices" })).not.toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry loading the Devices" });

    await userEvent.click(retry);
    await vi.waitFor(() => expect(deviceReads()).toHaveLength(2));
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(retry);
    expect(deviceReads()).toHaveLength(2);

    second.resolve(json(200, twoDevices()));
    await vi.waitFor(() => expect(screen.getByRole("table", { name: "Devices" })).toHaveFocus());
    expect(screen.queryByText("Couldn't load the Devices.")).not.toBeInTheDocument();
  });

  it.each<[string, () => HTMLElement, () => Response | Promise<Response>]>([
    [
      "lists no one",
      () => screen.getByText("No one in this Team has opened Warden yet."),
      () => json(200, { members: [] }),
    ],
    ["gets no answer", () => screen.getByRole("heading", { level: 1, name: "People" }), noAnswer],
  ])(
    "when the people read %s, a Devices Retry that finds no Device moves focus to what the page still shows",
    async (_, target, members) => {
      const answers: (() => Response | Promise<Response>)[] = [
        noAnswer,
        () => json(200, { devices: [] }),
      ];
      renderPeople("admin", { members, devices: () => answers.shift()!() });

      await userEvent.click(
        await screen.findByRole("button", { name: "Retry loading the Devices" }),
      );
      await vi.waitFor(() => expect(target()).toHaveFocus());
      expect(screen.queryByText("Couldn't load the Devices.")).not.toBeInTheDocument();
    },
  );

  it.each<[string, () => Response | Promise<Response>]>([
    ["gets no answer", noAnswer],
    ["is still loading", () => new Promise<Response>(() => {})],
  ])("when the people read %s, a Lead's page still lists the Devices", async (_, members) => {
    renderPeople("lead", { members });

    expect(await screen.findByRole("table", { name: "Devices" })).toBeInTheDocument();
  });

  it("when the Devices read is refused for the Role, asks again for the Role, and the section goes once it's Member", async () => {
    const props = renderPeople(
      "lead",
      { devices: () => json(403, { error: "Your Role can't do this" }) },
      "member",
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only a Lead or an Admin sees Devices.",
    );
    await vi.waitFor(() => expect(props.refreshMe).toHaveBeenCalledOnce());
    expect(screen.getByRole("table", { name: "The Team's people" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
  });

  it("a refused read's line goes when the Role changes", async () => {
    const answers: (() => Response | Promise<Response>)[] = [
      noAnswer,
      () => json(200, twoDevices()),
    ];
    const props = renderPeople("admin", { devices: () => answers.shift()!() });
    await screen.findByText("Couldn't load the Devices.");

    props.showAs("lead");
    expect(await screen.findByRole("table", { name: "Devices" })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load the Devices.")).not.toBeInTheDocument();
  });
});
