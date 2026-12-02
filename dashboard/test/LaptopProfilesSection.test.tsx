// Setup's Laptop profiles section (Guard Local spec #562, story 1; #817): an Admin lists the Team's Laptop profiles,
// adds one and edits one, one form at a time; a Lead or a Member reads who sets them up. The section renders alone
// with spy props over the fake API; Setup's own tests place it and land on its anchor.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LaptopProfile, Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_ANSWERING, TEAM_NOT_OPENED, tryAgainIn } from "../src/api.ts";
import { LaptopProfilesSection } from "../src/LaptopProfilesSection.tsx";
import {
  authorizations,
  callsTo,
  deferred,
  fetchMock,
  json,
  meIn,
  serve,
  type Routes,
} from "./fake-api.ts";

const PATH = "/api/team/laptop-profiles";
const WAITING = "Asking Warden's server about Laptop profiles…";
const ADMIN_SETS_UP = "An Admin sets up Laptop profiles.";
const NONE_YET =
  "No Laptop profiles yet. Guard Local stays off on your Team's laptops until you add one.";
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";
const BLOCK_WORDS = "Block: flagged tool calls are stopped before they run.";
const KEEP_KEY = "Leave both empty to keep the stored Application key.";
const GONE = "This Laptop profile is no longer in your Team.";
const ONLY_ADMIN = "Only an Admin changes Laptop profiles.";
const ADD = "Add a Laptop profile";
const MAYBE_SAVED =
  "Warden's server didn't answer, so the Laptop profile may have been saved. Check the list before you try again.";
const NAME_TOO_LONG = "A Laptop profile's name can be at most 80 characters.";

const ORG_1 = "0b9e6a52-2c1d-4c8e-9f4a-1a2b3c4d5e6f";
const ORG_2 = "7f3e2d1c-0b9a-4876-a543-210fedcba987";

const laptops: LaptopProfile = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Kauri laptops",
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: [ORG_1],
  langfuseHost: "https://cloud.langfuse.com",
};
const contractors: LaptopProfile = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Contractors",
  agents: ["claude-code"],
  mode: "block",
  allowedOrgs: [ORG_1, ORG_2],
  langfuseHost: "https://langfuse.kauri.example",
};
const added: LaptopProfile = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Interns",
  agents: ["claude-code"],
  mode: "block",
  allowedOrgs: [ORG_1, ORG_2],
  langfuseHost: "https://cloud.langfuse.com",
};

const profilesOf =
  (...profiles: LaptopProfile[]) =>
  () =>
    json(200, { profiles, assignments: [], standingAcceptances: [] });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderSection(role: Role, routes: Routes = {}) {
  serve({
    // The Team check a save asks before it's sent: the session is in Kauri, as `me` says.
    me: meIn("org_kauri", role),
    laptopProfiles: profilesOf(laptops, contractors),
    ...routes,
  });
  const given = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_kauri", role, level: "quick" as const, firstVisit: false },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    roleChanged: vi.fn(),
    onAnswered: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  render(<LaptopProfilesSection {...given} />);
  return given;
}

const addButton = () => screen.getByRole("button", { name: ADD });
const editButton = (name: string) => screen.getByRole("button", { name: `Edit ${name}` });
const form = () => screen.getByRole("form");
const profileList = () => screen.getByRole("list", { name: "Laptop profiles" });
const nameField = () => within(form()).getByRole("textbox", { name: "Name" });
const modeField = () => within(form()).getByRole("combobox", { name: "Mode" });
const orgsField = () => within(form()).getByRole("textbox", { name: "Allowed Anthropic orgs" });
const hostField = () => within(form()).getByRole("textbox", { name: "Langfuse host" });
const publicKeyField = () => within(form()).getByRole("textbox", { name: "Public key" });
const secretKeyField = () => within(form()).getByLabelText("Secret key");
const save = () => within(form()).getByRole("button", { name: "Save" });
const cancel = () => within(form()).getByRole("button", { name: "Cancel" });
const sends = () =>
  fetchMock.mock.calls.filter(
    ([input, init]) =>
      String(input).startsWith(PATH) && (init?.method === "POST" || init?.method === "PUT"),
  );
const sent = () =>
  sends().map(([input, init]) => ({
    url: String(input),
    method: init?.method,
    body: JSON.parse(String(init?.body)) as unknown,
  }));

/** Opens Add's form and fills it with a Block profile of two orgs, padded with spaces and blank lines. */
async function fillAdd() {
  await userEvent.click(addButton());
  await userEvent.type(nameField(), "  Interns ");
  await userEvent.selectOptions(modeField(), "Block");
  await userEvent.type(orgsField(), ` ${ORG_1} {Enter}{Enter}  ${ORG_2}{Enter} `);
  await userEvent.type(hostField(), " https://cloud.langfuse.com ");
  await userEvent.type(publicKeyField(), " pk-lf-public ");
  await userEvent.type(secretKeyField(), " sk-lf-secret ");
}

describe("LaptopProfilesSection: a Lead or a Member", () => {
  it.each<Role>(["lead", "member"])(
    "tells a %s an Admin sets them up, and never asks for them",
    async (role) => {
      renderSection(role);

      expect(screen.getByText(ADMIN_SETS_UP)).toHaveClass("muted");
      expect(screen.queryByRole("button", { name: ADD })).toBeNull();
      // Nothing is asked later either: a tick for any effect to run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(callsTo(PATH)).toEqual([]);
    },
  );
});

describe("LaptopProfilesSection: an Admin's list", () => {
  it("shows the waiting line, then the empty line with Add, and tells Setup it has answered", async () => {
    const answer = deferred<Response>();
    const { onAnswered } = renderSection("admin", { laptopProfiles: () => answer.promise });

    expect(screen.getByText(WAITING)).toHaveClass("muted");
    expect(onAnswered).not.toHaveBeenCalled();
    answer.resolve(profilesOf()());

    expect(await screen.findByText(NONE_YET)).toHaveClass("muted");
    expect(addButton()).toHaveClass("primary");
    await vi.waitFor(() => expect(onAnswered).toHaveBeenCalledWith("laptop-profiles"));
  });

  it("lists each profile, oldest first, with each field in words and Edit named for it", async () => {
    renderSection("admin");

    const names = await screen.findAllByRole("heading", { level: 3 });
    expect(names.map((name) => name.textContent)).toEqual(["Kauri laptops", "Contractors"]);
    expect(addButton()).toHaveClass("primary");
    const [first, second] = names.map((name) => name.closest("li"));
    if (!first || !second) throw new Error("two entries");

    expect(within(first).getByText(FLAG_WORDS)).toBeInTheDocument();
    expect(within(first).getByText("Covers: Claude Code")).toBeInTheDocument();
    expect(within(first).getByText("Allowed orgs")).toBeInTheDocument();
    expect(within(first).getByText(ORG_1).tagName).toBe("CODE");
    expect(within(first).getByText("Langfuse")).toBeInTheDocument();
    expect(within(first).getByText("https://cloud.langfuse.com").tagName).toBe("CODE");
    expect(within(first).getByText("Application key set")).toHaveClass("muted");

    expect(within(second).getByText(BLOCK_WORDS)).toBeInTheDocument();
    expect(within(second).getByText(ORG_1).tagName).toBe("CODE");
    expect(within(second).getByText(ORG_2).tagName).toBe("CODE");
    expect(within(second).getByText("https://langfuse.kauri.example")).toBeInTheDocument();

    expect(editButton("Kauri laptops")).toHaveClass("secondary");
    expect(editButton("Contractors")).toHaveClass("secondary");
  });

  it.each([
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering",
    ],
    ["a 409", () => json(409, {}), TEAM_NOT_OPENED],
    ["a 429", () => json(429, {}, { "Retry-After": "30" }), "Try again in 30 seconds."],
  ] as const)("on %s for the list, says so", async (_case, answer, words) => {
    renderSection("admin", { laptopProfiles: answer });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("on no answer for the list, Retry asks again and shows the list", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1 ? Promise.reject(new TypeError("Failed to fetch")) : profilesOf(laptops)(),
    });

    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("heading", { name: "Kauri laptops" })).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it("on a 403 for the list, shows the Lead's line with no Add, and asks for the Role again once", async () => {
    const { roleChanged } = renderSection("admin", {
      laptopProfiles: () => json(403, { error: "Only an Admin can do this" }),
    });

    expect(await screen.findByText(ADMIN_SETS_UP)).toHaveClass("muted");
    await vi.waitFor(() => expect(roleChanged).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: ADD })).toBeNull();
  });

  it("never shows the profiles of the Team just left: nothing is read until /api/me names the section's Team", async () => {
    renderSection("admin", { me: meIn("org_left", "admin") });

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering",
    );
    expect(callsTo(PATH)).toEqual([]);
    expect(screen.queryByRole("heading", { name: "Kauri laptops" })).toBeNull();
  });

  it("reads the list with the token /api/me confirmed the Team with", async () => {
    let tokens = 0;
    serve({
      me: meIn("org_kauri", "admin"),
      laptopProfiles: profilesOf(laptops),
    });
    render(
      <LaptopProfilesSection
        getToken={async () => `token-${++tokens}`}
        me={{ userId: "user_1", team: "org_kauri", role: "admin", level: "quick" }}
        onSessionEnded={vi.fn()}
        refreshMe={vi.fn()}
        roleChanged={vi.fn()}
        onAnswered={vi.fn()}
        panel={{ setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() }}
      />,
    );

    await screen.findByRole("heading", { name: "Kauri laptops" });
    expect(authorizations(PATH)).toEqual(authorizations("/api/me"));
  });

  it("ends the session when the list answers 401", async () => {
    const { onSessionEnded } = renderSection("admin", { laptopProfiles: () => json(401, {}) });

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });
});

describe("LaptopProfilesSection: Add", () => {
  it("opens above the list with Name focused, Flag chosen, Claude Code covered, and Save disabled while the name is blank", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());

    expect(screen.getByRole("form", { name: ADD })).toBeInTheDocument();
    expect(nameField()).toHaveFocus();
    expect(modeField()).toHaveValue("flag");
    expect(
      within(modeField())
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Flag", "Block"]);
    expect(within(form()).getByText("Claude Code")).toBeInTheDocument();
    expect(within(form()).getByText("One org UUID per line, up to 20.")).toHaveClass("muted");
    expect(secretKeyField()).toHaveAttribute("type", "password");
    // Not "off", which browsers ignore on a password field: "new-password" keeps a saved sign-in out of both key fields.
    expect(secretKeyField()).toHaveAttribute("autocomplete", "new-password");
    expect(publicKeyField()).toHaveAttribute("autocomplete", "off");
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();
    // Add's form sits above the list, not inside it.
    expect(profileList().contains(form())).toBe(false);
    expect(save()).toBeDisabled();

    await userEvent.type(nameField(), "   ");
    expect(save()).toBeDisabled();
    await userEvent.type(nameField(), "Interns");
    expect(save()).toBeEnabled();
  });

  it("sends the create body, every field trimmed and blank org lines dropped, then lists it last with focus on its name", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    const name = await screen.findByRole("heading", { name: "Interns" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(screen.queryByRole("form")).toBeNull();
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent),
    ).toEqual(["Kauri laptops", "Contractors", "Interns"]);
    expect(sent()).toEqual([
      {
        url: PATH,
        method: "POST",
        body: {
          name: "Interns",
          agents: ["claude-code"],
          mode: "block",
          allowedOrgs: [ORG_1, ORG_2],
          langfuseHost: "https://cloud.langfuse.com",
          applicationKey: { publicKey: "pk-lf-public", secretKey: "sk-lf-secret" },
        },
      },
    ]);
  });

  it("from the empty line, adds the first profile and lists it", async () => {
    renderSection("admin", {
      laptopProfiles: profilesOf(),
      saveLaptopProfile: () => json(201, added),
    });
    await screen.findByText(NONE_YET);

    await fillAdd();
    await userEvent.click(save());

    expect(await screen.findByRole("heading", { name: "Interns" })).toBeInTheDocument();
    expect(screen.queryByText(NONE_YET)).toBeNull();
  });

  it("checks the session is still in the form's Team before it sends the save", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());
    await screen.findByRole("heading", { name: "Interns" });

    const paths = fetchMock.mock.calls.map(([input]) => String(input));
    expect(paths.indexOf("/api/me")).toBeGreaterThan(-1);
    expect(paths.indexOf("/api/me")).toBeLessThan(paths.lastIndexOf(PATH));
  });

  // #585: busy is aria-disabled, not disabled, so focus stays on the pressed button (a real browser drops it from a
  // disabled one to <body>; jsdom doesn't).
  it("keeps Save busy (aria-disabled) and focused while a save runs, and a second Enter or click sends nothing", async () => {
    const held = deferred<Response>();
    renderSection("admin", { saveLaptopProfile: () => held.promise });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    act(() => save().focus());
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    expect(save()).toBeEnabled();
    expect(save()).toHaveFocus();
    expect(cancel()).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(save());
    expect(sends()).toHaveLength(1);

    held.resolve(json(201, added));
    expect(await screen.findByRole("heading", { name: "Interns" })).toBeInTheDocument();
  });

  it("keeps one form open at a time: Add and every Edit wait while it's open", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());

    expect(addButton()).toBeDisabled();
    expect(editButton("Kauri laptops")).toBeDisabled();
    expect(editButton("Contractors")).toBeDisabled();
    expect(screen.getAllByRole("form")).toHaveLength(1);
  });

  it("Cancel closes the form, sends nothing, and hands focus back to Add", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(nameField(), "Interns");
    await userEvent.click(cancel());

    expect(screen.queryByRole("form")).toBeNull();
    expect(addButton()).toHaveFocus();
    expect(addButton()).toBeEnabled();
    expect(sends()).toEqual([]);
  });

  it("Esc in a field closes the form and hands focus back to Add", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(nameField(), "Interns{Escape}");

    expect(screen.queryByRole("form")).toBeNull();
    expect(addButton()).toHaveFocus();
  });
});

describe("LaptopProfilesSection: Edit", () => {
  it("opens in the profile's place, filled as listed, with both key fields empty under the keep-the-key line", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Contractors"));

    const opened = screen.getByRole("form", { name: "Edit Contractors" });
    expect(profileList().contains(opened)).toBe(true);
    expect(screen.queryByRole("heading", { name: "Contractors" })).toBeNull();
    expect(nameField()).toHaveValue("Contractors");
    expect(nameField()).toHaveFocus();
    expect(modeField()).toHaveValue("block");
    expect(orgsField()).toHaveValue(`${ORG_1}\n${ORG_2}`);
    expect(hostField()).toHaveValue("https://langfuse.kauri.example");
    expect(publicKeyField()).toHaveValue("");
    expect(secretKeyField()).toHaveValue("");
    expect(within(opened).getByText(KEEP_KEY)).toHaveClass("muted");
    expect(addButton()).toBeDisabled();
    expect(editButton("Kauri laptops")).toBeDisabled();
  });

  it("sends the edit without an Application key when both key fields are empty, and shows it in its place with focus on its name", async () => {
    renderSection("admin", {
      saveLaptopProfile: (_id, body) => json(200, { ...laptops, ...(body as object) }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), "Kauri dev laptops ");
    await userEvent.selectOptions(modeField(), "Block");
    await userEvent.click(save());

    const name = await screen.findByRole("heading", { name: "Kauri dev laptops" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent),
    ).toEqual(["Kauri dev laptops", "Contractors"]);
    expect(sent()).toEqual([
      {
        url: `${PATH}/${laptops.id}`,
        method: "PUT",
        body: {
          name: "Kauri dev laptops",
          agents: ["claude-code"],
          mode: "block",
          allowedOrgs: [ORG_1],
          langfuseHost: "https://cloud.langfuse.com",
        },
      },
    ]);
  });

  it.each([
    ["the public key alone", "pk-lf-new", "", { publicKey: "pk-lf-new", secretKey: "" }],
    ["the secret key alone", "", "sk-lf-new", { publicKey: "", secretKey: "sk-lf-new" }],
    ["both keys", " pk-lf-new", "sk-lf-new ", { publicKey: "pk-lf-new", secretKey: "sk-lf-new" }],
  ])("sends the Application key pair when %s has text", async (_case, pk, sk, applicationKey) => {
    renderSection("admin", { saveLaptopProfile: () => json(200, laptops) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    if (pk !== "") await userEvent.type(publicKeyField(), pk);
    if (sk !== "") await userEvent.type(secretKeyField(), sk);
    await userEvent.click(save());

    await screen.findByRole("heading", { name: "Kauri laptops" });
    expect(sent()).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ applicationKey }) }),
    ]);
  });

  it("Esc closes Edit's form and hands focus back to that profile's Edit", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Contractors"));
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByRole("form")).toBeNull();
    expect(editButton("Contractors")).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Contractors" })).toBeInTheDocument();
    expect(sends()).toEqual([]);
  });

  it("on a 404, says the profile is gone, keeps the form, and reads the list again", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1 ? profilesOf(laptops, contractors)() : profilesOf(laptops)(),
      saveLaptopProfile: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Contractors"));
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), "Renamed");
    await userEvent.click(save());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(GONE);
    expect(alert).toHaveClass("notice");
    await vi.waitFor(() => expect(reads).toBe(2));
    // The form stays, above the list once its profile has gone, with what was typed.
    expect(nameField()).toHaveValue("Renamed");
    expect(profileList().contains(form())).toBe(false);
  });

  it("on a 404, keeps keyboard focus in the form as it moves above the list, never on the page body", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1 ? profilesOf(laptops, contractors)() : profilesOf(laptops)(),
      saveLaptopProfile: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Contractors"));
    await userEvent.click(save());

    expect(await screen.findByRole("alert")).toHaveTextContent(GONE);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(nameField()).toHaveFocus();
  });

  it("on a 404 whose list read again is refused, keeps the list and the form with what was typed", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1
          ? profilesOf(laptops, contractors)()
          : Promise.reject(new TypeError("Failed to fetch")),
      saveLaptopProfile: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Contractors"));
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), "Renamed");
    await userEvent.click(save());

    // The refused read's line, above the kept list; the save's own line stays in the form.
    expect(await screen.findByText("Warden's server isn't answering")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(reads).toBe(2);
    expect(within(form()).getByRole("alert")).toHaveTextContent(GONE);
    expect(nameField()).toHaveValue("Renamed");
    expect(screen.getByRole("heading", { name: "Kauri laptops" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry loading the Laptop profiles" })).toBeEnabled();
  });
});

describe("LaptopProfilesSection: the name's length", () => {
  it("takes a pasted name whole, and sends it trimmed when the trimmed name fits", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });
    const longest = "N".repeat(80);

    await userEvent.click(addButton());
    await userEvent.click(nameField());
    await userEvent.paste(`   ${longest}   `);
    expect(nameField()).toHaveValue(`   ${longest}   `);
    await userEvent.click(save());

    await screen.findByRole("heading", { name: "Interns" });
    expect(sent()).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ name: longest }) }),
    ]);
  });

  it("says the name is too long, and sends nothing, when the trimmed name passes 80 characters", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.click(nameField());
    await userEvent.paste(` ${"N".repeat(81)} `);
    await userEvent.click(save());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(NAME_TOO_LONG);
    expect(form()).toContainElement(alert);
    expect(sends()).toEqual([]);
    expect(nameField()).toHaveValue(` ${"N".repeat(81)} `);
  });
});

describe("LaptopProfilesSection: a refused save", () => {
  it.each([
    [
      "a 400",
      () => json(400, { error: "allowedOrgs.0: Invalid UUID" }),
      "allowedOrgs.0: Invalid UUID",
    ],
    [
      "a 409 for a name in use",
      () =>
        json(409, {
          error: "Another Laptop profile in your Team has that name",
          code: "name_taken",
        }),
      "Another Laptop profile in your Team has that name.",
    ],
    [
      "a 409 for a full Team",
      () =>
        json(409, {
          error: "Your Team has 20 Laptop profiles, the most it can hold",
          code: "too_many_profiles",
        }),
      "Your Team has 20 Laptop profiles, the most it can hold.",
    ],
    [
      "a 503",
      () => json(503, { error: "Laptop profiles aren't set up here", code: "profiles_not_set_up" }),
      "Laptop profiles aren't set up here.",
    ],
    ["a 409 for a Team not opened", () => json(409, {}), TEAM_NOT_OPENED],
    ["a 429", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
    // A save sent with no answer may have landed: its words say so, and the list is read again (#817 review).
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch")), MAYBE_SAVED],
  ] as const)(
    "on %s, shows its line under Save and keeps the form with what was typed",
    async (_case, answer, words) => {
      renderSection("admin", { saveLaptopProfile: answer });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillAdd();
      await userEvent.click(save());

      const alert = await screen.findByRole("alert");
      // Exactly the words: the server's coded refusals end with a full stop, its 400 stays as it came.
      expect(alert.textContent).toBe(words);
      expect(alert).toHaveClass("notice");
      expect(form()).toContainElement(alert);
      expect(nameField()).toHaveValue("  Interns ");
      expect(modeField()).toHaveValue("block");
      expect(secretKeyField()).toHaveValue(" sk-lf-secret ");
      expect(save()).toBeEnabled();
      expect(save()).not.toHaveAttribute("aria-disabled");
      expect(screen.queryByRole("heading", { name: "Interns" })).toBeNull();
    },
  );

  it("on no answer to the save, says it may have been saved and reads the list again, which shows a profile it stored", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1
          ? profilesOf(laptops, contractors)()
          : profilesOf(laptops, contractors, added)(),
      saveLaptopProfile: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    expect((await screen.findByRole("alert")).textContent).toBe(MAYBE_SAVED);
    expect(await screen.findByRole("heading", { name: "Interns" })).toBeInTheDocument();
    expect(reads).toBe(2);
    // The form stays with what was typed, so the Admin checks the list before saving again.
    expect(nameField()).toHaveValue("  Interns ");
    expect(sends()).toHaveLength(1);
  });

  it("when the Team check gets no answer, sends nothing and says the server isn't answering", async () => {
    let asked = 0;
    renderSection("admin", {
      // The list's own Team check answers; the save's doesn't.
      me: () =>
        ++asked === 1
          ? meIn("org_kauri", "admin")()
          : Promise.reject(new TypeError("Failed to fetch")),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    expect((await screen.findByRole("alert")).textContent).toBe(NOT_ANSWERING);
    expect(sends()).toEqual([]);
    expect(nameField()).toHaveValue("  Interns ");
  });

  it("on a 403, says only an Admin changes them and asks the header for the Role again", async () => {
    const { refreshMe, roleChanged } = renderSection("admin", {
      saveLaptopProfile: () => json(403, { error: "Only an Admin can do this" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    expect(await screen.findByRole("alert")).toHaveTextContent(ONLY_ADMIN);
    expect(refreshMe).toHaveBeenCalledOnce();
    expect(roleChanged).not.toHaveBeenCalled();
    expect(nameField()).toHaveValue("  Interns ");
  });

  it("ends the session when a save answers 401", async () => {
    const { onSessionEnded } = renderSection("admin", {
      saveLaptopProfile: () => json(401, {}),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });
});
