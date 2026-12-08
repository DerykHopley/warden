// The device approval page (`/device`, Guard Local spec #562, story 6): a signed-in person approves the code
// `guard-local login` shows on their laptop, for themselves in their active Team. Each case renders the page alone with
// spy props, as Me's do; where `/device` sits in the header is App.test.tsx's, and the laptop's side end to end is
// e2e/device-login.spec.ts's.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Role } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceApprovalPage } from "../src/DeviceApproval.tsx";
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
import { whenShown } from "./when-shown.ts";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

const APPROVE = "/api/me/device-codes/approve";
const ENTER_CODE = "Enter the code your laptop shows, like ABCD-EFGH.";
const APPROVED =
  "Approved. Your laptop finishes linking in a few seconds; you can close this page.";
const NO_PROFILE =
  "You don't have a Laptop profile in this Team. Ask your Admin to give you one on People, then approve the code again.";

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.orgId = "org_a";
  clerk.orgNames = { org_a: "Acme", org_b: "Bluebird" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** Renders the page alone as a Member in org_a (Acme), with /api/me in org_a unless `routes` says otherwise. */
function renderPage(routes: Routes = {}, role: Role = "member") {
  serve({ me: meIn("org_a", role), ...routes });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: { userId: "user_1", team: "org_a" as string | null, role, level: "quick" as const },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  const { rerender } = render(<DeviceApprovalPage {...props} />);
  /** Moves the page to `team`, as the shell does on a Team switch. */
  const switchTo = (team: string) => {
    clerk.auth.orgId = team;
    rerender(<DeviceApprovalPage {...props} me={{ ...props.me, team }} />);
  };
  return { ...props, switchTo };
}

/** The line naming the Team, matched on its whole text: the command inside it is its own `code` element. */
const teamLine = () =>
  screen.getByText(
    (_, element) => element?.tagName === "P" && /^Enter the code /.test(element.textContent ?? ""),
  );
const codeField = () => screen.getByRole("textbox", { name: "Code from your laptop" });
const approveButton = () => screen.getByRole("button", { name: "Approve" });
const approvals = () => callsTo(APPROVE).filter(([, init]) => init?.method === "POST");

/** As renderPage, then types `code` and presses Approve. */
async function approve(code: string, routes: Routes = {}) {
  const props = renderPage(routes);
  await userEvent.type(codeField(), code);
  await userEvent.click(approveButton());
  return props;
}

describe("DeviceApprovalPage", () => {
  it("shows its heading, the line naming the active Team, the warning, and the labelled field with Approve", () => {
    renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Approve a laptop" })).toBeInTheDocument();
    expect(teamLine().textContent).toBe(
      "Enter the code guard-local login shows on your laptop. Approving it links that laptop to you in Acme.",
    );
    expect(screen.getByText("guard-local login").tagName).toBe("CODE");
    expect(
      screen.getByText("Only approve a code you started yourself, on your own laptop."),
    ).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "Code from your laptop" });
    expect(form).toContainElement(codeField());
    expect(form).toContainElement(approveButton());
    expect(codeField()).toHaveAttribute("autocomplete", "off");
    expect(codeField()).toHaveAttribute("spellcheck", "false");
    expect(codeField()).toHaveAttribute("autocapitalize", "characters");
    expect(approveButton()).toHaveClass("primary");
    // Nothing is asked until Approve is pressed.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the Team by Clerk's name for the page's Team only, never another's", () => {
    clerk.auth.orgId = "org_b";
    renderPage();

    expect(teamLine()).toHaveTextContent(/links that laptop to you in your Team\.$/);
  });

  it("sends the trimmed code once, busy while it sends; on 204 the form goes and the Approved line takes focus", async () => {
    const late = deferred<Response>();
    renderPage({ approveDeviceCode: () => late.promise });
    await userEvent.type(codeField(), "  abcd efgh ");
    await userEvent.click(approveButton());

    await vi.waitFor(() => expect(approvals()).toHaveLength(1));
    expect(approveButton()).toHaveAttribute("aria-busy", "true");
    expect(approveButton()).toHaveAttribute("aria-disabled", "true");
    expect(approveButton()).not.toBeDisabled();
    await userEvent.click(approveButton());
    await userEvent.type(codeField(), "{Enter}");
    expect(JSON.parse(String(approvals()[0]?.[1]?.body))).toEqual({ userCode: "abcd efgh" });

    late.resolve(noContent());

    const approved = await screen.findByText(APPROVED);
    expect(approved).toHaveFocus();
    expect(screen.queryByRole("form", { name: "Code from your laptop" })).not.toBeInTheDocument();
    expect(approvals()).toHaveLength(1);
  });

  it("the Approved line has focus in the commit that shows it, never the page body between (#1010)", async () => {
    const shown = whenShown(
      () => screen.queryByText(APPROVED),
      (line) => ({ line, focused: document.activeElement }),
    );
    await approve("ABCD-EFGH", { approveDeviceCode: () => noContent() });

    const { line, focused } = await shown;
    expect(focused).toBe(line);
  });

  it("sends the code with the token /api/me confirmed the page's Team with", async () => {
    let issued = 0;
    const props = renderPage({ approveDeviceCode: () => noContent() });
    props.getToken.mockImplementation(async () => `token-${++issued}`);
    await userEvent.type(codeField(), "ABCD-EFGH");
    await userEvent.click(approveButton());

    await screen.findByText(APPROVED);
    expect(authorizations("/api/me")).toEqual(["Bearer token-1"]);
    expect(authorizations(APPROVE)).toEqual(["Bearer token-1"]);
  });

  it.each(["", "   "])(
    "an empty field (%j) sends nothing and says what to enter",
    async (typed) => {
      renderPage({ approveDeviceCode: () => noContent() });
      if (typed !== "") await userEvent.type(codeField(), typed);
      await userEvent.click(approveButton());

      expect(await screen.findByRole("alert")).toHaveTextContent(ENTER_CODE);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("a refused approval", () => {
  const noSuchCode = { error: "No such code in your Team", code: "no_such_code" };

  it.each<[string, Routes["approveDeviceCode"], string]>([
    [
      "404 no_such_code",
      () => json(404, noSuchCode),
      "No code like that is waiting in Acme. Check it against your laptop, or run guard-local login again.",
    ],
    [
      "409 already_approved",
      () => json(409, { error: "Someone else has approved this code", code: "already_approved" }),
      "Someone else in your Team approved this code. Run guard-local login again on your laptop.",
    ],
    // An Organization with no Team row, in every page's words (#899).
    [
      "409 team_not_opened",
      () => json(409, TEAM_NOT_CREATED),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "409 not_a_team_creator",
      () => json(409, { error: "Invite-only", code: "not_a_team_creator" }),
      "This Team wasn't set up on Warden. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.",
    ],
    [
      "409 with another code",
      () => json(409, { error: "Something else", code: "last_admin" }),
      "Warden's server isn't answering. Try again.",
    ],
    ["400", () => json(400, { error: "Send JSON" }), ENTER_CODE],
    ["413", () => json(413, { error: "The body is over 4 KiB" }), ENTER_CODE],
    [
      "429 with its wait",
      () => json(429, { error: "Too many", code: "rate_limited" }, { "Retry-After": "600" }),
      "Too many codes that don't match. Try again in 10 minutes.",
    ],
    [
      "429 from the sign-in limit in front of the route",
      () => json(429, { error: "Too many sign-in attempts" }, { "Retry-After": "30" }),
      "Too many sign-in attempts. Try again in 30 seconds.",
    ],
    [
      "403 no_team",
      () => json(403, { error: "Choose a Team first", code: "no_team" }),
      "Choose a Team first, from the switcher above.",
    ],
    [
      "403 no_laptop_profile",
      () => json(403, { error: "No Laptop profile", code: "no_laptop_profile" }),
      NO_PROFILE,
    ],
    ["500", () => json(500, { error: "boom" }), "Warden's server isn't answering. Try again."],
    [
      "no answer",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden's server isn't answering. Try again.",
    ],
  ])(
    "%s: says so under the form, keeps the code as typed, and drops the line once it's edited",
    async (_, answer, line) => {
      await approve("abcd-efgh", { approveDeviceCode: answer });

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(line);
      expect(alert).toHaveClass("notice");
      expect(codeField()).toHaveValue("abcd-efgh");
      expect(screen.getByRole("form", { name: "Code from your laptop" })).toBeInTheDocument();
      expect(approveButton()).not.toHaveAttribute("aria-busy");

      await userEvent.type(codeField(), "x");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it.each<[string, Routes["approveDeviceCode"]]>([
    ["404", () => json(404, noSuchCode)],
    ["409", () => json(409, { error: "Approved already", code: "already_approved" })],
  ])("puts the guard-local login command in the %s's line in mono", async (_, answer) => {
    await approve("abcd-efgh", { approveDeviceCode: answer });

    const alert = await screen.findByRole("alert");
    expect(alert.querySelector("code")).toHaveTextContent("guard-local login");
  });

  it("on a 403, asks /api/me again so the header asks for the Team", async () => {
    const props = await approve("abcd-efgh", {
      approveDeviceCode: () => json(403, { error: "Choose a Team first", code: "no_team" }),
    });

    await screen.findByRole("alert");
    expect(props.refreshMe).toHaveBeenCalled();
  });

  it("on a 403 no_laptop_profile, leaves the person in their Team: /api/me isn't asked again", async () => {
    const props = await approve("abcd-efgh", {
      approveDeviceCode: () => json(403, { error: "No Laptop profile", code: "no_laptop_profile" }),
    });

    // Its words are the refused table's "403 no_laptop_profile" row.
    await screen.findByRole("alert");
    expect(props.refreshMe).not.toHaveBeenCalled();
    expect(props.onSessionEnded).not.toHaveBeenCalled();
  });

  it("on a 401, ends the session and shows no line", async () => {
    const props = await approve("abcd-efgh", {
      approveDeviceCode: () => json(401, { error: "signed out" }),
    });

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("on the Team check's 429, says too many sign-in attempts, and sends nothing", async () => {
    await approve("abcd-efgh", {
      me: () => json(429, {}, { "Retry-After": "30" }),
      approveDeviceCode: () => noContent(),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many sign-in attempts. Try again in 30 seconds.",
    );
    expect(approvals()).toHaveLength(0);
  });
});

describe("the page's Team", () => {
  it("sends nothing while /api/me names another Team, and says the server isn't answering", async () => {
    await approve("abcd-efgh", {
      me: meIn("org_left", "member"),
      approveDeviceCode: () => noContent(),
    });

    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent(
      "Warden's server isn't answering. Try again.",
    );
    expect(approvals()).toHaveLength(0);
    expect(codeField()).toHaveValue("abcd-efgh");
  });

  it.each<[string, () => Response]>([
    ["a 404", () => json(404, { error: "No such code", code: "no_such_code" })],
    ["a 204", () => noContent()],
  ])(
    "never shows %s answered for a Team the person has since switched away from",
    async (_, answer) => {
      const late = deferred<Response>();
      const { switchTo } = await approve("abcd-efgh", { approveDeviceCode: () => late.promise });
      await vi.waitFor(() => expect(approvals()).toHaveLength(1));

      switchTo("org_b");
      late.resolve(answer());

      await vi.waitFor(() => expect(teamLine()).toHaveTextContent(/in Bluebird\.$/));
      // Let the dropped answer land before looking for what it would have shown.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText(APPROVED)).not.toBeInTheDocument();
      expect(screen.getByRole("form", { name: "Code from your laptop" })).toBeInTheDocument();
      expect(codeField()).toHaveValue("");
      expect(approveButton()).not.toHaveAttribute("aria-busy");
    },
  );
});
