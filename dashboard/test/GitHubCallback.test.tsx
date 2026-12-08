// GitHub's callback URL (`/setup/github/callback`), story 1: the kept sign-in attempt, checked against GitHub's
// `state`, becomes one link call, whatever React does with the page's effects; each answer reads as written in
// docs/design.md, and a sign-in that didn't start here sends nothing.
import { render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ATTEMPT_KEY, WRITE_ATTEMPT_KEY, type SignInAttempt } from "../src/github-setup.ts";
import { GitHubCallbackPage, WriteAppCallbackPage } from "../src/GitHubCallback.tsx";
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
import { resetClerk } from "./fake-clerk.tsx";

vi.mock("@clerk/react", () => import("./fake-clerk.tsx"));

const VERIFIER = "v".repeat(43);
const ATTEMPT: SignInAttempt = { state: "the-state", verifier: VERIFIER, installationId: 42 };
const repo = (name: string) => ({
  asset: { kind: "repo", ref: `https://github.com/acme/${name}` },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
});
/** The first Scan a link of repos starts, as the server answers it (story 2). */
const firstScan = (count: number) => ({
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state: "queued",
  assets: ["web", "api"].slice(0, count).map((name) => repo(name).asset),
  rules: ["guard/secret-in-repo"],
  queued_at: "2026-11-25T09:00:00.000Z",
  started_at: null,
  ended_at: null,
  progress: { current: null, done: [] },
});
/** The link's answer for `count` repos: with the first Scan it started, or none (no repos, or the hourly Scan limit). */
const linked =
  (count: number, { scanStarted = count > 0 }: { scanStarted?: boolean } = {}) =>
  () =>
    json(201, {
      installation_id: 42,
      repos: ["web", "api"].slice(0, count).map(repo),
      scan: scanStarted ? firstScan(count) : null,
    });

beforeEach(() => {
  resetClerk();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const keep = (attempt: SignInAttempt = ATTEMPT) =>
  sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
const WRITE_CALLBACK = "/setup/github/write/callback";
const keepWrite = (attempt: SignInAttempt = ATTEMPT) =>
  sessionStorage.setItem(WRITE_ATTEMPT_KEY, JSON.stringify(attempt));

/** The Team the person's session is in, as the shell's /api/me last named it. */
const TEAM = "org_a";

type Rendered = { strict?: boolean; getToken?: () => Promise<string | null> };
const sessionToken = async () => "session-token" as string | null;

/** Opens the callback at `search` (null: the address as it is), and renders the page over the fake API. */
function renderCallback(
  search: string | null,
  routes: Routes = {},
  { strict = false, getToken = sessionToken }: Rendered = {},
) {
  if (search !== null) window.history.replaceState(null, "", `/setup/github/callback${search}`);
  serve({ me: meIn(TEAM), linkInstallation: linked(2), ...routes });
  const props = {
    getToken: vi.fn(getToken),
    me: {
      userId: "user_1",
      team: TEAM,
      role: "admin" as const,
      level: "quick" as const,
      firstVisit: false,
    },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  const page = <GitHubCallbackPage {...props} />;
  const { unmount } = render(strict ? <StrictMode>{page}</StrictMode> : page);
  return { ...props, unmount };
}

const address = () => location.pathname + location.search;

const LINK_PATH = "/api/github/installations";
const links = () => callsTo(LINK_PATH);
const grants = () => callsTo("/api/github/write-installations");
const backToSetup = () => screen.getByRole("link", { name: "Back to Setup" });
const seeFindings = () => screen.queryByRole("link", { name: "See Findings" });

/** #968: a success's next step, the link to Findings, sits above "Back to Setup". */
function expectSeeFindingsAboveBackToSetup() {
  const link = seeFindings();
  expect(link).toHaveAttribute("href", "/findings");
  expect(link!.compareDocumentPosition(backToSetup()) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

/** A link of 2 repos that started their first Scan says so, and where its Findings show (#968). */
const LINKED =
  "Linked installation 42: 2 repos. Warden is scanning them now; what it finds shows on Findings.";

describe("GitHubCallbackPage", () => {
  it("links the kept installation with GitHub's code and the kept verifier, says how many repos are being scanned, and links to Findings", async () => {
    keep();
    renderCallback("?code=the-code&state=the-state");

    expect(await screen.findByText(LINKED)).toBeInTheDocument();
    expectSeeFindingsAboveBackToSetup();
    expect(backToSetup()).toHaveAttribute("href", "/setup");
    expect(links()).toHaveLength(1);
    expect(JSON.parse(String(links()[0]![1]!.body))).toEqual({
      installation_id: 42,
      code: "the-code",
      code_verifier: VERIFIER,
    });
  });

  it("says 1 repo in the singular", async () => {
    keep();
    renderCallback("?code=the-code&state=the-state", { linkInstallation: linked(1) });

    expect(
      await screen.findByText(
        "Linked installation 42: 1 repo. Warden is scanning it now; what it finds shows on Findings.",
      ),
    ).toBeInTheDocument();
  });

  // #968: nothing is being scanned, so no scanning words and no link to Findings: a link of 0 repos, or one that
  // started no Scan as the Team was at its hourly Scan limit.
  it.each([
    ["0 repos", linked(0), "Linked installation 42: 0 repos."],
    [
      "repos but no Scan started",
      linked(2, { scanStarted: false }),
      "Linked installation 42: 2 repos.",
    ],
  ])("with %s, says the link alone, with no See Findings link", async (_name, answer, words) => {
    keep();
    renderCallback("?code=the-code&state=the-state", { linkInstallation: answer });

    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByText(/scanning/)).toBeNull();
    expect(seeFindings()).toBeNull();
    expect(backToSetup()).toHaveAttribute("href", "/setup");
  });

  it("sends one POST under StrictMode, and the kept attempt is gone after it", async () => {
    keep();
    const answer = deferred<Response>();
    renderCallback(
      "?code=the-code&state=the-state",
      { linkInstallation: () => answer.promise },
      { strict: true },
    );

    await vi.waitFor(() => expect(links()).toHaveLength(1));
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
    answer.resolve(linked(2)());
    expect(await screen.findByText(LINKED)).toBeInTheDocument();
    expect(links()).toHaveLength(1);
  });

  it.each([
    ["no kept attempt", "?code=the-code&state=the-state", false],
    ["no code", "?state=the-state", true],
    ["no state", "?code=the-code", true],
    ["a state that doesn't match", "?code=the-code&state=another-state", true],
  ])(
    "with %s, says the sign-in didn't start here and sends nothing",
    async (_name, search, kept) => {
      if (kept) keep();
      renderCallback(search);

      expect(
        await screen.findByText("This GitHub sign-in didn't start here. Connect again from Setup."),
      ).toBeInTheDocument();
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(links()).toEqual([]);
    },
  );

  it("says the person cancelled when GitHub answers access_denied, and sends nothing", async () => {
    keep();
    renderCallback("?error=access_denied&state=the-state");

    expect(
      await screen.findByText("You cancelled the GitHub sign-in; nothing was linked."),
    ).toBeInTheDocument();
    expect(backToSetup()).toHaveAttribute("href", "/setup");
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
    expect(links()).toEqual([]);
  });

  it.each([
    [
      "a GitHub error code",
      "?error=redirect_uri_mismatch&error_description=The+redirect_uri+MUST+match&state=the-state",
      "GitHub refused the sign-in (redirect_uri_mismatch); nothing was linked.",
    ],
    [
      "an error that isn't one of GitHub's codes",
      "?error=Call+0800+to+fix+your+account&state=the-state",
      "GitHub refused the sign-in; nothing was linked.",
    ],
  ])(
    "with %s other than access_denied, names it in an alert and sends nothing",
    async (_name, search, words) => {
      keep();
      renderCallback(search);

      expect(await screen.findByRole("alert")).toHaveTextContent(words);
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(links()).toEqual([]);
    },
  );

  it("takes GitHub's code and state out of the address bar, leaving no history entry with them", async () => {
    keep();
    const before = history.length;
    renderCallback("?code=the-code&state=the-state");

    expect(address()).toBe("/setup/github/callback");
    await screen.findByText(LINKED);
    expect(history.length).toBe(before);
  });

  it("when the session has ended, keeps the attempt and GitHub's answer, so the page links once the person signs in again", async () => {
    keep();
    const first = renderCallback("?code=the-code&state=the-state", {
      linkInstallation: () => json(401, { error: "Session ended" }),
    });
    await vi.waitFor(() => expect(first.onSessionEnded).toHaveBeenCalledOnce());
    expect(JSON.parse(sessionStorage.getItem(ATTEMPT_KEY)!)).toEqual(ATTEMPT);
    expect(address()).toBe("/setup/github/callback?code=the-code&state=the-state");
    first.unmount();

    renderCallback(null);

    expect(await screen.findByText(LINKED)).toBeInTheDocument();
    expect(links()).toHaveLength(2);
  });

  it("a page mounted again while the link call runs waits on that call, and sends no second one", async () => {
    keep();
    const answer = deferred<Response>();
    const first = renderCallback("?code=the-code&state=the-state", {
      linkInstallation: () => answer.promise,
    });
    await vi.waitFor(() => expect(links()).toHaveLength(1));
    first.unmount();

    renderCallback(null, { linkInstallation: () => answer.promise });
    answer.resolve(linked(2)());

    expect(await screen.findByText(LINKED)).toBeInTheDocument();
    expect(links()).toHaveLength(1);
  });

  it.each([400, 403, 409, 502, 503])(
    "shows a %s in the server's words, as an alert, with a link back to Setup and none to Findings",
    async (status) => {
      keep();
      renderCallback("?code=the-code&state=the-state", {
        linkInstallation: () =>
          json(status, { error: "This installation is linked to another Team" }),
      });

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "This installation is linked to another Team",
      );
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(seeFindings()).toBeNull();
    },
  );

  // #742: the kept attempt is used up once the code is sent, so a 429 says to connect again from Setup, not this page.
  it.each([
    [
      "Retry-After: 120",
      { "Retry-After": "120" },
      "Too many tries, so nothing was linked. Connect again from Setup in 2 min.",
    ],
    [
      "no Retry-After",
      {},
      "Too many tries, so nothing was linked. Connect again from Setup later.",
    ],
  ])("words a 429 with %s", async (_name, headers, words) => {
    keep();
    renderCallback("?code=the-code&state=the-state", {
      linkInstallation: () =>
        json(429, { error: "A Team links at most 10 times an hour" }, headers),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(backToSetup()).toBeInTheDocument();
  });

  it("on no answer, says the link may have been made, with a link to Setup and no Retry", async () => {
    keep();
    renderCallback("?code=the-code&state=the-state", {
      linkInstallation: () => Promise.reject(new TypeError("Failed to fetch")),
    });

    expect(
      await screen.findByText("Warden didn't answer; the link may not have been made."),
    ).toBeInTheDocument();
    expect(backToSetup()).toHaveAttribute("href", "/setup");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("ends the session when the server says it has", async () => {
    keep();
    const props = renderCallback("?code=the-code&state=the-state", {
      linkInstallation: () => json(401, { error: "Session ended" }),
    });

    await vi.waitFor(() => expect(props.onSessionEnded).toHaveBeenCalledOnce());
  });

  it("with the write app's attempt kept, says the sign-in didn't start here and sends nothing", async () => {
    keepWrite();
    renderCallback("?code=the-code&state=the-state");

    expect(
      await screen.findByText("This GitHub sign-in didn't start here. Connect again from Setup."),
    ).toBeInTheDocument();
    expect(links()).toEqual([]);
    expect(grants()).toEqual([]);
    expect(JSON.parse(sessionStorage.getItem(WRITE_ATTEMPT_KEY)!)).toEqual(ATTEMPT);
  });
});

const granted = (status: 200 | 201) => () =>
  json(status, {
    installation_id: 42,
    granted_by: "user_1",
    granted_at: "2026-11-26T09:14:00.000Z",
  });

/** Opens the write app's callback at `search` (null: the address as it is), over the fake API. */
function renderWriteCallback(search: string | null, routes: Routes = {}) {
  if (search !== null) window.history.replaceState(null, "", `${WRITE_CALLBACK}${search}`);
  serve({ me: meIn(TEAM), grantWrite: granted(201), ...routes });
  const props = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: {
      userId: "user_1",
      team: TEAM,
      role: "admin" as const,
      level: "quick" as const,
      firstVisit: false,
    },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  const { unmount } = render(<WriteAppCallbackPage {...props} />);
  return { ...props, unmount };
}

/** A grant says what it's for, and where (#968). */
const GRANTED =
  "Write access granted through installation 42. Open a Fix PR from a Finding's card on Findings.";
/** The write callback's own words for a sign-in that didn't start here (#224, story 16). */
const NOT_STARTED_HERE =
  "This GitHub sign-in didn't start here. Grant write access again from Setup.";

describe("WriteAppCallbackPage (#224, story 5)", () => {
  it.each([201, 200] as const)(
    "on a %s, grants write access through the kept installation, posting once, with no query left, and links to Findings",
    async (status) => {
      keepWrite();
      renderWriteCallback("?code=the-code&state=the-state", { grantWrite: granted(status) });

      expect(
        screen.getByRole("heading", { level: 1, name: "Grant write access" }),
      ).toBeInTheDocument();
      expect(await screen.findByText(GRANTED)).toBeInTheDocument();
      expectSeeFindingsAboveBackToSetup();
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(address()).toBe(WRITE_CALLBACK);
      expect(grants()).toHaveLength(1);
      expect(JSON.parse(String(grants()[0]![1]!.body))).toEqual({
        installation_id: 42,
        code: "the-code",
        code_verifier: VERIFIER,
      });
      expect(links()).toEqual([]);
    },
  );

  it.each([
    [409, "This installation's permissions aren't the write app's"],
    [403, "You need admin on every repo this installation reaches to grant write access"],
  ])("shows a %s in the server's words, as an alert", async (status, words) => {
    keepWrite();
    renderWriteCallback("?code=the-code&state=the-state", {
      grantWrite: () => json(status, { error: words }),
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(words);
    expect(backToSetup()).toHaveAttribute("href", "/setup");
  });

  it.each([
    [
      "too many tries",
      "?code=the-code&state=the-state",
      () => json(429, { error: "too many" }, { "Retry-After": "120" }),
      "Too many tries, so nothing was granted. Grant write access again from Setup in 2 min.",
    ],
    [
      "too many tries with no Retry-After",
      "?code=the-code&state=the-state",
      () => json(429, { error: "too many" }),
      "Too many tries, so nothing was granted. Grant write access again from Setup later.",
    ],
    [
      "no answer",
      "?code=the-code&state=the-state",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Warden didn't answer; write access may not have been granted.",
    ],
    [
      "cancelled on GitHub",
      "?error=access_denied&state=the-state",
      granted(201),
      "You cancelled the GitHub sign-in; nothing was granted.",
    ],
    [
      "another GitHub error",
      "?error=redirect_uri_mismatch&state=the-state",
      granted(201),
      "GitHub refused the sign-in (redirect_uri_mismatch); nothing was granted.",
    ],
  ])(
    "words %s as the read callback does, with granted for linked and its own step (#766)",
    async (_name, search, answer, words) => {
      keepWrite();
      renderWriteCallback(search, { grantWrite: answer });

      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    },
  );

  // The read callback's tests cover the other ways a sign-in didn't start here (no kept attempt, no code, no state).
  it("with a state that doesn't match, says the sign-in didn't start here in its own words and sends nothing", async () => {
    keepWrite();
    renderWriteCallback("?code=the-code&state=another-state");

    expect(await screen.findByRole("alert")).toHaveTextContent(NOT_STARTED_HERE);
    expect(backToSetup()).toHaveAttribute("href", "/setup");
    expect(grants()).toEqual([]);
  });

  it("with the read app's attempt kept, says the sign-in didn't start here and sends nothing", async () => {
    keep();
    renderWriteCallback("?code=the-code&state=the-state");

    expect(await screen.findByText(NOT_STARTED_HERE)).toBeInTheDocument();
    expect(grants()).toEqual([]);
    expect(links()).toEqual([]);
    expect(JSON.parse(sessionStorage.getItem(ATTEMPT_KEY)!)).toEqual(ATTEMPT);
  });

  it("when the session has ended, keeps the attempt and GitHub's answer, and grants once the person signs in again", async () => {
    keepWrite();
    const first = renderWriteCallback("?code=the-code&state=the-state", {
      grantWrite: () => json(401, { error: "Session ended" }),
    });
    await vi.waitFor(() => expect(first.onSessionEnded).toHaveBeenCalledOnce());
    expect(JSON.parse(sessionStorage.getItem(WRITE_ATTEMPT_KEY)!)).toEqual(ATTEMPT);
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
    expect(address()).toBe(`${WRITE_CALLBACK}?code=the-code&state=the-state`);
    first.unmount();

    renderWriteCallback(null);

    expect(await screen.findByText(GRANTED)).toBeInTheDocument();
    expect(grants()).toHaveLength(2);
  });
});

// #977: following a success's link (See Findings, Back to Setup) is a full page load, so the browser's Back loads the
// callback afresh: no query (it left the address bar as it was read), nothing kept (it was used up), and none of this
// page load's visits. That isn't a failed sign-in, so it says so quietly, never as an alert; a query that doesn't match
// the kept attempt still says the sign-in didn't start here (above).
describe("a callback loaded with no query and nothing kept (#977)", () => {
  it.each([
    ["read", "/setup/github/callback", "GitHubCallbackPage"],
    ["write", WRITE_CALLBACK, "WriteAppCallbackPage"],
  ] as const)(
    "the %s callback says there's nothing to finish, with no alert, and sends nothing",
    async (_app, path, page) => {
      // A fresh module, as a page load has: an earlier test's visit to this callback isn't this load's.
      vi.resetModules();
      const Page = (await import("../src/GitHubCallback.tsx"))[page];
      window.history.replaceState(null, "", path);
      serve({ me: meIn(TEAM), linkInstallation: linked(2), grantWrite: granted(201) });
      render(
        <Page
          getToken={vi.fn(sessionToken)}
          me={{ userId: "user_1", team: TEAM, role: "admin", level: "quick" }}
          onSessionEnded={vi.fn()}
          refreshMe={vi.fn()}
          panel={{ setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() }}
        />,
      );

      expect(await screen.findByText("Nothing to finish here.")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(links()).toEqual([]);
      expect(grants()).toEqual([]);
    },
  );
});

// #603: right after a Team switch Clerk can still hand out a token for the Team just left, and the server takes the
// Team from the token. Each callback sends GitHub's code only once /api/me names the person's Team, and with the token
// that answer was asked with. Both callbacks send through one finishSignIn, so the read app's stands for both; the
// Team check's retries are members.test.ts's (confirmTeam, through writeInTeam).
describe("each callback confirms the person's Team before it sends (#603)", () => {
  it("sends GitHub's code once /api/me names the Team, with the token that answer was asked with", async () => {
    keep();
    let asked = 0;
    let tokens = 0;
    renderCallback(
      "?code=the-code&state=the-state",
      { me: () => (++asked === 1 ? meIn("org_left")() : meIn(TEAM)()) },
      { getToken: async () => `token-${++tokens}` },
    );

    expect(await screen.findByText(LINKED)).toBeInTheDocument();
    const meAsked = authorizations("/api/me");
    expect(meAsked).toHaveLength(2);
    expect(authorizations(LINK_PATH)).toEqual([meAsked[1]]);
  });

  // #709: a Team check that refuses has used up the kept attempt, so this page can't be tried again: each line says
  // nothing was done and to take the step again from Setup, as #669's does. Each callback names that step the way its
  // sign-in-didn't-start-here line does (#766): the read app's "Connect", the write app's "Grant write access".
  const callbacks = [
    {
      app: "write",
      done: "granted",
      step: "Grant write access",
      render: renderWriteCallback,
      kept: keepWrite,
    },
    {
      app: "read",
      done: "linked",
      step: "Connect",
      render: (search: string, routes: Routes) => renderCallback(search, routes),
      kept: keep,
    },
  ] as const;
  type Me = NonNullable<Routes["me"]>;
  type Words = (done: string, step: string) => string;
  const forEachCallback = <Row extends readonly unknown[]>(rows: Row[]) =>
    callbacks.flatMap((callback) => rows.map((row) => [callback.app, ...row, callback] as const));

  it.each(
    forEachCallback<[string, Me, Words]>([
      [
        "409",
        () => json(409, { error: "Team not opened" }),
        (done) =>
          `This Team wasn't set up on Warden, so nothing was ${done}. Choose another Team in the Team switcher, or make one with New Team. To join someone else's Team, ask its Admin for an Invitation.`,
      ],
      [
        "429",
        () => json(429, {}, { "Retry-After": "120" }),
        (done, step) =>
          `Too many tries, so nothing was ${done}. ${step} again from Setup in 2 min.`,
      ],
      [
        "429 with no Retry-After",
        () => json(429, {}),
        (done, step) => `Too many tries, so nothing was ${done}. ${step} again from Setup later.`,
      ],
    ]),
  )(
    "the %s callback, on /api/me's %s, says nothing was done and to take its step again from Setup",
    async (_app, _status, me, words, { done, step, render, kept }) => {
      kept();
      render("?code=the-code&state=the-state", { me });

      expect(await screen.findByRole("alert")).toHaveTextContent(words(done, step));
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(grants()).toEqual([]);
      expect(links()).toEqual([]);
    },
  );

  it.each(
    forEachCallback<[string, Me]>([
      ["409", () => json(409, { error: "Team not opened" })],
      [
        "409 not_a_team_creator",
        () => json(409, { error: "Warden is invite-only", code: "not_a_team_creator" }),
      ],
      ["429", () => json(429, {}, { "Retry-After": "120" })],
      ["429 with no Retry-After", () => json(429, {})],
      ["503", () => json(503, { error: "Clerk isn't answering" })],
      ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["another Team", meIn("org_left")],
    ]),
  )(
    "the %s callback's line for /api/me's %s never says to try this page again",
    async (_app, _refusal, me, { render, kept }) => {
      kept();
      render("?code=the-code&state=the-state", { me });

      // Another Team is asked again a few times (about 750 ms) before the check gives up.
      const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
      // Each names a way on other than this page: the step from Setup, or for a 409 another Team or a new one (#898,
      // #966).
      expect(alert).toHaveTextContent(/from Setup|Team switcher/);
      expect(alert).not.toHaveTextContent(/try again/i);
      expect(backToSetup()).toHaveAttribute("href", "/setup");
    },
  );

  // #669: GitHub's code was never sent, but the kept attempt is used up, so only a new sign-in from Setup can finish.
  // The Team check gives up after its retries (about 750 ms), past findBy's 1 s default only on a slow runner.
  it.each([
    ["write", "granted", "Grant write access", renderWriteCallback, keepWrite],
    [
      "read",
      "linked",
      "Connect",
      (search: string, routes: Routes) => renderCallback(search, routes),
      keep,
    ],
  ] as const)(
    "the %s callback, while /api/me names another Team, says nothing was %s and to %s again",
    async (_app, done, step, render, kept) => {
      kept();
      render("?code=the-code&state=the-state", { me: meIn("org_left") });

      const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
      expect(alert).toHaveTextContent(
        `Warden couldn't confirm your Team, so nothing was ${done}. ${step} again from Setup.`,
      );
      expect(alert).not.toHaveTextContent(/may/);
      expect(backToSetup()).toHaveAttribute("href", "/setup");
      expect(grants()).toEqual([]);
      expect(links()).toEqual([]);
    },
  );
});
