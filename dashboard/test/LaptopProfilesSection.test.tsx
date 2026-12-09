// Setup's Laptop profiles section (Guard Local spec #562, story 1; #817): an Admin lists the Team's Laptop profiles,
// adds one and edits one, one form at a time; a Lead or a Member reads who sets them up. The section renders alone
// with spy props over the fake API; Setup's own tests place it and land on its anchor.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LaptopProfile, Role, StandingAcceptance } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHOOSE_A_TEAM, NOT_ANSWERING, TEAM_NOT_OPENED, tryAgainIn } from "../src/api.ts";
import { dayWords } from "../src/date-words.ts";
import { earliestUntil } from "../src/decisions.ts";
import { LaptopProfilesSection } from "../src/LaptopProfilesSection.tsx";
import {
  authorizations,
  callsTo,
  deferred,
  fetchMock,
  json,
  meIn,
  noContent,
  serve,
  type Routes,
} from "./fake-api.ts";

const PATH = "/api/team/laptop-profiles";
const WAITING = "Asking Warden's server about Laptop profiles…";
const ADMIN_SETS_UP = "An Admin sets up Laptop profiles.";
const NONE_YET =
  "No Laptop profiles yet. Guard Local stays off on your Team's laptops until you add one.";
const FLAG_WORDS = "Flag: flagged tool calls reach Warden.";
// Block does nothing yet (#984): every profile flags, and a stored block says so on its card (#1083).
const SET_TO_BLOCK = "Set to block, which comes in a later release; until then it flags.";
const BLOCK_LATER = "Block comes in a later release.";
const KEEP_KEY = "Leave both empty to keep the stored Application key.";
const NO_TRACES = "None: this profile sends no traces.";
const GONE = "This Laptop profile is no longer in your Team.";
const ONLY_ADMIN = "Only an Admin changes Laptop profiles.";
const ADD = "Add a Laptop profile";
const MAYBE_SAVED =
  "Warden's server didn't answer, so the Laptop profile may have been saved. Check the list before you try again.";
const NAME_TOO_LONG = "A Laptop profile's name can be at most 80 characters.";
const ORGS_HINT =
  "One org UUID per line, up to 20. To find one, run claude auth status --json on a laptop signed in to Claude Code and copy its orgId.";
const NO_ORGS = "Add at least one Claude org UUID.";
const BAD_HOST =
  "The Langfuse host is an https:// address with nothing after the domain, such as https://cloud.langfuse.com.";
const ADD_PUBLIC = "Add the public key (it starts pk-lf-).";
const ADD_SECRET = "Add the secret key (it starts sk-lf-).";
const REFUSED_FIELDS = "Warden refused this Laptop profile. Check each field and try again.";
/** The owner's 400 on #657, which reached the screen as it came. */
const OWNERS_400 =
  "allowedOrgs: is empty; langfuseHost: isn't a URL; langfuseHost: must be an https:// origin, with no path, query or user name";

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
  mode: "flag",
  allowedOrgs: [ORG_1, ORG_2],
  langfuseHost: "https://cloud.langfuse.com",
};

/** A profile with no Langfuse: it sends no traces (#1221). */
const visitors: LaptopProfile = {
  id: "44444444-4444-4444-8444-444444444444",
  name: "Visitors",
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: [ORG_1],
  langfuseHost: null,
};

/** Kauri laptops once another session took its Langfuse off, while an Edit of it was open (#1236). */
const langfuseTakenOff: LaptopProfile = { ...laptops, langfuseHost: null };
/** The server's 400 for a host sent with no Application key: the stored key went (#1221, #1215). */
const KEY_NEEDED = "applicationKey: is needed with a Langfuse host";

const profilesOf =
  (...profiles: LaptopProfile[]) =>
  () =>
    json(200, { profiles, assignments: [], standingAcceptances: [] });

/** The list with Standing acceptances in it. */
const listedWith = (profiles: LaptopProfile[], standingAcceptances: StandingAcceptance[]) => () =>
  json(200, { profiles, assignments: [], standingAcceptances });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Renders the section in Kauri as `role`, over the fake API; `switchTo` moves Setup, and the session /api/me names, to
 * another Team, as the Team switcher does.
 */
function renderSection(role: Role, routes: Routes = {}) {
  const at = { team: "org_kauri" };
  serve({
    // The Team check a save asks before it's sent: the session is in Kauri, as `me` says.
    me: () => meIn(at.team, role)(),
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
  const { rerender } = render(<LaptopProfilesSection {...given} />);
  const switchTo = (team: string) => {
    at.team = team;
    rerender(<LaptopProfilesSection {...given} me={{ ...given.me, team }} />);
  };
  return { ...given, switchTo };
}

const addButton = () => screen.getByRole("button", { name: ADD });
const editButton = (name: string) => screen.getByRole("button", { name: `Edit ${name}` });
const form = () => screen.getByRole("form");
const profileList = () => screen.getByRole("list", { name: "Laptop profiles" });
const nameField = () => within(form()).getByRole("textbox", { name: "Name" });
const orgsField = () => within(form()).getByRole("textbox", { name: "Allowed Anthropic orgs" });
const hostField = () => within(form()).getByRole("textbox", { name: "Langfuse host" });
const publicKeyField = () => within(form()).getByRole("textbox", { name: "Public key" });
const secretKeyField = () => within(form()).getByLabelText("Secret key");
const keyGroup = () => within(form()).queryByRole("group", { name: "Application key" });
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

/** The `.field` block a control sits in: its label, its "(required)" mark, its sentence and any note. */
const fieldOf = (control: HTMLElement) => {
  const field = control.closest<HTMLElement>(".field");
  if (field === null) throw new Error("a field");
  return field;
};

/** Whether the control's field shows the visible "(required)" mark, hidden from screen readers. */
function expectMarked(control: HTMLElement, marked: boolean) {
  const mark = within(fieldOf(control)).queryByText("(required)");
  if (!marked) return expect(mark).toBeNull();
  expect(mark).toHaveAttribute("aria-hidden", "true");
  expect(mark).toHaveClass("muted");
}

/** The sentence the control is described by first, in its own field, under it; null with none. */
function sentenceBy(control: HTMLElement): string | null {
  const [id] = (control.getAttribute("aria-describedby") ?? "").split(" ");
  const sentence = id ? document.getElementById(id) : null;
  if (sentence === null || !sentence.classList.contains("field-problem")) return null;
  expect(fieldOf(control)).toContainElement(sentence);
  expect(control.compareDocumentPosition(sentence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  return sentence.textContent;
}

/** The control shows `sentence` by it, and is invalid to assistive tech. */
function expectSentence(control: HTMLElement, sentence: string) {
  expect(sentenceBy(control)).toBe(sentence);
  expect(control).toHaveAttribute("aria-invalid", "true");
}

/** The control shows no sentence, and isn't invalid. */
function expectNoSentence(control: HTMLElement) {
  expect(sentenceBy(control)).toBeNull();
  expect(control).not.toHaveAttribute("aria-invalid");
}

/**
 * The open form's Mode: "Flag" as words, as "Covers" shows Claude Code, with the muted line that Block comes later,
 * and no control to choose it (#1083).
 */
function expectModeFlagOnly() {
  expect(within(form()).queryByRole("combobox")).toBeNull();
  expect(within(form()).queryByRole("radio")).toBeNull();
  expect(within(form()).getByText("Mode")).toBeInTheDocument();
  expect(within(form()).getByText("Flag")).toBeInTheDocument();
  expect(within(form()).getByText(BLOCK_LATER)).toHaveClass("muted");
}

// Add's box, shown while the Admin holds no profile and ticked as the form opens (#1267).
const USE_HERE = "Use this profile on my laptop";
const hereBox = () => within(form()).queryByRole("checkbox", { name: USE_HERE });

/** Unticks Add's "Use this profile on my laptop", so Save only creates the profile. */
async function untickUse() {
  const box = hereBox();
  if (box === null) throw new Error("Add's form has no Use this profile on my laptop");
  await userEvent.click(box);
}

/**
 * Opens Add's form and fills it with a profile of two orgs, padded with spaces and blank lines. The box is unticked
 * unless `use` keeps it, so Save only creates, as the cases about the create alone need.
 */
async function fillAdd({ use = false } = {}) {
  await userEvent.click(addButton());
  await userEvent.type(nameField(), "  Interns ");
  await userEvent.type(orgsField(), ` ${ORG_1} {Enter}{Enter}  ${ORG_2}{Enter} `);
  await userEvent.type(hostField(), " https://cloud.langfuse.com ");
  await userEvent.type(publicKeyField(), " pk-lf-public ");
  await userEvent.type(secretKeyField(), " sk-lf-secret ");
  if (!use && hereBox() !== null) await untickUse();
}

describe("LaptopProfilesSection: a Lead or a Member", () => {
  it.each<Role>(["lead", "member"])(
    "tells a %s an Admin sets them up, and never asks for them",
    async (role) => {
      renderSection(role);

      expect(screen.getByText(ADMIN_SETS_UP)).toHaveClass("muted");
      expect(screen.queryByRole("button", { name: ADD })).toBeNull();
      expect(screen.queryByText("Standing acceptances")).toBeNull();
      expect(screen.queryByRole("button", { name: /Set a Standing acceptance/ })).toBeNull();
      // Nothing is asked later either: a tick for any effect to run.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(callsTo(PATH)).toEqual([]);
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("standing"))).toEqual(
        [],
      );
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

    await screen.findByRole("heading", { name: "Kauri laptops" });
    // The list's own headings: the install commands after it have one too (#1222).
    const names = within(profileList()).getAllByRole("heading", { level: 3 });
    expect(names.map((name) => name.textContent)).toEqual(["Kauri laptops", "Contractors"]);
    expect(addButton()).toHaveClass("primary");
    const [first, second] = names.map((name) => name.closest("li"));
    if (!first || !second) throw new Error("two entries");

    expect(within(first).getByText(FLAG_WORDS)).toBeInTheDocument();
    expect(within(first).queryByText(SET_TO_BLOCK)).toBeNull();
    expect(within(first).getByText("Covers: Claude Code")).toBeInTheDocument();
    expect(within(first).getByText("Allowed orgs")).toBeInTheDocument();
    expect(within(first).getByText(ORG_1).tagName).toBe("CODE");
    expect(within(first).getByText("Langfuse")).toBeInTheDocument();
    expect(within(first).getByText("https://cloud.langfuse.com").tagName).toBe("CODE");
    expect(within(first).getByText("Application key set")).toHaveClass("muted");

    // A stored block flags until block comes (#984): the Flag words, and a muted line that it's set to block.
    expect(within(second).getByText(FLAG_WORDS)).toBeInTheDocument();
    expect(within(second).getByText(SET_TO_BLOCK)).toHaveClass("muted");
    expect(within(second).queryByText(/^Block:/)).toBeNull();
    expect(within(second).getByText(ORG_1).tagName).toBe("CODE");
    expect(within(second).getByText(ORG_2).tagName).toBe("CODE");
    expect(within(second).getByText("https://langfuse.kauri.example")).toBeInTheDocument();

    expect(editButton("Kauri laptops")).toHaveClass("secondary");
    expect(editButton("Contractors")).toHaveClass("secondary");
  });

  it("lists a profile with no Langfuse as sending no traces, with no Application key line (#1221)", async () => {
    renderSection("admin", { laptopProfiles: profilesOf(laptops, visitors) });

    const entry = (await screen.findByRole("heading", { name: "Visitors" })).closest("li");
    if (!entry) throw new Error("an entry");

    expect(within(entry).getByText("Langfuse")).toBeInTheDocument();
    expect(within(entry).getByText(NO_TRACES)).toHaveClass("muted");
    expect(within(entry).queryByText("Application key set")).toBeNull();
    expect(within(entry).queryByText(/langfuse\.com/)).toBeNull();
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
  it("opens above the list with Name focused, Mode shown as Flag with no choice, Claude Code covered, and Save disabled while the name is blank", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());

    expect(screen.getByRole("form", { name: ADD })).toBeInTheDocument();
    expect(nameField()).toHaveFocus();
    expectModeFlagOnly();
    expect(within(form()).getByText("Claude Code")).toBeInTheDocument();
    // The hint says where to find an org UUID (#1215).
    const hint = within(form()).getByText((_, element) => element?.textContent === ORGS_HINT);
    expect(hint).toHaveClass("muted");
    expect(within(hint).getByText("claude auth status --json").tagName).toBe("CODE");
    expect(within(hint).getByText("orgId").tagName).toBe("CODE");
    // The key fields show once a host is typed (#1221).
    await userEvent.type(hostField(), "https://cloud.langfuse.com");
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

  it("sends the create body, mode flag, every field trimmed and blank org lines dropped, then lists it last with focus on its name", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    const name = await screen.findByRole("heading", { name: "Interns" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(screen.queryByRole("form")).toBeNull();
    expect(
      within(profileList())
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(["Kauri laptops", "Contractors", "Interns"]);
    expect(sent()).toEqual([
      {
        url: PATH,
        method: "POST",
        body: {
          name: "Interns",
          agents: ["claude-code"],
          mode: "flag",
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

  // A Laptop profile's Langfuse target is optional (#1221): the key group goes with the host.
  it("shows the Application key group only while the Langfuse host holds text other than spaces", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    expect(keyGroup()).toBeNull();
    await userEvent.type(hostField(), "   ");
    expect(keyGroup()).toBeNull();

    await userEvent.type(hostField(), "https://cloud.langfuse.com");
    expect(keyGroup()).toBeInTheDocument();
    expect(publicKeyField()).toBeInTheDocument();
    expect(secretKeyField()).toBeInTheDocument();

    await userEvent.clear(hostField());
    expect(keyGroup()).toBeNull();
  });

  it("sends langfuseHost null and no Application key with a blank host, even after a key was typed and the host cleared", async () => {
    renderSection("admin", {
      saveLaptopProfile: (_id, body) => json(201, { ...added, ...(body as object) }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(nameField(), "Visitors");
    await userEvent.type(orgsField(), ORG_1);
    await userEvent.type(hostField(), "https://cloud.langfuse.com");
    await userEvent.type(publicKeyField(), "pk-lf-public");
    await userEvent.type(secretKeyField(), "sk-lf-secret");
    await userEvent.clear(hostField());
    await userEvent.type(hostField(), "  ");
    await untickUse();
    await userEvent.click(save());

    await screen.findByRole("heading", { name: "Visitors" });
    expect(sent()).toEqual([
      {
        url: PATH,
        method: "POST",
        body: {
          name: "Visitors",
          agents: ["claude-code"],
          mode: "flag",
          allowedOrgs: [ORG_1],
          langfuseHost: null,
        },
      },
    ]);
  });
});

describe("LaptopProfilesSection: Edit", () => {
  it("opens a profile with no Langfuse with the host blank, no key group and no keep line; a typed host shows the group without it", async () => {
    renderSection("admin", { laptopProfiles: profilesOf(laptops, visitors) });
    await screen.findByRole("heading", { name: "Visitors" });

    await userEvent.click(editButton("Visitors"));

    expect(hostField()).toHaveValue("");
    expect(keyGroup()).toBeNull();
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();

    await userEvent.type(hostField(), "https://cloud.langfuse.com");
    expect(keyGroup()).toBeInTheDocument();
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();
  });

  // #1221 review: with no stored key to keep, empty key fields aren't "keep it". The form's own check names both empty
  // fields by their place, so the save no longer reaches the server (#1215).
  it("sends both key fields, empty too, when a host is typed into a profile with no stored key", async () => {
    renderSection("admin", {
      laptopProfiles: profilesOf(laptops, visitors),
      saveLaptopProfile: () => json(200, visitors),
    });
    await screen.findByRole("heading", { name: "Visitors" });

    await userEvent.click(editButton("Visitors"));
    await userEvent.type(hostField(), "https://cloud.langfuse.com");
    await userEvent.click(save());

    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);
    expect(publicKeyField()).toHaveFocus();
    expect(sends()).toEqual([]);
  });

  it("sends langfuseHost null and no Application key when a profile's host is cleared", async () => {
    renderSection("admin", {
      saveLaptopProfile: (_id, body) => json(200, { ...laptops, ...(body as object) }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.type(publicKeyField(), "pk-lf-public");
    await userEvent.clear(hostField());
    expect(keyGroup()).toBeNull();
    await userEvent.click(save());

    const entry = (await screen.findByRole("heading", { name: "Kauri laptops" })).closest("li");
    if (!entry) throw new Error("an entry");
    expect(sent()).toEqual([
      {
        url: `${PATH}/${laptops.id}`,
        method: "PUT",
        body: {
          name: "Kauri laptops",
          agents: ["claude-code"],
          mode: "flag",
          allowedOrgs: [ORG_1],
          langfuseHost: null,
        },
      },
    ]);
    expect(within(entry).getByText(NO_TRACES)).toBeInTheDocument();
  });

  it("opens in the profile's place, filled as listed, Mode shown as Flag with no choice, with both key fields empty under the keep-the-key line", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    // Contractors is stored as block: its form still shows Flag, as block does nothing yet (#984).
    await userEvent.click(editButton("Contractors"));

    const opened = screen.getByRole("form", { name: "Edit Contractors" });
    expect(profileList().contains(opened)).toBe(true);
    expect(screen.queryByRole("heading", { name: "Contractors" })).toBeNull();
    expect(nameField()).toHaveValue("Contractors");
    expect(nameField()).toHaveFocus();
    expectModeFlagOnly();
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
    await userEvent.click(save());

    const name = await screen.findByRole("heading", { name: "Kauri dev laptops" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(
      within(profileList())
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(["Kauri dev laptops", "Contractors"]);
    expect(sent()).toEqual([
      {
        url: `${PATH}/${laptops.id}`,
        method: "PUT",
        body: {
          name: "Kauri dev laptops",
          agents: ["claude-code"],
          mode: "flag",
          allowedOrgs: [ORG_1],
          langfuseHost: "https://cloud.langfuse.com",
        },
      },
    ]);
  });

  it("sends a block profile's stored mode unchanged, so its block choice stays for when block comes", async () => {
    renderSection("admin", {
      saveLaptopProfile: (_id, body) => json(200, { ...contractors, ...(body as object) }),
    });
    await screen.findByRole("heading", { name: "Contractors" });

    await userEvent.click(editButton("Contractors"));
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), "Contractors 2027");
    await userEvent.click(save());

    const entry = (await screen.findByRole("heading", { name: "Contractors 2027" })).closest("li");
    if (!entry) throw new Error("an entry");
    expect(sent()).toEqual([
      {
        url: `${PATH}/${contractors.id}`,
        method: "PUT",
        body: {
          name: "Contractors 2027",
          agents: ["claude-code"],
          mode: "block",
          allowedOrgs: [ORG_1, ORG_2],
          langfuseHost: "https://langfuse.kauri.example",
        },
      },
    ]);
  });

  it("sends the Application key pair when both keys have text", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(200, laptops) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.type(publicKeyField(), " pk-lf-new");
    await userEvent.type(secretKeyField(), "sk-lf-new ");
    await userEvent.click(save());

    await screen.findByRole("heading", { name: "Kauri laptops" });
    expect(sent()).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({
          applicationKey: { publicKey: "pk-lf-new", secretKey: "sk-lf-new" },
        }),
      }),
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
    await userEvent.type(orgsField(), ORG_1);
    await untickUse();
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
    await userEvent.type(orgsField(), ORG_1);
    await userEvent.click(save());

    // By Name, not under Save (#1215).
    expectSentence(nameField(), NAME_TOO_LONG);
    expect(nameField()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sends()).toEqual([]);
    expect(nameField()).toHaveValue(` ${"N".repeat(81)} `);
  });
});

describe("LaptopProfilesSection: a refused save", () => {
  // A 400 is read by field: its cases are "LaptopProfilesSection: refusals by field" (#1215).
  it.each([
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
      // Exactly the words: the server's coded refusals end with a full stop.
      expect(alert.textContent).toBe(words);
      expect(alert).toHaveClass("notice");
      expect(form()).toContainElement(alert);
      expect(nameField()).toHaveValue("  Interns ");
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

  // A save that lands before the list read again answers would be wiped by that older read (#842 review).
  it("on no answer to the save, keeps Save busy until the list read again answers, and a press then sends nothing", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    let saves = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      saveLaptopProfile: () =>
        ++saves === 1 ? Promise.reject(new TypeError("Failed to fetch")) : json(201, added),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    expect((await screen.findByRole("alert")).textContent).toBe(MAYBE_SAVED);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    // The fields stay open to typing: only Save waits.
    expect(nameField()).toBeEnabled();
    await userEvent.click(save());
    expect(sends()).toHaveLength(1);

    // The read again answers without the profile, as it was served before any second save could land.
    reread.resolve(profilesOf(laptops, contractors)());
    await vi.waitFor(() => expect(save()).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(save());

    expect(await screen.findByRole("heading", { name: "Interns" })).toBeInTheDocument();
    expect(sends()).toHaveLength(2);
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

// The owner's feedback on #657 (#1215): the form marks what the contract needs, and says what's wrong by each field, in
// words, never a field's code name.
describe("LaptopProfilesSection: required marks", () => {
  it("marks Name and the orgs required on Add, and not the Langfuse host", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());

    // Each name as before: the mark is hidden from screen readers, which hear "required" from the control.
    const name = within(form()).getByLabelText("Name");
    const orgs = within(form()).getByLabelText("Allowed Anthropic orgs");
    const host = within(form()).getByLabelText("Langfuse host");
    expect(name).toBe(nameField());
    expect(orgs).toBe(orgsField());
    expect(host).toBe(hostField());
    expect(name).toBeRequired();
    expect(orgs).toBeRequired();
    expect(host).not.toBeRequired();
    expectMarked(name, true);
    expectMarked(orgs, true);
    expectMarked(host, false);
  });

  it("marks the key fields required on Add once a host is typed", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(hostField(), "https://cloud.langfuse.com");

    expect(within(form()).getByLabelText("Public key")).toBe(publicKeyField());
    for (const key of [publicKeyField(), secretKeyField()]) {
      expect(key).toBeRequired();
      expectMarked(key, true);
    }
    expect(hostField()).not.toBeRequired();
  });

  it("on Edit of a profile with a stored key, marks Name and the orgs, and not the key fields", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));

    expect(nameField()).toBeRequired();
    expect(orgsField()).toBeRequired();
    expectMarked(nameField(), true);
    expectMarked(orgsField(), true);
    expect(within(form()).getByText(KEEP_KEY)).toBeInTheDocument();
    for (const key of [publicKeyField(), secretKeyField()]) {
      expect(key).not.toBeRequired();
      expectMarked(key, false);
    }
  });

  it("on Edit of a profile with no Langfuse, a typed host shows the key fields marked required", async () => {
    renderSection("admin", { laptopProfiles: profilesOf(laptops, visitors) });
    await screen.findByRole("heading", { name: "Visitors" });

    await userEvent.click(editButton("Visitors"));
    expectMarked(hostField(), false);
    await userEvent.type(hostField(), "https://cloud.langfuse.com");

    for (const key of [publicKeyField(), secretKeyField()]) {
      expect(key).toBeRequired();
      expectMarked(key, true);
    }
  });
});

describe("LaptopProfilesSection: refusals by field", () => {
  it("on Save with a name, no orgs, a host that isn't a URL and empty key fields, sends nothing and says what's wrong by each field, focus on the orgs", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(201, added) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(nameField(), "Interns");
    await userEvent.type(hostField(), "not a url");
    await userEvent.click(save());

    expectNoSentence(nameField());
    expectSentence(orgsField(), NO_ORGS);
    expectSentence(hostField(), BAD_HOST);
    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);
    // The orgs keep their hint in their description, after the sentence.
    const hintId = orgsField().getAttribute("aria-describedby")?.split(" ")[1];
    expect(hintId && document.getElementById(hintId)?.textContent).toBe(ORGS_HINT);
    expect(orgsField()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sends()).toEqual([]);
  });

  it("editing a field takes its sentence away, and leaves the others", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(nameField(), "Interns");
    await userEvent.type(hostField(), "not a url");
    await userEvent.click(save());
    expectSentence(hostField(), BAD_HOST);

    await userEvent.type(orgsField(), ORG_1);

    expectNoSentence(orgsField());
    expect(orgsField().getAttribute("aria-describedby")?.split(" ")).toHaveLength(1);
    expectSentence(hostField(), BAD_HOST);
    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);

    // Save checks everything again.
    await userEvent.clear(orgsField());
    await userEvent.click(save());
    expectSentence(orgsField(), NO_ORGS);
  });

  it("shows the owner's 400 by the orgs and the host, never the server's field names", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(400, { error: OWNERS_400 }) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    await vi.waitFor(() => expectSentence(orgsField(), NO_ORGS));
    expectSentence(hostField(), BAD_HOST);
    expectNoSentence(publicKeyField());
    expect(orgsField()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toMatch(/allowedOrgs|langfuseHost/);
    expect(sends()).toHaveLength(1);
  });

  it("on an Edit with a stored key and both key fields empty, says both key fields are needed when the server answers a key is needed (the stored key went meanwhile)", async () => {
    renderSection("admin", {
      saveLaptopProfile: () =>
        json(400, { error: "applicationKey: is needed with a Langfuse host" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.click(save());

    await vi.waitFor(() => expectSentence(publicKeyField(), ADD_PUBLIC));
    expectSentence(secretKeyField(), ADD_SECRET);
    expect(publicKeyField()).toHaveFocus();
    expect(document.body.textContent).not.toContain("applicationKey");
  });

  it("after the server answers a key is needed, marks the key fields required and sends nothing on the next Save with them empty", async () => {
    renderSection("admin", {
      saveLaptopProfile: () =>
        json(400, { error: "applicationKey: is needed with a Langfuse host" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.click(save());
    await vi.waitFor(() => expectSentence(publicKeyField(), ADD_PUBLIC));

    // The stored key is gone: the keep-the-key line goes, and the key fields are required as on an Add.
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();
    for (const key of [publicKeyField(), secretKeyField()]) {
      expect(key).toBeRequired();
      expectMarked(key, true);
    }
    await userEvent.type(nameField(), " 2027");
    await userEvent.click(save());

    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);
    expect(sends()).toHaveLength(1);
  });

  // The stored key went because the profile changed: the list is read again, as after a 404, so the card and the next
  // Edit aren't stale (#1236).
  it("after the server answers a key is needed, reads the list again: after Cancel the card shows the profile as stored, and its Edit has no keep-the-key line", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1
          ? profilesOf(laptops, contractors)()
          : profilesOf(langfuseTakenOff, contractors)(),
      saveLaptopProfile: () => json(400, { error: KEY_NEEDED }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.click(save());

    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() => expect(save()).not.toHaveAttribute("aria-disabled"));
    // The form stays open in its place, with its sentences and focus where a key-needed 400 puts it.
    expect(profileList().contains(form())).toBe(true);
    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);
    expect(publicKeyField()).toHaveFocus();
    await userEvent.click(cancel());

    const entry = screen.getByRole("heading", { name: "Kauri laptops" }).closest("li");
    if (!entry) throw new Error("an entry");
    expect(within(entry).queryByText("Application key set")).toBeNull();
    expect(within(entry).queryByText("https://cloud.langfuse.com")).toBeNull();
    expect(within(entry).getByText(NO_TRACES)).toBeInTheDocument();

    await userEvent.click(editButton("Kauri laptops"));
    expect(hostField()).toHaveValue("");
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();
    await userEvent.type(hostField(), "https://cloud.langfuse.com");
    expect(within(form()).queryByText(KEEP_KEY)).toBeNull();
    for (const key of [publicKeyField(), secretKeyField()]) {
      expect(key).toBeRequired();
      expectMarked(key, true);
    }
    expect(sends()).toHaveLength(1);
  });

  // A save that lands before that read answers would be wiped by its older list, as after a 404 (#1236).
  it("after the server answers a key is needed, keeps Save busy until the list read again answers, and a press then sends nothing", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    let saves = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      // The answer a save with a key gets: the profile stored, with its host (the key itself is never sent back).
      saveLaptopProfile: () =>
        ++saves === 1 ? json(400, { error: KEY_NEEDED }) : json(200, laptops),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.click(save());

    await vi.waitFor(() => expectSentence(publicKeyField(), ADD_PUBLIC));
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    // The fields stay open to typing: only Save waits, and a press with the key typed sends nothing yet.
    await userEvent.type(publicKeyField(), "pk-lf-new");
    await userEvent.type(secretKeyField(), "sk-lf-new");
    await userEvent.click(save());
    expect(sends()).toHaveLength(1);

    reread.resolve(profilesOf(langfuseTakenOff, contractors)());
    await vi.waitFor(() => expect(save()).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(save());

    await vi.waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sent()).toEqual([
      expect.objectContaining({ method: "PUT" }),
      expect.objectContaining({
        body: expect.objectContaining({
          langfuseHost: "https://cloud.langfuse.com",
          applicationKey: { publicKey: "pk-lf-new", secretKey: "sk-lf-new" },
        }),
      }),
    ]);
  });

  it("after the server answers a key is needed, when the list read again gets no answer, keeps the list and the form with what was typed, with Retry above the list", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1
          ? profilesOf(laptops, contractors)()
          : Promise.reject(new TypeError("Failed to fetch")),
      saveLaptopProfile: () => json(400, { error: KEY_NEEDED }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));
    await userEvent.clear(nameField());
    await userEvent.type(nameField(), "Kauri dev laptops");
    await userEvent.click(save());

    const refused = await screen.findByText("Warden's server isn't answering");
    expect(refused).toHaveAttribute("role", "alert");
    expect(reads).toBe(2);
    // The form stays in its place with what was typed and its sentences, and Save is free again.
    expect(profileList().contains(form())).toBe(true);
    expect(nameField()).toHaveValue("Kauri dev laptops");
    expectSentence(publicKeyField(), ADD_PUBLIC);
    expectSentence(secretKeyField(), ADD_SECRET);
    expect(save()).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("heading", { name: "Contractors" })).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry loading the Laptop profiles" });
    expect(retry).toBeEnabled();
    expect(
      retry.compareDocumentPosition(profileList()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  // Fields the Admin typed say nothing about what's stored: nothing is read again (#1236).
  it.each([
    ["the name", "name: is over 80 characters", () => nameField(), NAME_TOO_LONG],
    ["the orgs", "allowedOrgs: is empty", () => orgsField(), NO_ORGS],
  ] as const)(
    "on an Edit with a stored key, a 400 naming only %s reads the list no second time",
    async (_field, words, field, sentence) => {
      let reads = 0;
      renderSection("admin", {
        laptopProfiles: () => {
          reads++;
          return profilesOf(laptops, contractors)();
        },
        saveLaptopProfile: () => json(400, { error: words }),
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await userEvent.click(editButton("Kauri laptops"));
      await userEvent.click(save());

      await vi.waitFor(() => expectSentence(field(), sentence));
      // Time for a read again to be asked, were one started.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).toBe(1);
      expect(callsTo(PATH)).toHaveLength(1);
      expect(save()).not.toHaveAttribute("aria-disabled");
      expect(within(form()).getByText(KEEP_KEY)).toBeInTheDocument();
    },
  );

  it("says Warden refused it, under Save, for a 400 naming no field on screen, never in the server's words", async () => {
    renderSection("admin", { saveLaptopProfile: () => json(400, { error: "agents: is empty" }) });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(REFUSED_FIELDS);
    expect(alert).toHaveClass("notice");
    expect(form()).toContainElement(alert);
    expect(document.body.textContent).not.toContain("agents");
    for (const control of [nameField(), orgsField(), hostField(), publicKeyField()]) {
      expectNoSentence(control);
    }
  });
});

// Story 3 (#842): each profile's Standing acceptances, and an Admin setting one from its card.
const OUTSIDE_ORG = "Signed in to an org outside the allowed orgs";
const HASH_MISMATCH = "Guard Local, SafeAgents or plugin isn't an accepted release";
const NONE_SET = "None. Every Device Finding under this profile opens as Open.";
const SET_NOTE =
  "Findings under this Rule on these Devices open as Accepted until the review date. Setting one again for the same Rule and Devices replaces it.";
const ONLY_ADMIN_SETS = "Only an Admin sets Standing acceptances.";
const MAYBE_SET =
  "Warden's server didn't answer, so the Standing acceptance may have been set. Check the list before you try again.";
const STANDING_PATH = `${PATH}/${laptops.id}/standing-acceptances`;

const DAYS = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAYS).toISOString();
/** A review day ten days on, as the date field holds it. */
const DAY = earliestUntil(new Date(Date.now() + 9 * DAYS));

const acceptance = (fields: Partial<StandingAcceptance>): StandingAcceptance => ({
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  laptopProfileId: laptops.id,
  ruleId: "guard/device-login-outside-org",
  deviceKind: "company",
  reason: "Contractors sign in to the client's org",
  reviewAt: inDays(30),
  setBy: "user_1",
  setAt: "2026-11-30T09:00:00.000Z",
  ...fields,
});
const outsideCompany = acceptance({});
const outsidePersonal = acceptance({
  id: "aaaaaaaa-0000-4000-8000-000000000002",
  deviceKind: "personal",
  reason: "Personal laptops on the client's org too",
  reviewAt: inDays(60),
});
const hashPersonal = acceptance({
  id: "aaaaaaaa-0000-4000-8000-000000000003",
  ruleId: "guard/device-hash-mismatch",
  deviceKind: "personal",
  reason: "A home-built plugin, under review",
  reviewAt: "2026-01-15T00:00:00.000Z",
});

const cardOf = (name: string) => {
  const entry = screen.getByRole("heading", { level: 3, name }).closest("li");
  if (entry === null) throw new Error(`no card for ${name}`);
  return within(entry);
};
const setOpener = (name: string) =>
  screen.getByRole("button", { name: `Set a Standing acceptance in ${name}` });
const setForm = () => screen.getByRole("form", { name: /^Set a Standing acceptance in / });
const ruleField = () => within(setForm()).getByRole("combobox", { name: "Rule" });
const devicesField = () => within(setForm()).getByRole("combobox", { name: "Devices" });
const reasonField = () => within(setForm()).getByRole("textbox", { name: "Reason" });
const dateField = () => within(setForm()).getByLabelText("Review date");
const setButton = () => within(setForm()).getByRole("button", { name: "Set" });
const setCancel = () => within(setForm()).getByRole("button", { name: "Cancel" });
const pickDay = (day: string) => fireEvent.change(dateField(), { target: { value: day } });
const standingSends = () => sends().filter(([input]) => String(input) === STANDING_PATH);
/** A Standing acceptance's entries in `name`'s card, each as its lines' words. */
const entriesIn = (name: string) =>
  within(cardOf(name).getByRole("list", { name: "Standing acceptances" }))
    .getAllByRole("listitem")
    .map((entry) => [...entry.querySelectorAll("p")].map((line) => line.textContent));

/** Opens Kauri laptops' form and fills it: outside-org on Personal devices, a padded reason, and DAY. */
async function fillSet(reason = "  Contractors sign in to the client's org ") {
  await userEvent.click(setOpener("Kauri laptops"));
  await userEvent.selectOptions(devicesField(), "Personal devices");
  await userEvent.type(reasonField(), reason);
  pickDay(DAY);
}

describe("LaptopProfilesSection: a profile's Standing acceptances", () => {
  it("lists each in its own profile's card, by Rule then Company before Personal, in words, and says so for none", async () => {
    renderSection("admin", {
      laptopProfiles: listedWith(
        [laptops, contractors],
        [hashPersonal, outsidePersonal, outsideCompany],
      ),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    const heading = cardOf("Kauri laptops").getByRole("heading", {
      level: 4,
      name: "Standing acceptances",
    });
    expect(heading).toBeInTheDocument();
    expect(entriesIn("Kauri laptops")).toEqual([
      [
        OUTSIDE_ORG,
        "Company devices",
        "Contractors sign in to the client's org",
        `Review on ${dayWords(outsideCompany.reviewAt)}`,
      ],
      [
        OUTSIDE_ORG,
        "Personal devices",
        "Personal laptops on the client's org too",
        `Review on ${dayWords(outsidePersonal.reviewAt)}`,
      ],
      [
        HASH_MISMATCH,
        "Personal devices",
        "A home-built plugin, under review",
        `Review date passed on ${dayWords(hashPersonal.reviewAt)}: its Findings have reopened.`,
      ],
    ]);
    const passed = cardOf("Kauri laptops").getByText(/^Review date passed on/);
    expect(passed).toHaveClass("muted");
    expect(passed.querySelector("time")).toHaveAttribute("datetime", hashPersonal.reviewAt);
    const [firstReview] = cardOf("Kauri laptops").getAllByText(/^Review on/);
    expect(firstReview?.querySelector("time")).toHaveAttribute("datetime", outsideCompany.reviewAt);

    // Contractors has none, and never shows Kauri laptops' rows.
    expect(cardOf("Contractors").getByText(NONE_SET)).toHaveClass("muted");
    expect(cardOf("Contractors").queryByRole("list", { name: "Standing acceptances" })).toBeNull();
    expect(cardOf("Contractors").queryByText(OUTSIDE_ORG)).toBeNull();
    expect(setOpener("Kauri laptops")).toHaveClass("secondary");
    expect(setOpener("Contractors")).toHaveClass("secondary");
  });
});

describe("LaptopProfilesSection: setting a Standing acceptance", () => {
  it("opens a form in the card, under its list, with Rule focused, both Rules and kinds in words, and the review day's bounds", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(setOpener("Kauri laptops"));

    const opened = screen.getByRole("form", { name: "Set a Standing acceptance in Kauri laptops" });
    expect(cardOf("Kauri laptops").getByRole("form")).toBe(opened);
    expect(ruleField()).toHaveFocus();
    expect(
      within(ruleField())
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([OUTSIDE_ORG, HASH_MISMATCH]);
    expect(
      within(devicesField())
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Company devices", "Personal devices"]);
    expect(reasonField()).toHaveValue("");
    expect(dateField()).toHaveAttribute("type", "date");
    expect(dateField()).toHaveValue("");
    expect(dateField()).toHaveAttribute("min", earliestUntil());
    const now = new Date();
    const aYearOn = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate());
    expect(dateField()).toHaveAttribute(
      "max",
      `${aYearOn.getFullYear()}-${String(aYearOn.getMonth() + 1).padStart(2, "0")}-${String(aYearOn.getDate()).padStart(2, "0")}`,
    );
    expect(within(opened).getByText(SET_NOTE)).toHaveClass("muted");
    expect(setButton()).toHaveClass("primary");
    expect(setCancel()).toHaveClass("secondary");
  });

  it("takes a pasted reason whole, and sends it trimmed", async () => {
    renderSection("admin", { setStandingAcceptance: () => json(201, outsidePersonal) });
    await screen.findByRole("heading", { name: "Kauri laptops" });
    const longest = "R".repeat(2000);

    await userEvent.click(setOpener("Kauri laptops"));
    await userEvent.click(reasonField());
    await userEvent.paste(`   ${longest}   `);
    expect(reasonField()).toHaveValue(`   ${longest}   `);
    pickDay(DAY);
    await userEvent.click(setButton());

    await vi.waitFor(() => expect(standingSends()).toHaveLength(1));
    expect(sent()).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ reason: longest }) }),
    ]);
  });

  it("keeps Set disabled while the reason is blank or no day is picked", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(setOpener("Kauri laptops"));
    expect(setButton()).toBeDisabled();
    await userEvent.type(reasonField(), "   ");
    pickDay(DAY);
    expect(setButton()).toBeDisabled();
    await userEvent.type(reasonField(), "Contractors");
    expect(setButton()).toBeEnabled();
    pickDay("");
    expect(setButton()).toBeDisabled();
  });

  it("sends the body, its reason trimmed and its review at the start of the day, after /api/me confirms the Team; the entry joins the list with focus on it", async () => {
    let tokens = 0;
    serve({
      me: meIn("org_kauri", "admin"),
      laptopProfiles: profilesOf(laptops, contractors),
      setStandingAcceptance: (_id, body) =>
        json(201, acceptance({ ...(body as Partial<StandingAcceptance>) })),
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
    const asked = callsTo("/api/me").length;

    await fillSet();
    await userEvent.click(setButton());

    await vi.waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    const [sentOne, ...more] = sent();
    expect(more).toEqual([]);
    expect(sentOne?.url).toBe(STANDING_PATH);
    expect(sentOne?.method).toBe("POST");
    const body = sentOne?.body as Record<string, string>;
    expect(Object.keys(body).sort()).toEqual(["deviceKind", "reason", "reviewAt", "ruleId"]);
    expect(body).toMatchObject({
      ruleId: "guard/device-login-outside-org",
      deviceKind: "personal",
      reason: "Contractors sign in to the client's org",
    });
    expect(Date.parse(body.reviewAt ?? "")).toBe(new Date(`${DAY}T00:00`).getTime());
    // The Team check came first, and the set went with its token.
    const paths = fetchMock.mock.calls.map(([input]) => String(input));
    expect(paths.lastIndexOf("/api/me")).toBeLessThan(paths.indexOf(STANDING_PATH));
    expect(callsTo("/api/me").length).toBe(asked + 1);
    expect(authorizations(STANDING_PATH)).toEqual(authorizations("/api/me").slice(-1));

    expect(entriesIn("Kauri laptops")).toEqual([
      [
        OUTSIDE_ORG,
        "Personal devices",
        "Contractors sign in to the client's org",
        `Review on ${dayWords(body.reviewAt ?? "")}`,
      ],
    ]);
    const [entry] = within(
      cardOf("Kauri laptops").getByRole("list", { name: "Standing acceptances" }),
    ).getAllByRole("listitem");
    await vi.waitFor(() => expect(entry).toHaveFocus());
    expect(entry).toHaveAttribute("tabindex", "-1");
    expect(cardOf("Kauri laptops").queryByText(NONE_SET)).toBeNull();
  });

  it("replaces the shown entry for the same Rule and kind, and leaves the others", async () => {
    const renewed = acceptance({
      id: "aaaaaaaa-0000-4000-8000-000000000009",
      deviceKind: "personal",
      reason: "Renewed for the next phase",
    });
    renderSection("admin", {
      laptopProfiles: listedWith([laptops, contractors], [outsideCompany, outsidePersonal]),
      setStandingAcceptance: () => json(201, renewed),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet("Renewed for the next phase");
    await userEvent.click(setButton());

    await vi.waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(entriesIn("Kauri laptops").map(([, kind, reason]) => [kind, reason])).toEqual([
      ["Company devices", "Contractors sign in to the client's org"],
      ["Personal devices", "Renewed for the next phase"],
    ]);
    const entry = cardOf("Kauri laptops").getByText("Renewed for the next phase").closest("li");
    await vi.waitFor(() => expect(entry).toHaveFocus());
  });

  // #585 and #837's double press: busy is aria-disabled, not disabled, so focus stays on Set.
  it("keeps Set busy (aria-disabled) and focused while it sends, and a second click or Enter sends nothing", async () => {
    const held = deferred<Response>();
    renderSection("admin", { setStandingAcceptance: () => held.promise });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    act(() => setButton().focus());
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(standingSends()).toHaveLength(1));
    expect(setButton()).toHaveAttribute("aria-busy", "true");
    expect(setButton()).toHaveAttribute("aria-disabled", "true");
    expect(setButton()).toBeEnabled();
    expect(setButton()).toHaveFocus();
    expect(ruleField()).toBeDisabled();
    expect(devicesField()).toBeDisabled();
    expect(reasonField()).toBeDisabled();
    expect(dateField()).toBeDisabled();
    expect(setCancel()).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(setButton());
    // Esc waits too, while it sends.
    await userEvent.keyboard("{Escape}");
    expect(setForm()).toBeInTheDocument();
    expect(standingSends()).toHaveLength(1);

    held.resolve(json(201, outsidePersonal));
    await vi.waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(standingSends()).toHaveLength(1);
  });

  it("keeps one form open at a time: while it's open, Add, every Edit and every Set wait", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(setOpener("Kauri laptops"));

    expect(addButton()).toBeDisabled();
    expect(editButton("Kauri laptops")).toBeDisabled();
    expect(editButton("Contractors")).toBeDisabled();
    expect(setOpener("Kauri laptops")).toBeDisabled();
    expect(setOpener("Contractors")).toBeDisabled();
    expect(screen.getAllByRole("form")).toHaveLength(1);
  });

  it.each([
    ["Add", () => addButton()],
    ["an Edit", () => editButton("Contractors")],
  ])("while %s's profile form is open, every Set waits", async (_case, opener) => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(opener());

    // An Edit's form takes its card's place, Set and all; every other card's Set waits.
    const shown = screen.getAllByRole("button", { name: /^Set a Standing acceptance in / });
    expect(shown.length).toBeGreaterThan(0);
    for (const button of shown) expect(button).toBeDisabled();
  });

  it.each([
    ["Cancel", () => userEvent.click(setCancel())],
    ["Esc", () => userEvent.keyboard("{Escape}")],
  ])("%s closes the form, sends nothing, and hands focus back to its opener", async (_c, close) => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(setOpener("Contractors"));
    await userEvent.type(
      within(screen.getByRole("form")).getByRole("textbox", { name: "Reason" }),
      "x",
    );
    await close();

    expect(screen.queryByRole("form")).toBeNull();
    expect(setOpener("Contractors")).toHaveFocus();
    expect(setOpener("Contractors")).toBeEnabled();
    expect(addButton()).toBeEnabled();
    expect(sends()).toEqual([]);
  });
});

describe("LaptopProfilesSection: a refused Standing acceptance", () => {
  /** Checks the line under Set, in exactly `words`, with the form open and holding what was typed. */
  async function expectRefusedWith(words: string) {
    const alert = await within(setForm()).findByRole("alert");
    expect(alert.textContent).toBe(words);
    expect(alert).toHaveClass("notice");
    expect(devicesField()).toHaveValue("personal");
    expect(reasonField()).toHaveValue("  Contractors sign in to the client's org ");
    expect(dateField()).toHaveValue(DAY);
    expect(setButton()).toBeEnabled();
    expect(setButton()).not.toHaveAttribute("aria-disabled");
  }

  it.each([
    // A 400 reads by field (#1232, below); any other refusal shows in the server's words.
    [
      "a 500, in the server's words",
      () => json(500, { error: "Internal error" }),
      "Internal error",
    ],
    ["a 409 for a Team not opened", () => json(409, {}), TEAM_NOT_OPENED],
    ["a 429", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
  ] as const)("on %s, shows its line under Set", async (_case, answer, words) => {
    renderSection("admin", { setStandingAcceptance: answer });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    await expectRefusedWith(words);
    expect(standingSends()).toHaveLength(1);
  });

  it.each([
    ["gets no answer", () => Promise.reject(new TypeError("Failed to fetch")), NOT_ANSWERING],
    ["is too many sign-ins", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
  ] as const)(
    "when the Team check %s, sends nothing and says so",
    async (_case, teamCheck, words) => {
      let asked = 0;
      renderSection("admin", {
        // The list's own Team check answers; the set's doesn't.
        me: () => (++asked === 1 ? meIn("org_kauri", "admin")() : teamCheck()),
        setStandingAcceptance: () => json(201, outsidePersonal),
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillSet();
      await userEvent.click(setButton());

      await expectRefusedWith(words);
      expect(standingSends()).toEqual([]);
    },
  );

  it("on a 403, says only an Admin sets them and asks the header for the Role again, once", async () => {
    const { refreshMe, roleChanged } = renderSection("admin", {
      setStandingAcceptance: () => json(403, { error: "Only an Admin can do this" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    await expectRefusedWith(ONLY_ADMIN_SETS);
    expect(refreshMe).toHaveBeenCalledOnce();
    expect(roleChanged).not.toHaveBeenCalled();
  });

  // #1232: a 400 reads as the Laptop profile form's does, one plain sentence under each field it names.
  it("on a 400 naming the review date, shows one sentence under Review date, with focus there and no code name", async () => {
    renderSection("admin", {
      setStandingAcceptance: () => json(400, { error: "reviewAt: is over a year from now" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    const sentence = await within(setForm()).findByText(
      "Pick a review date at most a year from today.",
    );
    expect(sentence).toHaveClass("field-problem");
    expect(dateField()).toHaveAttribute("aria-invalid", "true");
    expect(dateField()).toHaveAttribute("aria-describedby", sentence.id);
    expect(dateField()).toHaveFocus();
    for (const other of [ruleField(), devicesField(), reasonField()]) {
      expect(other).not.toHaveAttribute("aria-invalid");
    }
    expect(within(setForm()).queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toMatch(/reviewAt/);
    // The form keeps what was typed.
    expect(reasonField()).toHaveValue("  Contractors sign in to the client's org ");
    expect(dateField()).toHaveValue(DAY);
  });

  it.each([
    [
      "the Rule",
      "ruleId: isn't one Warden takes",
      ruleField,
      "Warden doesn't take this Rule. Reload the page and pick one again.",
    ],
    [
      "the Devices",
      "deviceKind: isn't one Warden takes",
      devicesField,
      "Warden doesn't take these Devices. Reload the page and pick again.",
    ],
    [
      "the reason",
      "reason: is over 2000 characters",
      reasonField,
      "A reason can be at most 2,000 characters.",
    ],
  ] as const)(
    "on a 400 naming %s, shows its sentence under that field",
    async (_case, words, field, sentence) => {
      renderSection("admin", { setStandingAcceptance: () => json(400, { error: words }) });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillSet();
      await userEvent.click(setButton());

      const shown = await within(setForm()).findByText(sentence);
      expect(field()).toHaveAttribute("aria-invalid", "true");
      expect(field()).toHaveAttribute("aria-describedby", shown.id);
      expect(field()).toHaveFocus();
      expect(within(setForm()).queryByRole("alert")).toBeNull();
    },
  );

  it.each([
    ["naming no field on screen", "setBy: holds a field Warden doesn't take: setBy"],
    ["with no <path>: shape", "Something went wrong"],
  ])(
    "on a 400 %s, says only the line under Set, never the server's words",
    async (_case, words) => {
      renderSection("admin", { setStandingAcceptance: () => json(400, { error: words }) });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillSet();
      await userEvent.click(setButton());

      await expectRefusedWith(
        "Warden refused this Standing acceptance. Check each field and try again.",
      );
      expect(screen.queryByText(words)).toBeNull();
      for (const field of [ruleField(), devicesField(), reasonField(), dateField()]) {
        expect(field).not.toHaveAttribute("aria-invalid");
      }
    },
  );

  it("takes a field's sentence away when that field is edited, leaving the others", async () => {
    renderSection("admin", {
      setStandingAcceptance: () =>
        json(400, { error: "reason: is over 2000 characters; reviewAt: is over a year from now" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());
    await within(setForm()).findByText("Pick a review date at most a year from today.");
    pickDay(earliestUntil(new Date(Date.now() + 19 * DAYS)));

    expect(
      within(setForm()).queryByText("Pick a review date at most a year from today."),
    ).toBeNull();
    expect(dateField()).not.toHaveAttribute("aria-invalid");
    expect(dateField()).not.toHaveAttribute("aria-describedby");
    expect(
      within(setForm()).getByText("A reason can be at most 2,000 characters."),
    ).toBeInTheDocument();
    expect(reasonField()).toHaveAttribute("aria-invalid", "true");
  });

  it("on a 404, says the profile is gone, keeps the form with what was typed, and reads the list again", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1 ? profilesOf(laptops, contractors)() : profilesOf(contractors)(),
      setStandingAcceptance: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    await expectRefusedWith(GONE);
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Kauri laptops" })).toBeNull(),
    );
    // The form stays, with what was typed, once its profile has left the list.
    await expectRefusedWith(GONE);
  });

  it.each([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 2xx whose body isn't a Standing acceptance", () => json(201, {})],
  ] as const)(
    "on %s to the set, says it may have been set and reads the list again, which shows it",
    async (_case, answer) => {
      let reads = 0;
      renderSection("admin", {
        laptopProfiles: () =>
          ++reads === 1
            ? profilesOf(laptops, contractors)()
            : listedWith([laptops, contractors], [outsidePersonal])(),
        setStandingAcceptance: answer,
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillSet();
      await userEvent.click(setButton());

      await expectRefusedWith(MAYBE_SET);
      await vi.waitFor(() => expect(reads).toBe(2));
      expect(
        await cardOf("Kauri laptops").findByText("Personal laptops on the client's org too"),
      ).toBeInTheDocument();
      await expectRefusedWith(MAYBE_SET);
      expect(standingSends()).toHaveLength(1);
    },
  );

  // A set that lands before the list read again answers would be wiped by that older read (#842 review).
  it("on no answer to the set, keeps Set busy until the list read again answers, and a press then sends nothing", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    let posts = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      setStandingAcceptance: () =>
        ++posts === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : json(201, outsidePersonal),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    expect((await within(setForm()).findByRole("alert")).textContent).toBe(MAYBE_SET);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(setButton()).toHaveAttribute("aria-busy", "true");
    expect(setButton()).toHaveAttribute("aria-disabled", "true");
    // The fields stay open to typing: only Set waits.
    expect(reasonField()).toBeEnabled();
    await userEvent.click(setButton());
    expect(standingSends()).toHaveLength(1);

    // The read again answers without the set, as it was served before any second set could land.
    reread.resolve(profilesOf(laptops, contractors)());
    await vi.waitFor(() => expect(setButton()).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(setButton());

    expect(
      await cardOf("Kauri laptops").findByText("Personal laptops on the client's org too"),
    ).toBeInTheDocument();
    expect(standingSends()).toHaveLength(2);
  });

  it("ends the session when the set answers 401", async () => {
    const { onSessionEnded } = renderSection("admin", {
      setStandingAcceptance: () => json(401, {}),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillSet();
    await userEvent.click(setButton());

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });
});

// The owner's feedback on #657 (#1222): the Team id showed only on Me, after People. Setup now shows the install and
// login commands, with the Team id, and gives an Admin with no profile one in place.
const INSTALL = "Install Guard Local on a laptop";
const INSTALL_LINE =
  "Each person with a Laptop profile runs these on the laptop they code on (Linux or macOS), as themselves, not with sudo. Me shows them the same steps.";
const YOU_HAVE = "You have this profile.";
const HELD = "You already have a Laptop profile.";
const NOT_ADMIN_GIVES = "Only an Admin gives Laptop profiles.";
const MAYBE_GIVEN =
  "Warden's server didn't answer, so the profile may have been given. Check the list before you try again.";
const GIVE_PATH = "/api/team/members/user_1/laptop-profile";

/** The list with `userId` holding `held`, one of `profiles`. */
const heldBy =
  (userId: string, held: LaptopProfile, ...profiles: LaptopProfile[]) =>
  () =>
    json(200, {
      profiles,
      assignments: [{ userId, laptopProfileId: held.id }],
      standingAcceptances: [],
    });

const installHeading = () => screen.queryByRole("heading", { level: 3, name: INSTALL });
const installList = () => screen.getByRole("list", { name: INSTALL });
/** Each install step's command, in order. */
const installCommands = () =>
  within(installList())
    .getAllByRole("listitem")
    .map((step) => step.querySelector("pre > code")?.textContent);
const giveButton = (name: string) =>
  screen.getByRole("button", { name: `Use ${name} on my laptop` });
const anyGiveButton = () => screen.queryByRole("button", { name: /^Use .* on my laptop$/ });
const gives = () => callsTo(GIVE_PATH).filter(([, init]) => init?.method === "PUT");

describe("LaptopProfilesSection: installing Guard Local", () => {
  it.each([
    ["holds no profile", profilesOf(laptops, contractors)],
    ["holds one", heldBy("user_1", contractors, laptops, contractors)],
  ] as const)(
    "shows an Admin who %s the install and login commands after the list, with the page's origin and the Team's id",
    async (_case, list) => {
      renderSection("admin", { laptopProfiles: list });

      const heading = await screen.findByRole("heading", { level: 3, name: INSTALL });
      expect(
        profileList().compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getByText(INSTALL_LINE)).toBeInTheDocument();
      expect(installCommands()).toEqual([
        `curl -fsSL ${location.origin}/api/guard-local/install.sh | sh`,
        "guard-local login --team org_kauri",
      ]);
      const [install, link] = within(installList()).getAllByRole("listitem");
      if (!install || !link) throw new Error("two steps");
      expect(install.textContent).toMatch(/^Install Guard Local:/);
      expect(link.textContent).toMatch(/^Link it to you:/);
      expect(link).toHaveTextContent(
        `It asks whether this is a Company device or a Personal device, then shows a code. Enter the code at ${location.origin}/device, signed in to Warden.`,
      );
      expect(within(link).getByRole("link", { name: `${location.origin}/device` })).toHaveAttribute(
        "href",
        "/device",
      );
    },
  );

  it("shows the new Team's id in the login command once Setup moves to another Team", async () => {
    const { switchTo } = renderSection("admin");
    await screen.findByRole("heading", { level: 3, name: INSTALL });

    switchTo("org_rata");

    await vi.waitFor(() => expect(installCommands()[1]).toBe("guard-local login --team org_rata"));
    expect(screen.queryByText(/org_kauri/)).toBeNull();
  });

  it("shows no commands in a Team with no Laptop profile", async () => {
    renderSection("admin", { laptopProfiles: profilesOf() });

    expect(await screen.findByText(NONE_YET)).toBeInTheDocument();
    expect(installHeading()).toBeNull();
    expect(screen.queryByText(/guard-local/)).toBeNull();
  });

  it.each<Role>(["lead", "member"])("shows a %s no commands", async (role) => {
    renderSection(role);

    expect(screen.getByText(ADMIN_SETS_UP)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(installHeading()).toBeNull();
    expect(screen.queryByText(/guard-local/)).toBeNull();
  });
});

describe("LaptopProfilesSection: Use on my laptop", () => {
  it("gives an Admin with no profile the one pressed, after /api/me confirms the Team; its card says so, focused, and no card offers it", async () => {
    const sent: [string, unknown][] = [];
    const { refreshMe } = renderSection("admin", {
      assignLaptopProfile: (userId, body) => (sent.push([userId, body]), noContent()),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });
    expect(giveButton("Kauri laptops")).toHaveClass("secondary");
    expect(giveButton("Kauri laptops").textContent).toBe("Use on my laptop");
    expect(screen.queryByText(YOU_HAVE)).toBeNull();

    await userEvent.click(giveButton("Contractors"));

    const given = await cardOf("Contractors").findByText(YOU_HAVE);
    expect(given).toHaveClass("muted");
    // Focus takes the place of the button that went, never the page body.
    expect(given).toHaveFocus();
    expect(cardOf("Kauri laptops").queryByText(YOU_HAVE)).toBeNull();
    expect(anyGiveButton()).toBeNull();
    // Only if she holds none, so a give from a stale tab never replaces one (#1247).
    expect(sent).toEqual([["user_1", { laptopProfileId: contractors.id, onlyIfNoneHeld: true }]]);
    // Sent once /api/me named Setup's Team: the list's check, then the give's.
    const asked = fetchMock.mock.calls.map(([input]) => String(input));
    expect(asked.lastIndexOf("/api/me")).toBeLessThan(asked.indexOf(GIVE_PATH));
    expect(asked.filter((url) => url === "/api/me")).toHaveLength(2);
    // The commands stay as they are.
    expect(installCommands()[1]).toBe("guard-local login --team org_kauri");
    expect(refreshMe).not.toHaveBeenCalled();
  });

  it("shows an Admin who holds a profile that it's theirs on its card, and no card offers Use on my laptop", async () => {
    renderSection("admin", {
      laptopProfiles: heldBy("user_1", contractors, laptops, contractors),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    expect(cardOf("Contractors").getByText(YOU_HAVE)).toHaveClass("muted");
    expect(cardOf("Kauri laptops").queryByText(YOU_HAVE)).toBeNull();
    expect(anyGiveButton()).toBeNull();
  });

  it("offers it while only someone else holds a profile", async () => {
    renderSection("admin", {
      laptopProfiles: heldBy("user_2", contractors, laptops, contractors),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    expect(giveButton("Kauri laptops")).toBeInTheDocument();
    expect(giveButton("Contractors")).toBeInTheDocument();
    expect(screen.queryByText(YOU_HAVE)).toBeNull();
  });

  /** Checks the line in `name`'s card, in exactly `words`, with Use on my laptop back. */
  function expectGiveRefused(name: string, words: string) {
    const alert = cardOf(name).getByRole("alert");
    expect(alert.textContent).toBe(words);
    expect(alert).toHaveClass("notice");
    expect(giveButton(name)).not.toHaveAttribute("aria-disabled");
    expect(giveButton(name)).not.toHaveAttribute("aria-busy");
  }

  it("on a 403, says only an Admin gives them and asks the header for the Role again", async () => {
    const { refreshMe, roleChanged } = renderSection("admin", {
      assignLaptopProfile: () => json(403, { error: "Only an Admin can do this" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    await cardOf("Kauri laptops").findByRole("alert");
    expectGiveRefused("Kauri laptops", NOT_ADMIN_GIVES);
    expect(refreshMe).toHaveBeenCalledOnce();
    expect(roleChanged).not.toHaveBeenCalled();
  });

  it.each([
    ["a 403 coded no_team", () => json(403, { error: "No Team", code: "no_team" })],
    ["a 404 for the person", () => json(404, { error: "No such member" })],
  ] as const)(
    "on %s, asks the header who's signed in again and says to choose a Team",
    async (_case, answer) => {
      const { refreshMe } = renderSection("admin", { assignLaptopProfile: answer });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await userEvent.click(giveButton("Kauri laptops"));

      await cardOf("Kauri laptops").findByRole("alert");
      expectGiveRefused("Kauri laptops", CHOOSE_A_TEAM);
      expect(refreshMe).toHaveBeenCalledOnce();
    },
  );

  it("on a 404 for the profile, says it's gone and reads the list again", async () => {
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () =>
        ++reads === 1 ? profilesOf(laptops, contractors)() : profilesOf(contractors)(),
      assignLaptopProfile: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    expect((await screen.findByRole("alert")).textContent).toBe(GONE);
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Kauri laptops" })).toBeNull(),
    );
    // The line stays once its card has left the list, above it.
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe(GONE);
    expect(profileList()).not.toContainElement(alert);
    expect(giveButton("Contractors")).toBeInTheDocument();
    expect(gives()).toHaveLength(1);
  });

  it("on no answer to the give, says it may have been given, reads the list again, and a press while that read runs sends nothing", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      assignLaptopProfile: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    expect((await cardOf("Kauri laptops").findByRole("alert")).textContent).toBe(MAYBE_GIVEN);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(giveButton("Kauri laptops")).toHaveAttribute("aria-busy", "true");
    expect(giveButton("Kauri laptops")).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(giveButton("Kauri laptops"));
    expect(gives()).toHaveLength(1);

    // The read again shows the profile given after all.
    reread.resolve(heldBy("user_1", laptops, laptops, contractors)());

    expect(await cardOf("Kauri laptops").findByText(YOU_HAVE)).toBeInTheDocument();
    expect(anyGiveButton()).toBeNull();
    expect(gives()).toHaveLength(1);
  });

  // A stale tab (#1247): another tab gave her Contractors since this one read the list.
  it("on a 409 profile_held, says she already has one, reads the list again, and then shows the one she holds with no Use on my laptop", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      assignLaptopProfile: () =>
        json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    expect((await cardOf("Kauri laptops").findByRole("alert")).textContent).toBe(HELD);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(cardOf("Contractors").queryByRole("alert")).toBeNull();
    // While the read again runs, a press sends nothing.
    expect(giveButton("Kauri laptops")).toHaveAttribute("aria-busy", "true");
    await userEvent.click(giveButton("Contractors"));
    expect(gives()).toHaveLength(1);

    reread.resolve(heldBy("user_1", contractors, laptops, contractors)());

    const held = await cardOf("Contractors").findByText(YOU_HAVE);
    expect(cardOf("Kauri laptops").queryByText(YOU_HAVE)).toBeNull();
    expect(anyGiveButton()).toBeNull();
    // The line stays on the pressed card once the read answers, so it's read in a browser, where that's at once.
    expect(cardOf("Kauri laptops").getByRole("alert").textContent).toBe(HELD);
    // The pressed button went: focus takes the line on the card she holds, never the page body.
    expect(held).toHaveFocus();
    expect(gives()).toHaveLength(1);
  });

  // Taken away again since the 409 (People): the read again shows none held, so the line would contradict the button.
  it("on a 409 profile_held whose read again shows she holds none, takes the line away and offers Use on my laptop again", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      assignLaptopProfile: () =>
        json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));
    expect((await cardOf("Kauri laptops").findByRole("alert")).textContent).toBe(HELD);
    await vi.waitFor(() => expect(reads).toBe(2));

    reread.resolve(profilesOf(laptops, contractors)());

    await vi.waitFor(() =>
      expect(giveButton("Kauri laptops")).not.toHaveAttribute("aria-busy", "true"),
    );
    expect(screen.queryByText(HELD)).toBeNull();
    expect(giveButton("Contractors")).toBeInTheDocument();
    expect(screen.queryByText(YOU_HAVE)).toBeNull();
  });

  // The card she holds is an open Edit form, so it has no "You have this profile." to take focus.
  it("on a 409 profile_held, focuses the line on the pressed card when the card she holds is open in Edit", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      assignLaptopProfile: () =>
        json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });
    await userEvent.click(editButton("Contractors"));
    screen.getByRole("form", { name: "Edit Contractors" });

    await userEvent.click(giveButton("Kauri laptops"));
    await vi.waitFor(() => expect(reads).toBe(2));

    reread.resolve(heldBy("user_1", contractors, laptops, contractors)());

    await vi.waitFor(() => expect(anyGiveButton()).toBeNull());
    expect(screen.getByRole("form", { name: "Edit Contractors" })).toBeInTheDocument();
    const line = cardOf("Kauri laptops").getByRole("alert");
    expect(line.textContent).toBe(HELD);
    expect(line).toHaveFocus();
  });

  it("keeps the pressed button busy (aria-disabled) while the give runs, and a second press sends nothing", async () => {
    const answer = deferred<Response>();
    renderSection("admin", { assignLaptopProfile: () => answer.promise });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));
    await vi.waitFor(() => expect(gives()).toHaveLength(1));
    expect(giveButton("Kauri laptops")).toHaveAttribute("aria-busy", "true");
    expect(giveButton("Kauri laptops")).toHaveAttribute("aria-disabled", "true");
    expect(giveButton("Kauri laptops")).toHaveFocus();
    await userEvent.click(giveButton("Kauri laptops"));
    await userEvent.click(giveButton("Contractors"));
    expect(gives()).toHaveLength(1);

    answer.resolve(noContent());
    expect(await cardOf("Kauri laptops").findByText(YOU_HAVE)).toBeInTheDocument();
  });

  it.each([
    ["gets no answer", () => Promise.reject(new TypeError("Failed to fetch")), NOT_ANSWERING],
    ["is too many sign-ins", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
    ["finds the Team not opened", () => json(409, {}), TEAM_NOT_OPENED],
  ] as const)(
    "when the Team check %s, sends nothing and says so in the card",
    async (_case, teamCheck, words) => {
      let asked = 0;
      renderSection("admin", {
        // The list's own Team check answers; the give's doesn't.
        me: () => (++asked === 1 ? meIn("org_kauri", "admin")() : teamCheck()),
        assignLaptopProfile: () => noContent(),
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await userEvent.click(giveButton("Kauri laptops"));

      await cardOf("Kauri laptops").findByRole("alert");
      expectGiveRefused("Kauri laptops", words);
      expect(gives()).toEqual([]);
    },
  );

  it.each([
    [
      "a 409 for a Team not opened",
      () =>
        json(409, {
          error:
            "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
          code: "team_not_opened",
        }),
      TEAM_NOT_OPENED,
    ],
    ["a 429", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
  ] as const)("on %s, says so in the card", async (_case, answer, words) => {
    renderSection("admin", { assignLaptopProfile: answer });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    await cardOf("Kauri laptops").findByRole("alert");
    expectGiveRefused("Kauri laptops", words);
  });

  // A refused give left its card's button busy whenever a later Save read the list again (#1222 review).
  it.each([
    ["a 403", () => json(403, { error: "Only an Admin can do this" }), NOT_ADMIN_GIVES],
    [
      "no answer, once its read again has answered",
      () => Promise.reject(new TypeError("Failed to fetch")),
      MAYBE_GIVEN,
    ],
  ] as const)(
    "after a give refused with %s, a Save's read again keeps that card's button waiting, never busy",
    async (_case, answer, words) => {
      const saveReread = deferred<Response>();
      let reads = 0;
      let saved = false;
      renderSection("admin", {
        // Every read answers (the give's own read again too) until the Save's, which is held open.
        laptopProfiles: () => (
          ++reads,
          saved ? saveReread.promise : profilesOf(laptops, contractors)()
        ),
        assignLaptopProfile: answer,
        saveLaptopProfile: () => ((saved = true), Promise.reject(new TypeError("Failed to fetch"))),
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await userEvent.click(giveButton("Kauri laptops"));
      expect((await cardOf("Kauri laptops").findByRole("alert")).textContent).toBe(words);
      await vi.waitFor(() =>
        expect(giveButton("Kauri laptops")).not.toHaveAttribute("aria-disabled"),
      );
      const readsBeforeSave = reads;

      await fillAdd();
      await userEvent.click(save());
      await vi.waitFor(() => expect(reads).toBe(readsBeforeSave + 1));
      await vi.waitFor(() => expect(save()).toHaveAttribute("aria-busy", "true"));

      expect(giveButton("Kauri laptops")).toHaveAttribute("aria-disabled", "true");
      expect(giveButton("Kauri laptops")).not.toHaveAttribute("aria-busy");
      expect(giveButton("Contractors")).not.toHaveAttribute("aria-busy");

      saveReread.resolve(profilesOf(laptops, contractors)());
      await vi.waitFor(() =>
        expect(giveButton("Kauri laptops")).not.toHaveAttribute("aria-disabled"),
      );
    },
  );

  it("ends the session when the give answers 401", async () => {
    const { onSessionEnded } = renderSection("admin", {
      assignLaptopProfile: () => json(401, {}),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
  });
});

// The owner's Ready feedback on #562 (#1267): an Admin who just made a profile was asked to give it to herself in a
// second step. Add's form asks while creating, and one Save makes it and gives it to her.
describe("LaptopProfilesSection: Use this profile on my laptop", () => {
  /** `later` comes after `earlier` in the page. */
  const expectAfter = (earlier: HTMLElement, later: HTMLElement) =>
    expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  /** Each POST and PUT sent, in order, as `<method> <path>`. */
  const writes = () =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === "POST" || init?.method === "PUT")
      .map(([input, init]) => `${init?.method} ${String(input)}`);

  it("shows the box on Add's form while the Admin holds no profile, ticked as it opens, after the Langfuse fields and before Save", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());
    await userEvent.type(hostField(), "https://cloud.langfuse.com");

    const box = hereBox();
    if (box === null) throw new Error("Add's form has the box");
    expect(box).toBeChecked();
    expect(box).toBeEnabled();
    // The Product form's Internet-facing look: the whole label row is its target.
    expect(box.closest("label")).toHaveClass("check");
    expectAfter(secretKeyField(), box);
    expectAfter(box, save());

    // Unticked, then opened again, it's ticked again.
    await userEvent.click(box);
    expect(box).not.toBeChecked();
    await userEvent.click(cancel());
    await userEvent.click(addButton());
    expect(hereBox()).toBeChecked();
  });

  it("shows no box on Add's form while the Admin holds a profile", async () => {
    renderSection("admin", {
      laptopProfiles: heldBy("user_1", contractors, laptops, contractors),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(addButton());

    expect(screen.getByRole("form", { name: ADD })).toBeInTheDocument();
    expect(hereBox()).toBeNull();
  });

  it("shows no box on an Edit form, while the Admin holds no profile", async () => {
    renderSection("admin");
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(editButton("Kauri laptops"));

    expect(screen.getByRole("form", { name: "Edit Kauri laptops" })).toBeInTheDocument();
    expect(hereBox()).toBeNull();
  });

  it("ticked, one Save creates the profile and then gives it to her, busy until the give answers; her new card then says so, focus on its name", async () => {
    const give = deferred<Response>();
    const bodies: [string, unknown][] = [];
    renderSection("admin", {
      saveLaptopProfile: () => json(201, added),
      assignLaptopProfile: (userId, body) => (bodies.push([userId, body]), give.promise),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd({ use: true });
    expect(hereBox()).toBeChecked();
    await userEvent.click(save());

    await vi.waitFor(() => expect(gives()).toHaveLength(1));
    expect(writes()).toEqual([`POST ${PATH}`, `PUT ${GIVE_PATH}`]);
    expect(bodies).toEqual([["user_1", { laptopProfileId: added.id, onlyIfNoneHeld: true }]]);
    // Busy through both calls: the form stays, its fields and the box waiting, and a press sends nothing more.
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    expect(hereBox()).toBeDisabled();
    expect(screen.queryByRole("heading", { name: "Interns" })).toBeNull();
    await userEvent.click(save());
    expect(writes()).toEqual([`POST ${PATH}`, `PUT ${GIVE_PATH}`]);

    give.resolve(noContent());

    const name = await screen.findByRole("heading", { name: "Interns" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(screen.queryByRole("form")).toBeNull();
    expect(
      within(profileList())
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual(["Kauri laptops", "Contractors", "Interns"]);
    expect(cardOf("Interns").getByText(YOU_HAVE)).toHaveClass("muted");
    expect(anyGiveButton()).toBeNull();
  });

  it("unticked, Save creates the profile and sends no give, and the new card offers Use on my laptop", async () => {
    renderSection("admin", {
      saveLaptopProfile: () => json(201, added),
      assignLaptopProfile: () => noContent(),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd();
    await userEvent.click(save());

    const name = await screen.findByRole("heading", { name: "Interns" });
    await vi.waitFor(() => expect(name).toHaveFocus());
    expect(writes()).toEqual([`POST ${PATH}`]);
    expect(giveButton("Interns")).toBeInTheDocument();
    expect(screen.queryByText(YOU_HAVE)).toBeNull();
  });

  it.each([
    ["a 400 by field", () => json(400, { error: OWNERS_400 })],
    [
      "a 409 for a name in use",
      () =>
        json(409, {
          error: "Another Laptop profile in your Team has that name",
          code: "name_taken",
        }),
    ],
    ["a 403", () => json(403, { error: "Only an Admin can do this" })],
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as const)("ticked, a create refused with %s sends no give", async (_case, answer) => {
    renderSection("admin", {
      saveLaptopProfile: answer,
      assignLaptopProfile: () => noContent(),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd({ use: true });
    await userEvent.click(save());

    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    await vi.waitFor(() => expect(save()).not.toHaveAttribute("aria-busy"));
    // The form keeps today's handling: open, with what was typed, the box still ticked.
    expect(nameField()).toHaveValue("  Interns ");
    expect(hereBox()).toBeChecked();
    expect(gives()).toEqual([]);
  });

  it.each([
    [
      "a 409 profile_held",
      () => json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
      HELD,
      // Given meanwhile, in another tab: the read again shows Contractors as hers.
      heldBy("user_1", contractors, laptops, contractors, added),
      0,
    ],
    ["a 403", () => json(403, { error: "Only an Admin can do this" }), NOT_ADMIN_GIVES, null, 1],
    [
      "a 403 coded no_team",
      () => json(403, { error: "No Team", code: "no_team" }),
      CHOOSE_A_TEAM,
      null,
      1,
    ],
    ["too many attempts", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30), null, 0],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      MAYBE_GIVEN,
      profilesOf(laptops, contractors, added),
      0,
    ],
  ] as const)(
    "ticked, a create that lands and a give refused with %s keeps the profile, the form closed, and says so in its card",
    async (_case, answer, words, reread, asksAgain) => {
      let reads = 0;
      const { refreshMe } = renderSection("admin", {
        laptopProfiles: () =>
          ++reads === 1 || reread === null ? profilesOf(laptops, contractors)() : reread(),
        saveLaptopProfile: () => json(201, added),
        assignLaptopProfile: answer,
      });
      await screen.findByRole("heading", { name: "Kauri laptops" });

      await fillAdd({ use: true });
      await userEvent.click(save());

      const name = await screen.findByRole("heading", { name: "Interns" });
      await vi.waitFor(() => expect(cardOf("Interns").getByRole("alert").textContent).toBe(words));
      expect(cardOf("Interns").getByRole("alert")).toHaveClass("notice");
      expect(screen.queryByRole("form")).toBeNull();
      expect(name).toHaveFocus();
      expect(refreshMe).toHaveBeenCalledTimes(asksAgain);
      if (reread !== null) await vi.waitFor(() => expect(reads).toBe(2));
      if (words === HELD) {
        // The read again shows the profile she holds, and no card offers the button.
        await vi.waitFor(() => expect(cardOf("Contractors").getByText(YOU_HAVE)).toBeVisible());
        expect(anyGiveButton()).toBeNull();
        expect(cardOf("Interns").getByRole("alert").textContent).toBe(HELD);
      } else {
        await vi.waitFor(() => expect(giveButton("Interns")).not.toHaveAttribute("aria-disabled"));
        expect(screen.queryByText(YOU_HAVE)).toBeNull();
      }
      expect(cardOf("Interns").getByRole("heading", { name: "Interns" })).toBeInTheDocument();
      expect(sends()).toHaveLength(1);
      expect(gives()).toHaveLength(1);
    },
  );

  // The two answers that take the line off the new card: a 404 says the profile has gone, and a 401 ends the session.
  it("ticked, a create that lands and a give answered 404 puts the line above the list, focused, and reads the list again", async () => {
    const reread = deferred<Response>();
    let reads = 0;
    renderSection("admin", {
      laptopProfiles: () => (++reads === 1 ? profilesOf(laptops, contractors)() : reread.promise),
      saveLaptopProfile: () => json(201, added),
      assignLaptopProfile: () => json(404, { error: "No such Laptop profile in your Team" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd({ use: true });
    await userEvent.click(save());

    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe(GONE);
    await vi.waitFor(() => expect(line).toHaveFocus());
    expect(profileList()).not.toContainElement(line);
    expect(screen.queryByRole("form")).toBeNull();
    await vi.waitFor(() => expect(reads).toBe(2));

    // Deleted meanwhile: the read again lists the Team's profiles without it.
    reread.resolve(profilesOf(laptops, contractors)());

    await vi.waitFor(() => expect(screen.queryByRole("heading", { name: "Interns" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toBe(GONE);
    expect(sends()).toHaveLength(1);
    expect(gives()).toHaveLength(1);
  });

  it("ticked, a create that lands and a give answered 401 ends the session", async () => {
    const { onSessionEnded } = renderSection("admin", {
      saveLaptopProfile: () => json(201, added),
      assignLaptopProfile: () => json(401, {}),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await fillAdd({ use: true });
    await userEvent.click(save());

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce());
    expect(gives()).toHaveLength(1);
  });

  // A Retry's list that answers while the Save runs is the list the profile joins: the give's read again starts from
  // it, so its line, and Add's Save, wait for that read (#842), as they do on the list the press found (#1267 review).
  it("ticked, when a Retry's list answers while the Save runs and the give is refused with a 409 profile_held, the line stays and Add's Save waits until the read again answers", async () => {
    const create = deferred<Response>();
    const reread = deferred<Response>();
    let reads = 0;
    let given = 0;
    renderSection("admin", {
      laptopProfiles: () => {
        reads += 1;
        // The card's give's read again gets no answer, which puts Retry above the list; the Save's give's is held.
        if (reads === 2) return Promise.reject(new TypeError("Failed to fetch"));
        if (reads === 4) return reread.promise;
        return profilesOf(laptops, contractors)();
      },
      saveLaptopProfile: () => create.promise,
      assignLaptopProfile: () =>
        ++given === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });
    await userEvent.click(giveButton("Kauri laptops"));
    const retry = await screen.findByRole("button", { name: "Retry loading the Laptop profiles" });
    await vi.waitFor(() =>
      expect(giveButton("Kauri laptops")).not.toHaveAttribute("aria-disabled"),
    );

    await fillAdd({ use: true });
    await userEvent.click(save());
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    await userEvent.click(retry);
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Retry loading the Laptop profiles" }),
      ).toBeNull(),
    );
    expect(reads).toBe(3);

    create.resolve(json(201, added));

    await vi.waitFor(() => expect(reads).toBe(4));
    expect(cardOf("Interns").getByRole("alert").textContent).toBe(HELD);
    await userEvent.click(addButton());
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");

    reread.resolve(heldBy("user_1", contractors, laptops, contractors, added)());

    await vi.waitFor(() => expect(cardOf("Contractors").getByText(YOU_HAVE)).toBeVisible());
    expect(cardOf("Interns").getByRole("alert").textContent).toBe(HELD);
    expect(save()).not.toHaveAttribute("aria-busy");
    expect(gives()).toHaveLength(2);
  });

  it("while a card's give runs, Add's Save waits; once that give lands the box goes, and the next Save sends no give", async () => {
    const cardGive = deferred<Response>();
    renderSection("admin", {
      saveLaptopProfile: () => json(201, added),
      assignLaptopProfile: () => cardGive.promise,
    });
    await screen.findByRole("heading", { name: "Kauri laptops" });

    await userEvent.click(giveButton("Kauri laptops"));
    await vi.waitFor(() => expect(gives()).toHaveLength(1));
    await fillAdd({ use: true });
    expect(hereBox()).toBeChecked();
    expect(save()).toHaveAttribute("aria-busy", "true");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(save());
    expect(sends()).toEqual([]);

    cardGive.resolve(noContent());

    await vi.waitFor(() => expect(hereBox()).toBeNull());
    expect(cardOf("Kauri laptops").getByText(YOU_HAVE)).toBeInTheDocument();
    expect(save()).not.toHaveAttribute("aria-busy");
    await userEvent.click(save());

    expect(await screen.findByRole("heading", { name: "Interns" })).toBeInTheDocument();
    expect(sends()).toHaveLength(1);
    expect(gives()).toHaveLength(1);
    expect(cardOf("Interns").queryByText(YOU_HAVE)).toBeNull();
  });
});
