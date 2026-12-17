import {
  ClerkFailed,
  OrganizationSwitcher,
  useClerk,
  useOrganization,
  useUser,
} from "@clerk/react";
import type { Level, Role } from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
} from "react";
import { askAboutTeam, type GetToken } from "./api.ts";
import { AskWardenPanel, useAskWardenChat, usePanelState } from "./AskWardenPanel.tsx";
import { FEEDBACK_PATH, FeedbackButton, type FeedbackOpener, FeedbackPage } from "./Feedback.tsx";
import { FindingsPage } from "./Findings.tsx";
import type { HeaderStart } from "./first-day.ts";
import { firstDayHeaderShows } from "./first-day-path.ts";
import { useFirstDayStart } from "./first-day-start.ts";
import { CALLBACK_PAGES, FrameTeamRefused } from "./GitHubCallback.tsx";
import { READ_APP, WRITE_APP } from "./github-setup.ts";
import { DeviceApprovalPage } from "./DeviceApproval.tsx";
import { DeleteAccountSection, TeamDeletedPage } from "./Deletion.tsx";
import {
  forgetAccountDeleted,
  keptAccountDeleted,
  signOutOfDeletedAccount,
  useTeamDeleted,
} from "./deletion.ts";
import { DEVICE_APPROVAL_PAGE, firstDayShows, landingPage, ME_PAGE } from "./landing.ts";
import { MePage } from "./Me.tsx";
import { PageIcon, type PageIconName, ShieldMark } from "./marks.tsx";
import { fetchMe, type MeResult } from "./me.ts";
import { NameYourTeamPage } from "./NameYourTeam.tsx";
import { OverviewPage } from "./Overview.tsx";
import { hidesDock, nothingToDo, type PagePanel, type PanelContext } from "./panel.ts";
import { PeoplePage } from "./People.tsx";
import { signedInPersonName } from "./person-name.ts";
import { ProductsPage } from "./Products.tsx";
import { watchProducts } from "./products.ts";
import {
  forgetReturnPath,
  keptReturnPath,
  returnPathOf,
  withoutTrailingSlash,
} from "./return-path.ts";
import { ROLE_WORDS } from "./roles.ts";
import { useWardenAuth, waitsOnClerkTask } from "./session-task.ts";
import { GitHubSetupPage, SetupPage, WriteAppSetupPage } from "./Setup.tsx";
import {
  EmailSignInPage,
  emailFormLinksHome,
  opensEmailForm,
  SignedOutOverview,
  SSO_CALLBACK_PATH,
  SSOCallbackPage,
} from "./SignedOutOverview.tsx";
import {
  SignedOutLanding,
  showsLandingBeforeClerk,
  showsSignedOutLanding,
} from "./SignedOutLanding.tsx";
import { CallRefused, callRefusalShown, useWardenCall } from "./warden-call.tsx";

export function App() {
  const { isLoaded, isSignedIn, sessionId, signOut } = useWardenAuth();
  const { session } = useClerk();
  // The session the server turned down. Kept after Clerk signs the person out, so the sign-in page says why,
  // and forgotten once a different session signs in.
  const [endedSession, setEndedSession] = useState<string | null>(null);
  if (isSignedIn && sessionId && endedSession !== null && sessionId !== endedSession) {
    setEndedSession(null);
  }

  const onSessionEnded = useCallback(() => {
    setEndedSession(sessionId ?? "");
    signOut().catch(() => {});
  }, [sessionId, signOut]);

  // A browser with no sign of a Clerk session sees the landing page at once at its address, without waiting for Clerk
  // (#1520): the same `SignedOut` as once Clerk loads signed out, so the landing stays mounted. Read as the app opens.
  const [landingFirst] = useState(() =>
    showsLandingBeforeClerk(currentPath(), location.search, document.cookie),
  );
  if (!isLoaded) {
    return landingFirst ? (
      <SignedOut sessionEnded={false} clerkTask={false} />
    ) : (
      <WaitingForClerk />
    );
  }
  // The signed-out pages don't mount while Clerk still holds the session it is ending.
  if (isSignedIn && sessionId === endedSession) return <Notice text="Signing you out…" />;
  if (!isSignedIn) {
    return <SignedOut sessionEnded={endedSession !== null} clerkTask={waitsOnClerkTask(session)} />;
  }
  return (
    <AppShell
      onSessionEnded={onSessionEnded}
      onSignOut={() => void signOut()}
      onAccountDeleted={() => signOutOfDeletedAccount(signOut)}
    />
  );
}

function Notice({ text }: { text: string }) {
  return (
    <main className="page">
      <p className="muted">{text}</p>
    </main>
  );
}

/** How long Clerk may take to load before the page says sign-in couldn't load. */
const CLERK_LOAD_LIMIT_MS = 10_000;

/**
 * "Loading…" while Clerk loads, at every address but the landing page's first paint (#1520); the notice in its place
 * once Clerk reports that it failed to load (`<ClerkFailed>`, when its status is `error`), or after 10 seconds without
 * it loading (an ad blocker or a lost connection can stop its script, and then nothing is reported).
 */
function WaitingForClerk() {
  const [failed, setFailed] = useState(false);
  const onFailed = useCallback(() => setFailed(true), []);
  useEffect(() => {
    const timer = setTimeout(onFailed, CLERK_LOAD_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [onFailed]);
  return (
    <>
      <ClerkFailed>
        <CallOnMount onMount={onFailed} />
      </ClerkFailed>
      {failed ? <ClerkLoadFailed /> : <Notice text="Loading…" />}
    </>
  );
}

/** Renders nothing; calls `onMount` once it mounts, so a parent learns that a wrapper rendered its children. */
function CallOnMount({ onMount }: { onMount: () => void }) {
  useEffect(onMount, [onMount]);
  return null;
}

function ClerkLoadFailed() {
  return (
    <main className="page">
      <p className="notice" role="alert">
        Sign-in couldn't load. An ad blocker or a lost connection can stop it.
      </p>
      <button type="button" className="primary" onClick={() => location.reload()}>
        Try again
      </button>
    </main>
  );
}

/**
 * Signed out, at any path (spec #845): Clerk's Discord sign-in coming back at `/sso-callback`; the email form for its
 * own address or an invitation's link; the landing page at `/` itself (#1284), only while Clerk holds no session: not
 * once a session just ended, whose notice is sign-in's, nor for a session waiting on a task Clerk finishes itself
 * (`clerkTask`, #937), whose sign-in finishes it; otherwise the signed-out overview. Chosen once, as it mounts: Clerk's
 * sign-in strips `__clerk_ticket` and `__clerk_status` from the address once it has used them, and a later render
 * mid-sign-up must keep its form. The return path, where either sign-in comes back to (#892), is the address it opened
 * at, worked out then for the same reason, as is whether the email form's h1 links home (#1338).
 */
function SignedOut({ sessionEnded, clerkTask }: { sessionEnded: boolean; clerkTask: boolean }) {
  const [shown] = useState(() =>
    currentPath() === SSO_CALLBACK_PATH
      ? "callback"
      : opensEmailForm(location.search)
        ? "email"
        : !sessionEnded && !clerkTask && showsSignedOutLanding(currentPath(), location.search)
          ? "landing"
          : "overview",
  );
  const [returnPath] = useState(() => returnPathOf(location.pathname, location.search));
  const [linksHome] = useState(() => emailFormLinksHome(location.search));
  // Just signed out of an account they deleted (#1725): the overview says so, and what's left to do on each laptop.
  const [accountDeleted] = useState(keptAccountDeleted);
  if (shown === "callback") return <SSOCallbackPage />;
  if (shown === "email") {
    return (
      <EmailSignInPage sessionEnded={sessionEnded} returnPath={returnPath} linksHome={linksHome} />
    );
  }
  if (shown === "landing") return <SignedOutLanding />;
  return (
    <SignedOutOverview
      sessionEnded={sessionEnded}
      returnPath={returnPath}
      accountDeleted={accountDeleted}
    />
  );
}

/** What the shell gives each page. */
export type PageProps = {
  getToken: GetToken;
  /**
   * The person signed in, their Team (the active one) and Role in it, and the Team's Level, as /api/me last answered
   * them.
   */
  me: { userId: string; team: string | null; role: Role | null; level: Level | null };
  onSessionEnded: () => void;
  /**
   * The person deleted their own account (#1725): the shell signs them out to the signed-out overview. Me shows Delete
   * my account only when it's given.
   */
  onAccountDeleted?: () => void;
  /** Ask /api/me again, after a change that may have moved the person's own Role. */
  refreshMe: () => void;
  /** The Ask Warden panel: what the page is talking about, and opening it. Without a context it names the page. */
  panel: PagePanel;
  /**
   * Read the Team's first-day start again while the person's first day shows (#945, #1378), after a change that may
   * move their path on (spec #1275) or bring the Team a Finding (#951): a Scan finished, a Product saved (its Patch Scan
   * may find one). The header then shows the pages the path has reached, for every Role (#1379).
   */
  refreshStart?: () => void;
  /**
   * The Team's first-day start as the shell read it while the person's first day shows (#945, #1378), with the person's
   * own two facts beside the Team's: they opened the Findings, and, an Admin, they skipped inviting (#1533). Me's
   * first-day path opens on the same answer as the header, with no read of its own (#1358): null until it answers and
   * while the shell doesn't read it; a refused answer is nothing started (`useFirstDayStart`'s `forPath`).
   */
  firstDayStart?: HeaderStart | null;
  /**
   * How many answers the shell's start read has given (`useFirstDayStart`'s `answers`): after `refreshStart`, a page
   * knows its answer came when this moves on, even a refusal after a refusal (#1395). Missing never moves on.
   */
  firstDayStartAnswers?: number;
  /**
   * Whether the shell reads the first-day start: while /api/me says the person's first day shows. Me's own read can say
   * otherwise (another tab showed it again), and then asks /api/me again, rather than wait on a start never read
   * (#1378 review). Missing counts as reading.
   */
  readsFirstDayStart?: boolean;
};

type Page = { path: string; label: string; Page: ComponentType<PageProps> };

/**
 * Warden's pages, in the header's order. The main area shows the one whose path is the address bar's; `/` shows the
 * person's landing page (`landingPage`). A page's `alsoAt` are pages at other paths that keep its header link current
 * (Setup's GitHub pages, where GitHub sends the person back; Me's device approval page, where a laptop sends them),
 * each named by its header entry's label unless it has its own (`label`, which the Ask Warden panel's view says).
 * `icon` is the page icon before its link's label in the sidebar (spec #1448). Each later slice adds its page here.
 */
const PAGES: (Page & {
  icon: PageIconName;
  alsoAt?: Record<string, { Page: ComponentType<PageProps>; label?: string }>;
})[] = [
  { path: "/findings", label: "Findings", icon: "findings", Page: FindingsPage },
  { path: "/overview", label: "Overview", icon: "overview", Page: OverviewPage },
  { path: "/products", label: "Products", icon: "products", Page: ProductsPage },
  { path: "/people", label: "People", icon: "people", Page: PeoplePage },
  {
    path: "/setup",
    label: "Setup",
    icon: "setup",
    Page: SetupPage,
    alsoAt: {
      [READ_APP.setupPath]: { Page: GitHubSetupPage },
      [WRITE_APP.setupPath]: { Page: WriteAppSetupPage },
      // From the callbacks' own table, which the frame's Team refusal reads too (#788).
      ...Object.fromEntries(Object.entries(CALLBACK_PAGES).map(([path, Page]) => [path, { Page }])),
    },
  },
  {
    path: ME_PAGE,
    label: "Me",
    icon: "me",
    Page: MePage,
    alsoAt: { [DEVICE_APPROVAL_PAGE]: { Page: DeviceApprovalPage, label: "Approve a laptop" } },
  },
];

/** The address bar's path without a trailing slash; `/` stays `/`. */
const currentPath = () => withoutTrailingSlash(location.pathname);

/** A return path's own path, without its query or a trailing slash, as `currentPath` reads the address bar's. */
const pathOf = (returnPath: string) =>
  withoutTrailingSlash(new URL(returnPath, location.origin).pathname);

/** The page at `path`, under its header entry's path, and named by its own label or else its header entry's. */
function pageAt(path: string): Page | undefined {
  for (const page of PAGES) {
    if (page.path === path) return page;
    const other = page.alsoAt?.[path];
    if (other !== undefined)
      return { path: page.path, label: other.label ?? page.label, Page: other.Page };
  }
  return undefined;
}

/** The Name your Team page's path (spec #845): not a header page link, but "New Team" beside the switcher. */
export const NEW_TEAM_PATH = "/teams/new";

// "Personal account" is never a choice: Warden works only inside a Team. Clerk's own "Create Team" is hidden, since an
// Organization made there has no Warden Team: a new Team is made on the Name your Team page. @clerk/react 6.19.5's
// switcher has no prop for it, so it goes through `appearance`, by the action button's element id.
const switcher = (
  <OrganizationSwitcher
    hidePersonal
    appearance={{
      elements: {
        organizationSwitcherPopoverActionButton__createOrganization: { display: "none" },
      },
    }}
  />
);

/** /api/me's own answers worth a Retry: Clerk not reached on a first visit is Clerk's, not Warden's server's. */
const ME_RETRYABLE = {
  "clerk-unreachable": "Clerk couldn't be reached, so your Team couldn't be opened.",
};

function AppShell(props: {
  onSessionEnded: () => void;
  onSignOut: () => void;
  onAccountDeleted: () => void;
}) {
  const { getToken, orgId: activeOrg } = useWardenAuth();
  const orgId = activeOrg ?? null;
  const { organization } = useOrganization();
  const { user } = useUser();
  const person = signedInPersonName(user);
  const { onSessionEnded } = props;

  // A new active Organization is a new call: the last Team's answer goes at once, and a late one is dropped. An
  // answer about another Team is asked again (askAboutTeam): the Team's name and Role never show beside another's.
  const askMe = useCallback(
    (signal: AbortSignal): Promise<MeResult> =>
      askAboutTeam(
        () => fetchMe(() => getToken()),
        (result) => (result.kind === "signed-in" ? result.team : undefined),
        orgId,
        signal,
      ),
    [getToken, orgId],
  );
  const me = useWardenCall(askMe, onSessionEnded);

  const signedIn = me.result !== "loading" && me.result.kind === "signed-in" ? me.result : null;
  const noTeam = signedIn !== null && signedIn.team === null;
  // A switch to a Team the person has never opened moves them to Me (People spec #561, story 6), as `/` would. The
  // Team /api/me last answered with is kept apart from its loading in between, so the switch is seen once it answers.
  // Not from the device approval page: a new invitee a laptop sent there chooses their Team on it, and keeps its form.
  // `/sso-callback` is the return path the Discord start kept (#892), `/` without one: Clerk may set the session from a
  // Discord sign-in before its navigation runs. Read as the shell opens, at any path; the effect below forgets it.
  const [ssoReturn] = useState(keptReturnPath);
  const path = currentPath() === SSO_CALLBACK_PATH ? pathOf(ssoReturn) : currentPath();
  const [seenTeam, setSeenTeam] = useState<string | null | undefined>(undefined);
  const [movedToMe, setMovedToMe] = useState(false);
  if (signedIn !== null && signedIn.team !== seenTeam) {
    setSeenTeam(signedIn.team);
    setMovedToMe(
      seenTeam !== undefined &&
        signedIn.team !== null &&
        signedIn.firstVisit &&
        path !== DEVICE_APPROVAL_PAGE,
    );
  }
  // At `/`, a first visit, a shown first day (any Role) or the person's Role picks the page, once /api/me has answered;
  // until then no page shows.
  const landing = !signedIn?.role
    ? null
    : path === "/"
      ? landingPage({ ...signedIn, role: signedIn.role })
      : movedToMe
        ? ME_PAGE
        : null;
  const page = pageAt(landing ?? path);
  // The Name your Team page, for a person in a Team, or in an Organization with no Team row (/api/me's 409), where a
  // Team of their own is still the way on; with no Team it shows at every path.
  const outsideATeam = me.result !== "loading" && me.result.kind === "team-not-opened";
  const namesTeam =
    landing === null && path === NEW_TEAM_PATH && (signedIn !== null || outsideATeam);
  // The Feedback page (#1712), opened by its address: in a Team, in none, or in an Organization with no Team row (as
  // `namesTeam`), as only Operators read it, whoever they are. The server answers anyone else 404, and the page hands
  // the address back: the shell then shows what it shows at any address Warden doesn't have.
  const [feedbackNotFound, setFeedbackNotFound] = useState(false);
  const onFeedbackNotFound = useCallback(() => setFeedbackNotFound(true), []);
  const readsFeedback =
    (signedIn !== null || outsideATeam) &&
    landing === null &&
    path === FEEDBACK_PATH &&
    !feedbackNotFound;
  // The Name your Team page moves the address bar to Me once its Team is the active one; the shell reads the path
  // as it renders, so the move renders it again.
  const [, setCreations] = useState(0);
  const onCreated = useCallback(() => setCreations((count) => count + 1), []);
  // The kept return path is forgotten wherever the shell opens: Clerk can come back from Discord straight to it,
  // never opening `/sso-callback`. Signed in at `/sso-callback`, the address becomes the return path at once, whatever
  // /api/me answers: with no landing page to replace it (no Team, a 409, a refusal), a reload would otherwise run
  // Clerk's callback again.
  useEffect(() => {
    forgetReturnPath();
    if (currentPath() === SSO_CALLBACK_PATH) history.replaceState(null, "", ssoReturn);
  }, [ssoReturn]);
  // A sign-in in this tab forgets a deleted account's notice, which the signed-out pages show until then (#1725).
  useEffect(forgetAccountDeleted, []);
  // A deleted Team's answer and finish-up list take the main area's place until Done (#1725): the Team's session can
  // change under it at any time, as Clerk drops the deleted Organization.
  const teamDeleted = useTeamDeleted();
  // Replaced, not pushed: the shell doesn't follow Back within the app, so a pushed entry would go back to nothing.
  useEffect(() => {
    if (landing !== null && currentPath() !== landing) history.replaceState(null, "", landing);
  }, [landing]);

  // The panel is on every page; a page tells it what it's talking about. Until it does, the context is the page. A
  // page clears its context as it unmounts, and a new Team clears it at once, so one Team's Finding never shows in
  // another's detail card.
  const panelState = usePanelState();
  // The chat outlives the panel: an Admin's first day on Me hides the panel once the Finding's focus is cleared, and a
  // refused /api/me hides the page, while an answer keeps streaming. It's about the active Organization, so a switch
  // empties it; once /api/me names the Team, the person's latest conversation in it is read into it.
  const chat = useAskWardenChat({
    getToken,
    team: orgId,
    teamKnown: orgId !== null && signedIn?.team === orgId,
    onSessionEnded,
  });
  const [pageContext, setPageContext] = useState<PanelContext | null>(null);
  const team = signedIn?.team ?? null;
  const [contextTeam, setContextTeam] = useState(team);
  if (contextTeam !== team) {
    setContextTeam(team);
    setPageContext(null);
  }
  const { openFloating, uncover } = panelState;
  // Where the closed panel's button goes in the shell's dock, beside Feedback, once the dock is in the page.
  const [dockSlot, setDockSlot] = useState<HTMLDivElement | null>(null);
  // Ask Warden's Feedback button, after an answer at the Total spending limit (#1710), opens the dock's Feedback form,
  // closing the panel first where it hides the dock (full screen, or floating under 1100px).
  const feedbackRef = useRef<FeedbackOpener>(null);
  const openFeedback = () => {
    if (hidesDock(panelState.state.mode, window.innerWidth)) panelState.show("closed");
    feedbackRef.current?.open();
  };

  // While anyone's first day shows (#945, #1379), the header shows the pages their first-day path has reached (spec
  // #1275, story 5), from what the Team has started (`firstDayHeaderShows`): an Admin's by `adminHeaderShows` (Findings
  // once the Team has one, #951, and every page for a Team already in use, #1376), a Member's and a Lead's Findings and
  // Me until the Team's first Scan, then every page, whether or not they've opened the Findings yet (#1533). Pages read
  // it again after a change that may move the path on
  // (`refreshStart`). Until /api/me first answers, and until the start is read, only Me, so links are only ever added
  // as the shell opens; a refused read shows every page, as does a Team switch while /api/me answers again. Me's
  // first-day path opens on the same answer (`firstDayStart`), so the start is read once (#1358, #1378).
  const readsStart = signedIn !== null && firstDayShows(signedIn);
  const start = useFirstDayStart(getToken, team, readsStart, onSessionEnded);
  // A save or delete the Products page forgot (a Team switch, a Role change) whose answer may have changed the Products
  // of the Team shown reads the start again, whichever page shows now (#1380); `rereadsAfterDrop` and
  // `rereadsAfterDroppedDelete` say which answers tell it.
  const { refresh: refreshStart } = start;
  useEffect(
    () =>
      watchProducts((changedIn) => {
        if (changedIn === team) refreshStart();
      }),
    [team, refreshStart],
  );
  const meFirstAnswered = seenTeam !== undefined || me.result !== "loading";
  const everyPage = meFirstAnswered && (!readsStart || start.refused);
  const headerPages = PAGES.filter(
    ({ path }) => everyPage || firstDayHeaderShows(path, signedIn?.role ?? null, start.read),
  );

  // Under 900px the floating panel starts below the header, so the header's controls stay reachable while it floats;
  // from 900px the header is a sidebar beside the panel, and the stylesheet sets the panel's top itself.
  const headerRef = useRef<HTMLElement>(null);
  const [headerHeight, setHeaderHeight] = useState<number | null>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (header === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeaderHeight(header.offsetHeight));
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  // The panel's width sits on the frame (why: the `.app-frame` rule in styles.css): the width that shows, capped from
  // 1100px so the page column keeps 390px (`panelShownWidth`, #1503).
  const frameStyle = {
    "--panel-width": `${panelState.shownWidth}px`,
    ...(headerHeight === null ? {} : { "--header-height": `${headerHeight}px` }),
  } as CSSProperties;
  // Whether the page asks the panel to wait (Me, while an Admin's first-day path shows; #945, #1358): the panel waits
  // until a Finding is focused.
  const [ownChat, setOwnChat] = useState(false);
  const pagePanel = useMemo<PagePanel>(
    () => ({ setContext: setPageContext, open: openFloating, uncover, setOwnChat }),
    [openFloating, uncover],
  );
  const showsPage = signedIn !== null && !noTeam && page !== undefined;
  // The active Team's name, once /api/me has answered for it: never another Team's beside this one's Role.
  const teamName = signedIn && organization?.id === signedIn.team ? organization.name : null;
  const panelContext = pageContext ?? {
    view: page === undefined ? [] : [page.label],
    focus: null,
    control: null,
    clearFocus: nothingToDo,
    onFindingChanged: nothingToDo,
    onFindingGone: nothingToDo,
    candidates: [],
    productName: null,
    deviceName: null,
  };

  return (
    <div className="app-frame" style={frameStyle}>
      <div className="app-column">
        <header className="app-header" ref={headerRef}>
          <div className="app-header-inner">
            <span className="brand">
              <ShieldMark size={24} />
              Warden
            </span>
            {(me.result === "loading" || (signedIn && !noTeam)) && (
              <span className="team">
                <span className="team-name" title={teamName ?? undefined}>
                  {teamName ?? "…"}
                </span>
                <span className="role">{signedIn?.role ? ROLE_WORDS[signedIn.role] : "…"}</span>
              </span>
            )}
            <div className="header-end">
              {!noTeam && (
                <>
                  {/* The sidebar's labels (from 900px; the top bar hides them). "Pages" is the nav's own name, so a
                      screen reader isn't told it twice. */}
                  <nav className="page-links" aria-label="Pages">
                    <span className="side-label" aria-hidden="true">
                      Pages
                    </span>
                    {headerPages.map(({ path, label, icon }) => (
                      <a
                        key={path}
                        href={path}
                        aria-current={page?.path === path ? "page" : undefined}
                      >
                        <PageIcon name={icon} />
                        {label}
                      </a>
                    ))}
                  </nav>
                  <div className="switcher">
                    <span className="side-label">Teams</span>
                    {switcher}
                    <a className="new-team" href={NEW_TEAM_PATH}>
                      New Team
                    </a>
                  </div>
                </>
              )}
              {person !== null && (
                <span className="person" title={person}>
                  {person}
                </span>
              )}
              <button type="button" className="secondary" onClick={props.onSignOut}>
                Sign out
              </button>
            </div>
          </div>
        </header>
        <main className="page">
          {teamDeleted !== null ? (
            <TeamDeletedPage result={teamDeleted} />
          ) : (
            <>
              {me.result === "loading" && (
                <p className="muted">Checking your session with Warden's server…</p>
              )}
              {me.result !== "loading" && (
                <CallRefused result={me.result} onRetry={me.retry} retryable={ME_RETRYABLE} />
              )}
              {me.result !== "loading" && (
                <FrameTeamRefused
                  result={me.result}
                  path={path}
                  frameRefused={callRefusalShown(me.result.kind, ME_RETRYABLE)}
                />
              )}
              {readsFeedback && (
                <FeedbackPage
                  getToken={getToken}
                  onSessionEnded={onSessionEnded}
                  onNotFound={onFeedbackNotFound}
                />
              )}
              {(noTeam || namesTeam) && !readsFeedback && (
                <NameYourTeamPage
                  getToken={getToken}
                  onSessionEnded={onSessionEnded}
                  onCreated={onCreated}
                  invitations={noTeam ? switcher : null}
                />
              )}
              {/* Me's Delete my account, for a person in no Team, who can't reach Me: a Team's only Admin lands here
                  once they've deleted their Team (#1725). */}
              {noTeam && !readsFeedback && (
                <DeleteAccountSection
                  getToken={getToken}
                  onSessionEnded={onSessionEnded}
                  onDeleted={props.onAccountDeleted}
                />
              )}
              {signedIn !== null &&
                !noTeam &&
                !namesTeam &&
                !readsFeedback &&
                page === undefined && (
                  <p className="muted">There's no page here. Choose one above.</p>
                )}
              {signedIn !== null && !noTeam && page !== undefined && (
                <page.Page
                  getToken={getToken}
                  me={signedIn}
                  onSessionEnded={onSessionEnded}
                  onAccountDeleted={props.onAccountDeleted}
                  refreshMe={me.refresh}
                  panel={pagePanel}
                  refreshStart={start.refresh}
                  firstDayStart={start.forPath}
                  firstDayStartAnswers={start.answers}
                  readsFirstDayStart={readsStart}
                />
              )}
            </>
          )}
        </main>
      </div>
      {/* The window's bottom-right dock: the Feedback button for anyone signed in, on every page, in a Team or not
          (#1712), then the closed Ask Warden button where the panel shows, which the panel puts in the slot. Before
          the panel, so Tab reaches the page's controls, Feedback, then the panel's. */}
      <div className="ask-warden-dock">
        <FeedbackButton ref={feedbackRef} getToken={getToken} onSessionEnded={onSessionEnded} />
        <div className="ask-warden-slot" ref={setDockSlot} />
      </div>
      {/* On Me, an Admin's first day is the first-day path: while it shows, the Ask Warden panel waits until a Finding
          is focused (pressed in Your sessions). */}
      {showsPage && !(ownChat && panelContext.focus === null) && (
        <AskWardenPanel
          panel={panelState}
          context={panelContext}
          getToken={getToken}
          team={signedIn?.team ?? null}
          role={signedIn?.role ?? null}
          userId={signedIn?.userId ?? null}
          refreshMe={me.refresh}
          onSessionEnded={onSessionEnded}
          chat={chat}
          dock={dockSlot}
          onOpenFeedback={openFeedback}
        />
      )}
    </div>
  );
}
