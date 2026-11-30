// The Me page (People spec #561, stories 5 to 7): the first-day section with what Warden collects, the link step and
// where to go next, hidden and brought back. Each case renders MePage alone with spy props, as People's do; where a
// first visit lands is AppShell.test.tsx's.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayWords } from "../src/date-words.ts";
import { MePage } from "../src/Me.tsx";
import { callsTo, deferred, fetchMock, json, serve, type Routes } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const PSEUDONYM = "ab12cd34".repeat(8);
const LINK = { pseudonym: PSEUDONYM, linkedAt: "2026-11-30T09:00:00.000Z" };
const NO_TEAM = { error: "Choose a Team first", code: "no_team" };

/** /api/me's answer for user_1 in `team`: what the Team check before each read and write asks. */
const meIn = (role: Role, team = "org_a") =>
  json(200, { userId: "user_1", team, role, level: "quick", firstVisit: false });

/**
 * Renders MePage alone as `role` in org_a, with /api/me (in org_a), the first day (shown, at the Details tier) and no
 * link answered unless `routes` says otherwise.
 */
function renderMe(role: Role = "member", routes: Routes = {}) {
  serve({
    me: () => meIn(role),
    firstDay: () => json(200, { dismissed: false, privacyTier: "details" }),
    pseudonymLink: () => json(200, { link: null }),
    ...routes,
  });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a", role, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  render(<MePage {...props} />);
  return props;
}

const firstDay = () => screen.findByRole("region", { name: "Your first day" });
const userNameField = () => screen.getByRole("textbox", { name: "Your laptop user name" });
const linkButton = () => screen.getByRole("button", { name: "Link" });

/** As renderMe, then types "ada" into the link step's field and presses Link. */
async function linkAda(routes: Routes, role: Role = "member") {
  const props = renderMe(role, routes);
  await firstDay();
  await userEvent.type(
    await screen.findByRole("textbox", { name: "Your laptop user name" }),
    "ada",
  );
  await userEvent.click(linkButton());
  return props;
}

describe("MePage", () => {
  it("says it's loading, then shows Me, the first day and what Warden collects, at the Team's tier in Setup's words", async () => {
    renderMe();

    expect(screen.getByRole("heading", { level: 1, name: "Me" })).toBeInTheDocument();
    expect(screen.getByText("Loading your page…")).toBeInTheDocument();
    const section = within(await firstDay());

    expect(section.getByRole("heading", { level: 2, name: "Your first day" })).toBeInTheDocument();
    const collects = section.getByRole("heading", {
      level: 3,
      name: "What Warden collects about you",
    });
    expect(collects).toBeInTheDocument();
    const lines = within(section.getByRole("list", { name: "What Warden collects about you" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(lines).toEqual([
      "When the agent hook is on, it sends what your coding agent does, at your Team's Privacy tier: Details: adds commands, file paths and URLs",
      "Warden redacts what arrives, whatever the tier.",
      "Your laptop user name is never stored. Warden keeps a pseudonym made from it, and other people in your Team see only the pseudonym.",
      "A flag on a session means your agent's setup didn't cover something, not that you did wrong.",
    ]);
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
    expect(callsTo("/api/me/first-day")).toHaveLength(1);
  });

  it.each<[Role, string[][]]>([
    [
      "member",
      [
        ["Findings: what's open in your Team's code", "/findings"],
        ["Overview: where your Team is on the journey", "/overview"],
      ],
    ],
    [
      "lead",
      [
        ["Findings: what's open in your Team's code", "/findings"],
        ["Overview: where your Team is on the journey", "/overview"],
      ],
    ],
    [
      "admin",
      [
        ["Findings: what's open in your Team's code", "/findings"],
        ["Overview: where your Team is on the journey", "/overview"],
        ["Setup: connect GitHub and turn on the agent hook", "/setup"],
      ],
    ],
  ])("shows a %s where to go next, Setup to an Admin only", async (role, links) => {
    renderMe(role);
    await firstDay();

    const next = within(screen.getByRole("list", { name: "Where to go next" }));
    expect(next.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual(
      links,
    );
  });

  it.each<[string, Routes["firstDay"], string]>([
    ["not answering, with Retry", () => json(500, {}), "Warden's server isn't answering"],
    [
      "too many attempts",
      () => json(429, {}, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
    ["no Team", () => json(403, NO_TEAM), "Choose a Team first, from the switcher above."],
    [
      "the Team not opened",
      () => json(409, { error: "x", code: "team_not_opened" }),
      "Your Team's Admin must open Warden first. Try again once they have.",
    ],
  ])("says a refused first-day read as People does: %s", async (_, answer, words) => {
    renderMe("member", { firstDay: answer });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loading your page…")).not.toBeInTheDocument();
  });

  it("asks the first day again on Retry", async () => {
    const answers = [json(500, {}), json(200, { dismissed: false, privacyTier: "metadata" })];
    renderMe("member", { firstDay: () => answers.shift() ?? json(500, {}) });
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await firstDay()).toHaveTextContent("Metadata: tool names and outcomes");
  });
});

describe("the link step", () => {
  it("shows the field with its hint and Link, until the person links", async () => {
    renderMe();
    await firstDay();

    expect(screen.getByRole("heading", { level: 3, name: "Link your laptop" })).toBeInTheDocument();
    expect(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
    ).toHaveAccessibleDescription("What echo $USER prints on the laptop you code on.");
    expect(linkButton()).toBeInTheDocument();
  });

  it("links the user name as typed, then says when and the pseudonym's first 8 hex digits, with no field", async () => {
    await linkAda({ claimPseudonym: () => json(201, LINK) });

    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === "P" &&
          el.textContent ===
            `Linked on ${dayWords(LINK.linkedAt)}. Your sessions show under the pseudonym ab12cd34.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("ab12cd34").tagName).toBe("CODE");
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Link" })).not.toBeInTheDocument();
    const [init] = callsTo("/api/me/pseudonym")
      .filter(([, i]) => i?.method === "PUT")
      .map(([, i]) => i);
    expect(JSON.parse(String(init?.body))).toEqual({ userName: "ada" });
    // The user name is never shown back.
    expect(screen.queryByText(/ada/)).not.toBeInTheDocument();
  });

  it("shows a link the server already holds, with no field", async () => {
    renderMe("member", { pseudonymLink: () => json(200, { link: LINK }) });

    expect(
      await screen.findByText(/^Linked on .*\. Your sessions show under the pseudonym/),
    ).toHaveTextContent("ab12cd34");
    expect(
      screen.queryByRole("textbox", { name: "Your laptop user name" }),
    ).not.toBeInTheDocument();
  });

  it.each<[string, () => Response, string]>([
    [
      "409 already_linked",
      () => json(409, { error: "You've already linked another user name", code: "already_linked" }),
      "You've already linked another user name.",
    ],
    [
      "409 pseudonym_taken",
      () =>
        json(409, {
          error: "Someone else in your Team has linked that user name",
          code: "pseudonym_taken",
        }),
      "Someone else in your Team has linked that user name.",
    ],
    [
      "400",
      () => json(400, { error: "Send JSON with your laptop's user name as userName" }),
      "Enter the user name echo $USER prints.",
    ],
    ["503", () => json(503, { error: "Linking isn't set up here" }), "Linking isn't set up here."],
    ["not answering", () => json(500, {}), "Warden's server isn't answering. Try again."],
    [
      "too many attempts",
      () => json(429, {}, { "Retry-After": "120" }),
      "Too many sign-in attempts. Try again in 2 minutes.",
    ],
    [
      "the Team not opened",
      () => json(409, { error: "x", code: "team_not_opened" }),
      "Your Team's Admin must open Warden first. Try again once they have.",
    ],
  ])("on a %s, says why under the field and keeps what was typed", async (_, answer, words) => {
    await linkAda({ claimPseudonym: answer });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(userNameField()).toHaveValue("ada");
    expect(linkButton()).not.toHaveAttribute("aria-busy");
  });

  it("is busy while it sends, and a second press sends nothing", async () => {
    const late = deferred<Response>();
    await linkAda({ claimPseudonym: () => late.promise });

    expect(linkButton()).toHaveAttribute("aria-busy", "true");
    expect(linkButton()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(linkButton());
    late.resolve(json(201, LINK));

    expect(await screen.findByText(/^Linked on/)).toBeInTheDocument();
    expect(callsTo("/api/me/pseudonym").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it("on a 403, says to choose a Team and asks /api/me again", async () => {
    const props = await linkAda({ claimPseudonym: () => json(403, NO_TEAM) });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(props.refreshMe).toHaveBeenCalled();
  });

  it("once /api/me names another Team, sends no link and says the server isn't answering", async () => {
    let team = "org_a";
    renderMe("member", {
      me: () => meIn("member", team),
      claimPseudonym: () => json(201, LINK),
    });
    await firstDay();
    await userEvent.type(
      await screen.findByRole("textbox", { name: "Your laptop user name" }),
      "ada",
    );
    team = "org_left";
    await userEvent.click(linkButton());

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering. Try again.",
    );
    expect(callsTo("/api/me/pseudonym").filter(([, i]) => i?.method === "PUT")).toHaveLength(0);
    expect(userNameField()).toHaveValue("ada");
  });
});

describe("hiding the first day", () => {
  it("Hide this gives way to Show your first day again, with focus on it; that brings the section back, with focus on its heading", async () => {
    renderMe("member", {
      setFirstDay: (body) =>
        json(200, {
          dismissed: (body as { dismissed: boolean }).dismissed,
          privacyTier: "details",
        }),
    });
    await firstDay();
    await userEvent.click(screen.getByRole("button", { name: "Hide this" }));

    const show = await screen.findByRole("button", { name: "Show your first day again" });
    expect(show).toHaveFocus();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
    expect(JSON.parse(String(callsTo("/api/me/first-day").at(-1)?.[1]?.body))).toEqual({
      dismissed: true,
    });

    await userEvent.click(show);
    expect(await screen.findByRole("heading", { level: 2, name: "Your first day" })).toHaveFocus();
    expect(
      screen.queryByRole("button", { name: "Show your first day again" }),
    ).not.toBeInTheDocument();
    expect(JSON.parse(String(callsTo("/api/me/first-day").at(-1)?.[1]?.body))).toEqual({
      dismissed: false,
    });
  });

  it("shows only Show your first day again when the server says it's hidden", async () => {
    renderMe("member", { firstDay: () => json(200, { dismissed: true, privacyTier: "details" }) });

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your first day" })).not.toBeInTheDocument();
  });

  it("a hide the server refuses (500) leaves the section showing, and says Warden couldn't save it", async () => {
    renderMe("member", { setFirstDay: () => json(500, { error: "boom" }) });
    await firstDay();
    await userEvent.click(screen.getByRole("button", { name: "Hide this" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show your first day again" }),
    ).not.toBeInTheDocument();
  });

  it("is busy while a hide sends, and a second press sends nothing", async () => {
    const late = deferred<Response>();
    renderMe("member", { setFirstDay: () => late.promise });
    await firstDay();
    const hide = screen.getByRole("button", { name: "Hide this" });
    await userEvent.click(hide);

    expect(hide).toHaveAttribute("aria-busy", "true");
    await userEvent.click(hide);
    late.resolve(json(200, { dismissed: true, privacyTier: "details" }));

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(1);
  });

  it.each([
    ["Hide this", false],
    ["Show your first day again", true],
  ])("on a 403 from %s, asks /api/me again", async (button, dismissed) => {
    const props = renderMe("member", {
      firstDay: () => json(200, { dismissed, privacyTier: "details" }),
      setFirstDay: () => json(403, NO_TEAM),
    });
    await userEvent.click(await screen.findByRole("button", { name: button }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a Team first, from the switcher above.",
    );
    expect(props.refreshMe).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: button })).toBeInTheDocument();
  });

  it("once /api/me names another Team, sends no hide and says Warden couldn't save it", async () => {
    let team = "org_a";
    renderMe("member", {
      me: () => meIn("member", team),
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "details" }),
    });
    await firstDay();
    team = "org_left";
    await userEvent.click(screen.getByRole("button", { name: "Hide this" }));

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(0);
    expect(screen.getByRole("region", { name: "Your first day" })).toBeInTheDocument();
  });
});

describe("a Team switch while the page reads", () => {
  it("never shows a first day answered for the Team just left: nothing is read until /api/me names the page's Team", async () => {
    renderMe("member", {
      me: () => meIn("member", "org_left"),
      firstDay: () => json(200, { dismissed: false, privacyTier: "content" }),
    });

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering",
    );
    expect(callsTo("/api/me/first-day")).toHaveLength(0);
    expect(callsTo("/api/me/pseudonym")).toHaveLength(0);
    expect(screen.queryByText(/Content: adds tool output/)).not.toBeInTheDocument();
  });
});

describe("a Team switch after a hide", () => {
  /** Renders MePage in org_a, /api/me answering whichever Team `at.team` names; `switchTo` moves the page to another. */
  function renderSwitchable(routes: Routes) {
    const at = { team: "org_a" };
    serve({
      me: () => meIn("member", at.team),
      firstDay: () => json(200, { dismissed: false, privacyTier: "details" }),
      pseudonymLink: () => json(200, { link: null }),
      ...routes,
    });
    const props = {
      getToken: vi.fn(async () => "session-token" as string | null),
      me: { userId: "user_1", team: "org_a", role: "member" as const, level: "quick" as const },
      onSessionEnded: vi.fn(),
      refreshMe: vi.fn(),
      panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
    };
    const { rerender } = render(<MePage {...props} />);
    return (team: string) => {
      at.team = team;
      rerender(<MePage {...props} me={{ ...props.me, team }} />);
    };
  }

  it("drops the old Team's refusal line under the new Team's Hide this", async () => {
    const switchTo = renderSwitchable({ setFirstDay: () => json(500, { error: "boom" }) });
    await firstDay();
    await userEvent.click(screen.getByRole("button", { name: "Hide this" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Warden couldn't save that. Try again.",
    );

    switchTo("org_b");

    await firstDay();
    expect(screen.queryByText("Warden couldn't save that. Try again.")).not.toBeInTheDocument();
  });

  it("an old Team's hide still sending neither shows the new Team's Hide this busy nor stops it sending", async () => {
    const late = deferred<Response>();
    const answers = [
      () => late.promise,
      () => json(200, { dismissed: true, privacyTier: "details" }),
    ];
    const switchTo = renderSwitchable({ setFirstDay: () => answers.shift()!() });
    await firstDay();
    await userEvent.click(screen.getByRole("button", { name: "Hide this" }));
    await vi.waitFor(() =>
      expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(1),
    );

    switchTo("org_b");
    await firstDay();
    const hide = screen.getByRole("button", { name: "Hide this" });
    expect(hide).not.toHaveAttribute("aria-busy");
    await userEvent.click(hide);

    expect(
      await screen.findByRole("button", { name: "Show your first day again" }),
    ).toBeInTheDocument();
    expect(callsTo("/api/me/first-day").filter(([, i]) => i?.method === "PUT")).toHaveLength(2);
    late.resolve(json(500, {}));
  });
});
