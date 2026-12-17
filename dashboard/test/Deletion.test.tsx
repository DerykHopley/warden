// Deleting a Team and deleting an account (#1725). Setup's Delete Team, for an Admin only, sends the Team's name as the
// Admin typed it to `DELETE /api/team`; once deleted, the shell shows "Team deleted" with the finish-up list in place of
// the page. Me's Delete my account sends the typed phrase to `DELETE /api/me`, then signs the person out to the
// signed-out overview, which says the account is deleted and what's left to do on each laptop. The sections are
// rendered alone with spy props; the shell and the signed-out app are rendered whole for where they show.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  DELETE_ACCOUNT_PHRASE,
  TEAM_DELETED,
  TEAM_DELETED_CLEAN_UP_UNFINISHED,
  type DeletedTeamBody,
  type Role,
} from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import {
  DeleteAccountSection,
  DeleteTeamSection,
  ONLY_ADMIN_DELETES,
  TeamDeletedPage,
} from "../src/Deletion.tsx";
import {
  keepAccountDeleted,
  keepTeamDeleted,
  keptAccountDeleted,
  keptTeamDeleted,
  signOutOfDeletedAccount,
} from "../src/deletion.ts";
import { goTo } from "../src/navigate.ts";
import { SIGN_IN_CHOICE } from "../src/SignedOutLanding.tsx";
import { callsTo, fetchMock, json, meIn, noContent, serve } from "./fake-api.ts";
import { clerk, resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));
vi.mock("../src/navigate.ts", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  resetClerk();
  clerk.auth.isSignedIn = true;
  clerk.auth.sessionId = "sess_1";
  clerk.auth.orgId = "org_a";
  clerk.orgNames = { org_a: "Acme" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(goTo).mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const pageProps = (role: Role = "admin") => ({
  getToken: async () => "session-token" as string | null,
  me: { userId: "user_1", team: "org_a", role, level: "quick" as const },
  onSessionEnded: vi.fn(),
  refreshMe: vi.fn(),
  panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
});

const FINISHED: DeletedTeamBody = { cleanUpFinished: true, message: TEAM_DELETED };
const UNFINISHED: DeletedTeamBody = {
  cleanUpFinished: false,
  message: TEAM_DELETED_CLEAN_UP_UNFINISHED,
};

describe("Delete Team on Setup", () => {
  const confirm = () => screen.getByRole("group", { name: /Delete Acme/ });
  const nameField = () => within(confirm()).getByRole("textbox", { name: /Team's name/ });

  async function openConfirm(user = userEvent.setup()) {
    await user.click(screen.getByRole("button", { name: "Delete Team…" }));
    return user;
  }

  it.each(["lead", "member"] as const)("shows a %s no Delete Team", (role) => {
    render(<DeleteTeamSection {...pageProps(role)} />);
    expect(screen.queryByRole("heading", { name: "Delete Team" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete Team/ })).toBeNull();
  });

  it("shows an Admin the section, and opens a confirm naming the Team, focus on Cancel; Esc closes it", async () => {
    render(<DeleteTeamSection {...pageProps()} />);
    expect(screen.getByRole("heading", { name: "Delete Team" })).toBeInTheDocument();

    const user = await openConfirm();

    expect(within(confirm()).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(nameField()).toHaveValue("");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete Team…" })).toHaveFocus();
  });

  it("sends the name as typed, and once deleted keeps the answer for the shell", async () => {
    serve({ deleteTeam: () => json(200, FINISHED) });
    render(<DeleteTeamSection {...pageProps()} />);
    const user = await openConfirm();

    await user.type(nameField(), "Acme");
    await user.click(within(confirm()).getByRole("button", { name: "Delete Team" }));

    await vi.waitFor(() => expect(keptTeamDeleted()).toEqual(FINISHED));
    const [[, init] = []] = callsTo("/api/team");
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "Acme" });
  });

  it("shows the server's words for a name that isn't the Team's, and keeps nothing", async () => {
    const words = "That isn't the Team's name; type it exactly as it's written to delete the Team";
    serve({ deleteTeam: () => json(400, { error: words }) });
    render(<DeleteTeamSection {...pageProps()} />);
    const user = await openConfirm();

    await user.type(nameField(), "acme");
    await user.click(within(confirm()).getByRole("button", { name: "Delete Team" }));

    expect(await within(confirm()).findByRole("alert")).toHaveTextContent(`${words}.`);
    expect(keptTeamDeleted()).toBeNull();
  });

  it("on a 403, asks /api/me again and says only an Admin deletes the Team", async () => {
    serve({ deleteTeam: () => json(403, { error: "Forbidden" }) });
    const props = pageProps();
    render(<DeleteTeamSection {...props} />);
    const user = await openConfirm();

    await user.type(nameField(), "Acme");
    await user.click(within(confirm()).getByRole("button", { name: "Delete Team" }));

    expect(await within(confirm()).findByRole("alert")).toHaveTextContent(ONLY_ADMIN_DELETES);
    expect(props.refreshMe).toHaveBeenCalled();
  });
});

describe("Team deleted", () => {
  it("says the Team is deleted, then lists the GitHub apps and each laptop's uninstall to finish", () => {
    render(<TeamDeletedPage result={FINISHED} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Team deleted$/);
    const steps = within(screen.getByRole("list", { name: "To finish" })).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual([
      expect.stringMatching(/Uninstall Warden's GitHub apps/),
      expect.stringMatching(/guard-local uninstall/),
    ]);
  });

  it("says the sign-in clean-up didn't finish when Clerk's delete failed", () => {
    render(<TeamDeletedPage result={UNFINISHED} />);
    expect(screen.getByText(`${TEAM_DELETED_CLEAN_UP_UNFINISHED}.`)).toBeInTheDocument();
  });

  it("Done forgets the deleted Team and loads Warden afresh at /", async () => {
    keepTeamDeleted(FINISHED);
    render(<TeamDeletedPage result={FINISHED} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Done" }));
    expect(keptTeamDeleted()).toBeNull();
    expect(goTo).toHaveBeenCalledWith("/");
  });

  it("shows in the shell's main area in place of the page while it's kept", async () => {
    keepTeamDeleted(UNFINISHED);
    window.history.replaceState(null, "", "/setup");
    serve({ me: meIn("org_a") });
    render(<App />);
    const main = within(screen.getByRole("main"));
    expect(await main.findByRole("heading", { level: 1 })).toHaveTextContent(/^Team deleted$/);
    expect(main.queryByRole("heading", { name: "Setup" })).toBeNull();
  });
});

describe("Delete my account on Me", () => {
  const confirm = () => screen.getByRole("group", { name: /Delete your account/ });
  const phraseField = () => within(confirm()).getByRole("textbox", { name: /delete my account/ });
  const props = () => ({
    getToken: async () => "session-token" as string | null,
    onSessionEnded: vi.fn(),
    onDeleted: vi.fn(),
  });

  async function openConfirm(user = userEvent.setup()) {
    await user.click(screen.getByRole("button", { name: "Delete my account…" }));
    return user;
  }

  it("opens a confirm asking for the phrase, focus on Cancel", async () => {
    render(<DeleteAccountSection {...props()} />);
    expect(screen.getByRole("heading", { name: "Delete my account" })).toBeInTheDocument();
    await openConfirm();
    expect(within(confirm()).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(phraseField()).toHaveValue("");
  });

  it("sends the phrase as typed, and once deleted hands over to the shell", async () => {
    serve({ deleteAccount: () => noContent() });
    const section = props();
    render(<DeleteAccountSection {...section} />);
    const user = await openConfirm();

    await user.type(phraseField(), DELETE_ACCOUNT_PHRASE);
    await user.click(within(confirm()).getByRole("button", { name: "Delete my account" }));

    await vi.waitFor(() => expect(section.onDeleted).toHaveBeenCalled());
    const [[, init] = []] = callsTo("/api/me");
    expect(init?.method).toBe("DELETE");
    expect(JSON.parse(String(init?.body))).toEqual({ confirm: DELETE_ACCOUNT_PHRASE });
  });

  it("the shell's hand-over keeps the deletion, moves to the sign-in choice and signs out there", async () => {
    window.history.replaceState(null, "", "/me");
    const signOut = vi.fn(async () => {});
    signOutOfDeletedAccount(signOut);
    expect(keptAccountDeleted()).toBe(true);
    expect(location.pathname + location.search).toBe(SIGN_IN_CHOICE);
    expect(signOut).toHaveBeenCalledWith({ redirectUrl: SIGN_IN_CHOICE });
    await Promise.resolve();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("a sign-out that fails loads the sign-in choice afresh", async () => {
    signOutOfDeletedAccount(vi.fn(async () => Promise.reject(new Error("session gone"))));
    await vi.waitFor(() => expect(goTo).toHaveBeenCalledWith(SIGN_IN_CHOICE));
  });

  it("shows a Team's only Admin the server's refusal naming the Team, and keeps them signed in", async () => {
    const words =
      "You're the only Admin of Acme. Make someone else Admin there, or delete the Team, before you delete your account.";
    serve({
      deleteAccount: () => json(409, { error: words, code: "only_admin", teams: ["Acme"] }),
    });
    const section = props();
    render(<DeleteAccountSection {...section} />);
    const user = await openConfirm();

    await user.type(phraseField(), DELETE_ACCOUNT_PHRASE);
    await user.click(within(confirm()).getByRole("button", { name: "Delete my account" }));

    expect(await within(confirm()).findByRole("alert")).toHaveTextContent(words);
    expect(section.onDeleted).not.toHaveBeenCalled();
  });

  // A person in no Team sees only Name your Team, and a sole Admin lands there once they've deleted their Team: Delete
  // my account sits under it, and its hand-over signs them out as on Me.
  it("with no Team, shows Delete my account under Name your Team, and deleting it signs the person out", async () => {
    clerk.auth.orgId = null;
    window.history.replaceState(null, "", "/");
    const noTeam = { userId: "user_1", team: null, role: null, level: null };
    serve({
      me: () => json(200, { ...noTeam, firstVisit: false, firstDayShown: false }),
      deleteAccount: () => noContent(),
    });
    render(<App />);
    const main = within(screen.getByRole("main"));
    const form = await main.findByRole("form", { name: "Name your Team" });
    const heading = main.getByRole("heading", { name: "Delete my account" });
    expect(form.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const user = await openConfirm();
    await user.type(phraseField(), DELETE_ACCOUNT_PHRASE);
    await user.click(within(confirm()).getByRole("button", { name: "Delete my account" }));

    await vi.waitFor(() => expect(clerk.auth.signOut).toHaveBeenCalled());
    expect(keptAccountDeleted()).toBe(true);
  });
});

describe("the signed-out overview after an account is deleted", () => {
  const notice = () => screen.queryByRole("region", { name: "Your account is deleted" });

  it("says the account is deleted and how to finish on each laptop", () => {
    clerk.auth.isSignedIn = false;
    clerk.auth.sessionId = null;
    clerk.auth.orgId = null;
    keepAccountDeleted();
    window.history.replaceState(null, "", SIGN_IN_CHOICE);

    render(<App />);

    expect(within(notice() ?? document.body).getByText("guard-local uninstall")).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sign in to Warden");
  });

  it("says nothing of it without a deleted account, and a sign-in forgets one", async () => {
    clerk.auth.isSignedIn = false;
    window.history.replaceState(null, "", SIGN_IN_CHOICE);
    const { unmount } = render(<App />);
    expect(notice()).toBeNull();
    unmount();

    keepAccountDeleted();
    clerk.auth.isSignedIn = true;
    serve({ me: meIn("org_a") });
    render(<App />);
    await vi.waitFor(() => expect(keptAccountDeleted()).toBe(false));
  });
});
