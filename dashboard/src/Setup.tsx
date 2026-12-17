// The Setup page (Guard spec, stories 1 and 2): an Admin connects GitHub from here, anyone in the Team sees its Repo
// Assets with each one's last Scan, and a Lead or an Admin starts a Scan of them. GitHub sends the Admin back from
// installing the app to `/setup/github`, its Setup URL, which asks them to sign in with GitHub so Warden can link that
// installation to the Team. An Admin grants write access the same way, with Warden's second GitHub app, the write app
// (#224, story 5): its Setup URL is `/setup/github/write`, and everyone in the Team sees the grant. Last, an Admin turns
// on the agent hook (story 7, `HookSection.tsx`): the hook token, the Privacy tier and the managed-settings block; and
// keeps the Team's Laptop profiles (Guard Local spec #562, `LaptopProfilesSection.tsx`). The Judge's model section
// (spec #225, story 10, `JudgeModelSection.tsx`) is hidden until a desktop app needs it (spec #1072, Q16);
// `PUT /api/judge/model` still sets it.
import { useOrganization } from "@clerk/react";
import {
  assetKey,
  MAX_SCAN_ASSETS,
  startsScans,
  type ListedRepoBody,
  type ReadInstallationBody,
  type ScanBody,
  type TeamCatalogue,
  type WriteGrantBody,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { NOT_ANSWERING, TEAM_NOT_OPENED, tryAgainIn, type GetToken, type Refused } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { calendarDayWords, dayAndTimeWords } from "./date-words.ts";
import { useFocusLineWhenButtonGoes } from "./decision-form.tsx";
import { DeleteTeamSection } from "./Deletion.tsx";
import {
  fetchGitHubApp,
  fetchInstallations,
  fetchWriteGrants,
  GITHUB_ANCHOR,
  installationIdFrom,
  installUrl,
  READ_APP,
  REPOS_ANCHOR,
  scanReposInTeam,
  startSignIn,
  tooManyTries,
  WRITE_ANCHOR,
  WRITE_APP,
  type InstallationsResult,
  type WardenApp,
  type WriteGrantsResult,
} from "./github-setup.ts";
import { HOOK_ANCHOR } from "./hook.ts";
import { HookSection } from "./HookSection.tsx";
import { HowToDisclosure } from "./HowToDisclosure.tsx";
import { lastScanWords } from "./last-scan-words.ts";
import { LAPTOP_PROFILES_ANCHOR } from "./laptop-profiles.ts";
import { LaptopProfilesSection } from "./LaptopProfilesSection.tsx";
import { useLandOnAnchor } from "./land-on-anchor.ts";
import { goTo } from "./navigate.ts";
import { ScanProgressPanel } from "./ScanProgressPanel.tsx";
import { useScanShown, type ReposRead } from "./scan-shown.ts";
import {
  useReportAnswered,
  type AskingSection,
  type OnAnswered,
  type SectionProps,
} from "./setup-section.ts";
import {
  CATALOGUES_ANCHOR,
  cataloguesChanged,
  fetchCatalogues,
  switchCatalogueInTeam,
  watchCatalogues,
  type CataloguesResult,
} from "./vouch.ts";
import {
  CallRefused,
  TeamRefused,
  useRefToFirstShown,
  useRetryFocus,
  useTeamRead,
  type WardenCall,
} from "./warden-call.tsx";

/**
 * The heading of the Setup section the address's anchor names (`#setup-github`, `#setup-repos`, …), or null for an
 * anchor that names no section's heading: every section lands the same way, so a new one needs no list (#423).
 */
function findLandingHeading(anchor: string): HTMLElement | null {
  const heading = document.getElementById(anchor);
  return heading?.matches(".setup-section > h2") ? heading : null;
}

/**
 * The heading a landing brought into view takes focus, so a keyboard or screen-reader user starts there, not at the
 * page's top (#1330). It's already in view, so focus doesn't scroll again. Every section's heading is out of the Tab
 * order (`tabIndex={-1}`), so it can take focus.
 */
const focusLandingHeading = (heading: HTMLElement) => heading.focus({ preventScroll: true });

/**
 * The sections that ask for anyone: only an Admin's GitHub, agent hook and Laptop profiles sections ask for their
 * settings.
 */
const ASKING_FOR_ANYONE: readonly AskingSection[] = [
  "installations",
  "grants",
  "repos",
  "catalogues",
];
const ASKING_FOR_AN_ADMIN: readonly AskingSection[] = [
  "github",
  "write",
  ...ASKING_FOR_ANYONE,
  "hook",
  "laptop-profiles",
];
const NOT_A_LEAD = "Only a Lead or an Admin starts a Scan.";
/** The Connect page's button, which each app's how-to names too. */
const SIGN_IN = "Sign in with GitHub";
const CANT_START =
  "This browser couldn't start the GitHub sign-in. Allow this site to store data for this tab, and open Warden over https.";

/** One GitHub app's Setup words: its section on Setup and its Connect page (its Setup URL on GitHub). */
type AppWords = {
  app: WardenApp;
  /** Its section on Setup. */
  section: "github" | "write";
  asking: string;
  /** The app's 503: this Warden has no settings for it. */
  notSetUp: string;
  /** For a Lead or a Member on Setup, and for an Admin on the app's 403. */
  adminDoes: string;
  /** The Connect page for a Lead or a Member. */
  onlyAdmin: string;
  install: string;
  noInstallation: string;
  /** The Connect page's line above "Sign in with GitHub": the install is done, and this sign-in is the last step (#967). */
  through: (installationId: number, team: string) => string;
};

const READ_WORDS: AppWords = {
  app: READ_APP,
  section: "github",
  asking: "Asking Warden's server about GitHub…",
  notSetUp: "GitHub isn't set up on this Warden.",
  adminDoes: "An Admin connects GitHub.",
  onlyAdmin: "Only an Admin links GitHub to the Team.",
  install: "Install the GitHub app",
  noInstallation: "GitHub didn't say which installation. Install the app again.",
  through: (id, team) =>
    `GitHub installed the app. Last step: sign in with GitHub so Warden can check you manage installation ${id}, and link it to ${team}.`,
};

/**
 * The read app's words while the Team has a linked installation (#969): the install link adds another account, and a
 * 503 means this Warden lost the app's settings, not that GitHub was never set up (#1538).
 */
const READ_WORDS_LINKED: AppWords = {
  ...READ_WORDS,
  notSetUp:
    "This Warden has lost its GitHub app settings, so another account can't be added. Whoever runs this Warden adds them again, with the steps below.",
  install: "Install the GitHub app on another account",
};

/** The write app (#224, story 5): the second GitHub app, which Fix PRs go through. */
const WRITE_WORDS: AppWords = {
  app: WRITE_APP,
  section: "write",
  asking: "Asking Warden's server about the write app…",
  notSetUp: "Fix PRs aren't set up on this Warden.",
  adminDoes: "An Admin grants write access.",
  onlyAdmin: "Only an Admin grants write access to the Team.",
  install: "Install the write app",
  noInstallation: "GitHub didn't say which installation. Install the write app again.",
  through: (id, team) =>
    `GitHub installed the write app. Last step: sign in with GitHub so Warden can check you manage installation ${id}, and grant ${team} write access through it.`,
};

/** The write app's words while the Team has a write grant: a 503 means this Warden lost its settings (#1585). */
const WRITE_WORDS_GRANTED: AppWords = {
  ...WRITE_WORDS,
  notSetUp:
    "This Warden has lost its write app settings, so write access can't be granted to another account. Whoever runs this Warden adds them again, with the steps below.",
};

/** `call`, run at most once however often it's called. */
function useOnce(call: () => void): () => void {
  const called = useRef(false);
  return useCallback(() => {
    if (called.current) return;
    called.current = true;
    call();
  }, [call]);
}

export function SetupPage(props: PageProps) {
  // Each app's 403 says the same thing, that the Role changed since /api/me answered, so the app sections share one
  // ask for the Role (#325), and the agent hook's settings join it. Scan now's 403, and a hook rotation's or tier
  // change's, are later clicks, so the repo list and the hook's changes keep the shell's own refreshMe.
  const roleChanged = useOnce(props.refreshMe);
  // Opened at a section's anchor (`#setup-repos` from Findings' "Scan now" link, #342; `#setup-catalogues` from the
  // Overview's Setup pointer; any other section's, #423), its heading comes into view once every section that asks has
  // answered: one still waiting above it would push it away when its answer shows. It then takes focus (#1330).
  const [answered, setAnswered] = useState<ReadonlySet<AskingSection>>(() => new Set());
  const onAnswered = useCallback<OnAnswered>(
    (section) => setAnswered((old) => (old.has(section) ? old : new Set(old).add(section))),
    [],
  );
  const asking = props.me.role === "admin" ? ASKING_FOR_AN_ADMIN : ASKING_FOR_ANYONE;
  useLandOnAnchor(
    asking.every((section) => answered.has(section)),
    findLandingHeading,
    focusLandingHeading,
  );
  const sectionProps = { ...props, onAnswered };
  const githubHeading = useRef<HTMLHeadingElement>(null);
  const writeHeading = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h1>Setup</h1>
      <section className="setup-section" aria-labelledby={GITHUB_ANCHOR}>
        <h2 id={GITHUB_ANCHOR} ref={githubHeading} tabIndex={-1}>
          GitHub
        </h2>
        <GitHubSection {...sectionProps} refreshMe={roleChanged} heading={githubHeading} />
      </section>
      <section className="setup-section" aria-labelledby={WRITE_ANCHOR}>
        <h2 id={WRITE_ANCHOR} ref={writeHeading} tabIndex={-1}>
          Grant write access
        </h2>
        <WriteSection {...sectionProps} refreshMe={roleChanged} heading={writeHeading} />
      </section>
      <section className="setup-section" aria-labelledby={REPOS_ANCHOR}>
        <h2 id={REPOS_ANCHOR} tabIndex={-1}>
          Repos
        </h2>
        <RepoList {...sectionProps} />
      </section>
      <section className="setup-section" aria-labelledby={CATALOGUES_ANCHOR}>
        <h2 id={CATALOGUES_ANCHOR} tabIndex={-1}>
          Catalogues
        </h2>
        <CatalogueSection {...sectionProps} />
      </section>
      <section className="setup-section" aria-labelledby={HOOK_ANCHOR}>
        <h2 id={HOOK_ANCHOR} tabIndex={-1}>
          Agent hook
        </h2>
        <HookSection {...sectionProps} roleChanged={roleChanged} />
      </section>
      <section className="setup-section" aria-labelledby={LAPTOP_PROFILES_ANCHOR}>
        <h2 id={LAPTOP_PROFILES_ANCHOR} tabIndex={-1}>
          Laptop profiles
        </h2>
        <LaptopProfilesSection {...sectionProps} roleChanged={roleChanged} />
      </section>
      {/* Last, an Admin's only (#1725): the Team's settings end with deleting it. */}
      <DeleteTeamSection {...props} refreshMe={roleChanged} />
    </>
  );
}

type AppProps = PageProps & {
  words: AppWords;
  /** The heading the app's Retry sits under, out of the Tab order: focus goes there when nothing takes Retry's place. */
  heading: RefObject<HTMLHeadingElement | null>;
};

/** An app's how-to for an Admin, under the install link: told whether it opens by itself. */
type HowTo = (props: { startsOpen: boolean }) => ReactNode;

/**
 * What's known of what the Team holds of an app (the read app's linked installations, or the write app's write grants):
 * "some" with one or more, "none" with none, "loading" while that's still asked (#1538), or "unknown" when the ask was
 * refused (#1577).
 */
type TeamHolds = "some" | "none" | "loading" | "unknown";

/** An app's section on Setup: its words, and its how-to when it has one. */
type AppSectionProps = AppProps & {
  HowTo?: HowTo;
  onAnswered: OnAnswered;
  /**
   * What's known of what the Team holds of the app (linked installations, or write grants); "none" when omitted. With
   * one, the app's 503 means this Warden lost its settings: `words` say so, and the how-to stays closed until opened
   * (#1538, #1585). Until it's known, a 503 shows the asking line, so its line and the how-to don't change under the
   * reader. When the ask was refused, a 503 shows no line and the how-to stays closed: Warden can't say which line is
   * true (#1577).
   */
  teamHolds?: TeamHolds;
};

/** An Admin's install link, and the app's how-to when it has one; a Lead or a Member reads who does this instead. */
function AppSection(props: AppSectionProps) {
  return props.me.role === "admin" ? (
    <InstallLink {...props} />
  ) : (
    <p className="muted">{props.words.adminDoes}</p>
  );
}

/**
 * The app's settings, asked for only by an Admin: a Lead or a Member never calls the app's settings route. Like every
 * Setup read, it's asked only once /api/me confirms the Team the page was opened in (`useTeamRead`, #820).
 *
 * Its Retry keeps focus as every card's does (`useRetryFocus`, #1029): once an answer takes Retry's place, focus goes
 * to the control that replaced it, which takes `takesRetrysPlace` as its ref: the install link, or "Sign in with GitHub".
 * An answer that shows only a line puts nothing in Retry's place, so focus goes to `heading` (#1041).
 */
function useGitHubApp({ getToken, me, onSessionEnded, refreshMe, words, heading }: AppProps) {
  const { app: wardenApp } = words;
  const read = useCallback(
    (confirmed: GetToken) => fetchGitHubApp(confirmed, wardenApp),
    [wardenApp],
  );
  const app = useTeamRead(read, { getToken, me, onSessionEnded });
  // A 403: the person's Role changed since /api/me answered, so the shell asks again, once the page has rendered.
  const notAdmin = app.result !== "loading" && app.result.kind === "not-admin";
  useEffect(() => {
    if (notAdmin) refreshMe();
  }, [notAdmin, refreshMe]);
  // The ask Retry is pressed for: a new Team's is a new ask, whose answer moves no focus.
  const asked = useMemo(() => ({ read, team: me.team }), [read, me.team]);
  const replacedBy = useRef<HTMLElement>(null);
  const takesRetrysPlace = useCallback((control: HTMLElement | null) => {
    replacedBy.current = control;
  }, []);
  const replacedOrHeading = useRefToFirstShown(replacedBy, heading);
  const retry = useRetryFocus(asked, app.result, app.refresh, replacedOrHeading);
  return { result: app.result, retry, takesRetrysPlace };
}

type GitHubApp = ReturnType<typeof useGitHubApp>;

/** What the app's answer shows in place of the install link or the sign-in button: waiting, and each refusal. */
function AppNotReady({
  result,
  retry,
  words,
}: Pick<GitHubApp, "result" | "retry"> & { words: AppWords }) {
  if (result === "loading") return <p className="muted">{words.asking}</p>;
  if (result.kind === "not-set-up") return <p className="muted">{words.notSetUp}</p>;
  if (result.kind === "not-admin") return <p className="muted">{words.adminDoes}</p>;
  return (
    <>
      <CallRefused result={result} retry={retry} />
      <TeamRefused result={result} />
    </>
  );
}

function InstallLink({ HowTo, onAnswered, teamHolds = "none", ...props }: AppSectionProps) {
  const { result, retry, takesRetrysPlace } = useGitHubApp(props);
  const answered = result === "loading" ? null : result;
  useReportAnswered(answered !== null, props.words.section, onAnswered);
  // A 503 shows by what's known of what the Team holds of the app, worked out here once; null for any other answer.
  const notSetUp = answered?.kind === "not-set-up" ? teamHolds : null;
  return (
    <>
      {answered?.kind === "app" ? (
        <p className="setup-link">
          <a ref={takesRetrysPlace} href={installUrl(answered.app.slug)}>
            {props.words.install}
          </a>
        </p>
      ) : notSetUp === "unknown" ? null : (
        <AppNotReady
          result={notSetUp === "loading" ? "loading" : result}
          retry={retry}
          words={props.words}
        />
      )}
      {HowTo !== undefined && <HowTo startsOpen={notSetUp === "none"} />}
    </>
  );
}

/**
 * An app's how-to disclosure: its three numbered steps under `summary`. It opens by itself once `startsOpen` (on a
 * Warden with no settings for the app, and no linked installation of it), is closed otherwise, and stays as the person
 * leaves it until they leave the page.
 */
function HowToSteps({
  summary,
  startsOpen,
  children,
}: {
  summary: string;
  startsOpen: boolean;
  children: ReactNode;
}) {
  // null until the person (or the 503 opening it) toggles it.
  const [open, setOpen] = useState<boolean | null>(null);
  // Both apps' steps have the same headings, so the list is named by its summary for a screen reader to tell them apart.
  const summaryId = useId();
  return (
    <HowToDisclosure
      summary={summary}
      summaryId={summaryId}
      open={open ?? startsOpen}
      onToggle={setOpen}
    >
      <ol aria-labelledby={summaryId}>{children}</ol>
    </HowToDisclosure>
  );
}

/**
 * Step 1 of an app's how-to: register `app` on GitHub with this page's own URLs, so a preview's how-to names the
 * preview's, then make its keys. `register` ends the opening line, `webhooks` says why there are none, and `children`
 * are the app's permissions.
 */
function RegisterStep({
  app,
  register,
  webhooks,
  children,
}: {
  app: WardenApp;
  register: string;
  webhooks: string;
  children: ReactNode;
}) {
  const origin = location.origin;
  return (
    <li>
      <h3>Register the app on GitHub</h3>
      <p>In GitHub, open Settings, Developer settings, GitHub Apps, New GitHub App{register}</p>
      <ul>
        <li>
          Homepage URL: <code>{origin}</code>
        </li>
        <li>
          Callback URL: <code>{`${origin}${app.callbackPath}`}</code>
        </li>
        <li>
          Setup URL: <code>{`${origin}${app.setupPath}`}</code>
        </li>
        <li>
          Leave "Request user authorization (OAuth) during installation" cleared, so GitHub sends
          you to the Setup URL after an install.
        </li>
        <li>Webhook: clear "Active". {webhooks}</li>
      </ul>
      {children}
      <p>
        Then generate a client secret and a private key (GitHub downloads the key as a{" "}
        <code>.pem</code>).
      </p>
    </li>
  );
}

/**
 * Step 2 of an app's how-to: the three settings Warden's server reads for the app (`<prefix>_CLIENT_ID` and so on),
 * where each comes from, and how the server picks them up. `section` is the docs/connecting-github.md section that
 * names each one.
 */
function KeysStep({
  prefix,
  section,
}: {
  prefix: "GITHUB_APP" | "GITHUB_WRITE_APP";
  section: string;
}) {
  return (
    <li>
      <h3>Give Warden the keys</h3>
      <p>
        Warden's server reads <code>{`${prefix}_CLIENT_ID`}</code>,{" "}
        <code>{`${prefix}_CLIENT_SECRET`}</code> and <code>{`${prefix}_PRIVATE_KEY`}</code> (the{" "}
        <code>.pem</code> as downloaded), all three or none. Locally they come from the keyring
        through <code>.envrc</code>. On Cloud Run they come from Secret Manager, with the client id
        as the repository variable <code>{`WARDEN_${prefix}_CLIENT_ID`}</code>. The "{section}"
        section of <code>docs/connecting-github.md</code> names each one. The server reads them when
        it starts: restart it locally, or run a release on Cloud Run.
      </p>
    </li>
  );
}

/**
 * The read-only app's how-to (#407): register it on GitHub, give Warden its keys, then install and link it, as the
 * write app's. Its permissions are the ones Guard's link check holds an installation to (`READ_ONLY` in the server's
 * Guard routes).
 */
function ReadAppHowTo({ startsOpen }: { startsOpen: boolean }) {
  return (
    <HowToSteps summary="How to set up the read-only app" startsOpen={startsOpen}>
      <RegisterStep app={READ_APP} register=":" webhooks="Warden takes no webhooks.">
        <p>Repository permissions, these two and nothing else:</p>
        <ul>
          <li>
            <strong>Contents: Read-only</strong>, to read each repo's files for a Scan.
          </li>
          <li>
            <strong>Metadata: Read-only</strong>, to list the repos you can read in the
            installation; GitHub requires it for every app.
          </li>
        </ul>
        <p>
          No account or organization permissions. Warden refuses to link an installation that holds
          any other permission, or Read and write on either.
        </p>
      </RegisterStep>
      <KeysStep prefix="GITHUB_APP" section="Setting up the read-only app" />
      <li>
        <h3>Install and link it</h3>
        <p>
          Choose "{READ_WORDS.install}" above, and install it on the account or organization, for
          all repos or the ones Warden should scan. GitHub sends you to the Connect GitHub page.
          Choose "{SIGN_IN}" there. Setup then lists the repos under Repos.
        </p>
      </li>
    </HowToSteps>
  );
}

/**
 * The write app's how-to (#224, story 16): register it on GitHub, give Warden its keys, then install and link it.
 */
function WriteAppHowTo({ startsOpen }: { startsOpen: boolean }) {
  return (
    <HowToSteps summary="How to set up the write app" startsOpen={startsOpen}>
      <RegisterStep
        app={WRITE_APP}
        register=". Register it as a second app, apart from the read-only one:"
        webhooks="The write app has no webhooks."
      >
        <p>Repository permissions, these three and nothing else:</p>
        <ul>
          <li>
            <strong>Contents: Read and write</strong>, to make the Fix PR's branch and commit its
            edit.
          </li>
          <li>
            <strong>Pull requests: Read and write</strong>, to open the Fix PR and find one already
            open.
          </li>
          <li>
            <strong>Metadata: Read-only</strong>, which GitHub requires for every app.
          </li>
        </ul>
        <p>
          No account or organization permissions, and no Workflows. A Fix PR only edits{" "}
          <code>.claude/settings.json</code> or a <code>.mcp.json</code> file, never{" "}
          <code>.github/workflows/</code>. Warden refuses to link an installation that holds any
          other permission, or lacks one of these three.
        </p>
      </RegisterStep>
      <KeysStep prefix="GITHUB_WRITE_APP" section="Granting write access" />
      <li>
        <h3>Install and link it</h3>
        <p>
          Choose "{WRITE_WORDS.install}" above, and install it on the account or organization whose
          repos should get Fix PRs. GitHub sends you to the Grant write access page. Choose "
          {SIGN_IN}" there. Setup then lists the grant under this section.
        </p>
      </li>
    </HowToSteps>
  );
}

/**
 * Setup's GitHub section. With a linked read-only installation it leads with it, for every Role as the write grants
 * show (#413), then the next step, then the install link or who installs it (#969). With none, the install link comes
 * first, and the installations' waiting line or refusal stays under it (and under an Admin's how-to); none linked shows
 * no line, as the Repos section already says when no repos are linked. Each part keeps its place in the tree, so the
 * install link and its how-to aren't asked again when the answer moves the linked lines above them. With one linked,
 * the read app's 503 says this Warden lost its settings, and its how-to doesn't open by itself (#1538). While the
 * installations' read is refused, the 503 claims neither, and the how-to stays closed (#1577).
 */
function GitHubSection(props: SectionProps & Pick<AppProps, "heading">) {
  const installations = useSectionRead(fetchInstallations, "installations", props);
  const { lines: linked, teamHolds } = heldIn(installations.result, linkedOf);
  return (
    <>
      {linked.length > 0 && (
        <>
          {linked.map(({ installation_id, linked_at }) => (
            <p key={installation_id}>
              <strong>GitHub is linked</strong>: installation {installation_id}, since{" "}
              {dayAndTimeWords(linked_at)}.
            </p>
          ))}
          <p className="setup-line">
            Warden scans the linked repos (see Repos below). What it finds shows on{" "}
            <a href="/findings">Findings</a>.
          </p>
        </>
      )}
      <AppSection
        {...props}
        words={linked.length > 0 ? READ_WORDS_LINKED : READ_WORDS}
        HowTo={ReadAppHowTo}
        teamHolds={teamHolds}
      />
      {linked.length === 0 && (
        <ReadNotReady call={installations} loading="Loading the Team's GitHub link…" />
      )}
    </>
  );
}

/**
 * A Team's read (`result`): the lines `linesOf` picks from its answer (none while loading or refused), and what that
 * says the Team holds. Both the read app's linked installations and the write app's write grants are read this way.
 */
function heldIn<R extends { kind: string }, Line>(
  result: R | "loading",
  linesOf: (result: R) => Line[] | undefined,
): { lines: Line[]; teamHolds: TeamHolds } {
  if (result === "loading") return { lines: [], teamHolds: "loading" };
  const lines = linesOf(result);
  if (lines === undefined) return { lines: [], teamHolds: "unknown" };
  return { lines, teamHolds: lines.length > 0 ? "some" : "none" };
}

/** The linked installations of the installations' read, or undefined when it was refused. */
const linkedOf = (result: InstallationsResult): ReadInstallationBody[] | undefined =>
  result.kind === "installations" ? result.installations : undefined;

/**
 * Setup's Grant write access section: the write app's install link (or who grants it), then the Team's write grants.
 * The grants are read once for both: as the GitHub section's linked installations do (#1577), they say what the write
 * app's 503 means. With a grant it says this Warden lost the write app's settings, and the how-to stays closed; while
 * the grants are read it asks; while their read is refused it shows no line, and the how-to stays closed (#1585).
 */
function WriteSection(props: SectionProps & Pick<AppProps, "heading">) {
  const grants = useSectionRead(fetchWriteGrants, "grants", props);
  const { teamHolds } = heldIn(grants.result, grantsOf);
  return (
    <>
      <AppSection
        {...props}
        words={teamHolds === "some" ? WRITE_WORDS_GRANTED : WRITE_WORDS}
        HowTo={WriteAppHowTo}
        teamHolds={teamHolds}
      />
      <WriteGrantList call={grants} />
    </>
  );
}

/** The write grants of the write grants' read, or undefined when it was refused. */
const grantsOf = (result: WriteGrantsResult): WriteGrantBody[] | undefined =>
  result.kind === "grants" ? result.grants : undefined;

/** The Team's write grants (`call`), shown to every Role; who granted each (a Clerk user id) isn't shown. */
function WriteGrantList({ call }: { call: WardenCall<WriteGrantsResult> }) {
  return (
    <InstallationLines
      call={call}
      loading="Loading the Team's write access…"
      empty="No write access granted."
      linesOf={grantsOf}
      words={(grant) =>
        `Write access granted: installation ${grant.installation_id}, ${dayAndTimeWords(grant.granted_at)}`
      }
    />
  );
}

/**
 * `read`, asked in the Team Setup was opened in (`useTeamRead`); `section` tells Setup once it has answered.
 */
function useSectionRead<R extends { kind: string }>(
  read: (getToken: GetToken) => Promise<R>,
  section: AskingSection,
  { getToken, me, onSessionEnded, onAnswered }: SectionProps,
): WardenCall<R | Refused> {
  const call = useTeamRead(read, { getToken, me, onSessionEnded });
  useReportAnswered(call.result !== "loading", section, onAnswered);
  return call;
}

/** A Team's read (`call`) before its lines: `loading` until it answers, then the refusals every call shows, else nothing. */
function ReadNotReady({
  call,
  loading,
}: {
  call: Pick<WardenCall<{ kind: string }>, "result" | "retry">;
  loading: string;
}) {
  if (call.result === "loading") return <p className="muted">{loading}</p>;
  return (
    <>
      <CallRefused result={call.result} onRetry={call.retry} />
      <TeamRefused result={call.result} />
    </>
  );
}

/**
 * One line per installation in a Team's read (`call`), in `words`, for every Role: what `ReadNotReady` shows until
 * it has lines, or `empty` (when given, else nothing) for none. `linesOf` picks the installations out of an answer, or
 * undefined for a refusal.
 */
function InstallationLines<R extends { kind: string }, Line extends { installation_id: number }>({
  call,
  loading,
  empty,
  linesOf,
  words,
}: {
  call: WardenCall<R | Refused>;
  loading: string;
  empty?: string;
  linesOf: (result: R | Refused) => Line[] | undefined;
  words: (line: Line) => string;
}) {
  const lines = call.result === "loading" ? undefined : linesOf(call.result);
  if (lines === undefined) return <ReadNotReady call={call} loading={loading} />;
  if (lines.length === 0) return empty === undefined ? null : <p className="muted">{empty}</p>;
  return (
    <>
      {lines.map((line) => (
        <p key={line.installation_id}>{words(line)}</p>
      ))}
    </>
  );
}

/** The list with `scan` as the last Scan of each repo it names: what a 202 started, before the list is read again. */
function withScan(list: ReposRead | "loading", scan: ScanBody): ReposRead | "loading" {
  if (list === "loading" || list.kind !== "repos") return list;
  const named = new Set(scan.assets.map(assetKey));
  return {
    ...list,
    repos: list.repos.map((repo) =>
      named.has(assetKey(repo.asset)) ? { ...repo, last_scan: scan } : repo,
    ),
  };
}

function RepoList({
  getToken,
  me,
  onSessionEnded,
  refreshMe,
  refreshStart,
  onAnswered,
}: SectionProps) {
  // The list, read again while a Scan in it is under way, and the Scan the panel shows (`useScanShown`). A Scan that
  // ends may move an Admin's first-day path on (spec #1275), so the shell reads its start again.
  const { list, repos, listed, underWay, shown } = useScanShown(
    { getToken, me, onSessionEnded },
    { onEnded: refreshStart },
  );
  const { refresh } = list;
  const [starting, setStarting] = useState(false);
  // Set at the click itself, before React renders the busy button: one start per click. Busy, and waiting while a Scan
  // is under way, are `aria-disabled`, not `disabled`, so focus stays on Scan now (a browser drops it from a disabled
  // button to <body>, #695).
  const startRuns = useRef(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // A 403 whose lowered Role then takes Scan now away moves its focus to the refusal line (#740); each press forgets an
  // earlier 403 the Role outlived.
  const {
    buttonRef,
    lineRef: refusalRef,
    noteHeld,
    forget,
  } = useFocusLineWhenButtonGoes(startsScans(me.role));

  useReportAnswered(list.result !== "loading", "repos", onAnswered);

  async function scanNow(shown: ListedRepoBody[]) {
    if (startRuns.current || underWay) return;
    startRuns.current = true;
    forget();
    setStarting(true);
    setRefusal(null);
    const result = await scanReposInTeam(
      getToken,
      me.team,
      shown.slice(0, MAX_SCAN_ASSETS).map((repo) => repo.asset),
    );
    startRuns.current = false;
    setStarting(false);
    switch (result.kind) {
      // The started repos read the new Scan at once, so the button waits until a list read shows none under way.
      case "started":
        repos.setResult((old) => withScan(old, result.scan));
        return refresh();
      case "refused":
        setRefusal(result.words);
        if (result.listChanged) refresh();
        return;
      case "forbidden":
        setRefusal(NOT_A_LEAD);
        noteHeld();
        return refreshMe();
      case "team-not-opened":
        return setRefusal(TEAM_NOT_OPENED);
      case "too-many-attempts":
        return setRefusal(tooManyTries(result.retryAfter));
      // The Team check's 429 counts sign-ins, as a Catalogue switch's does.
      case "too-many-sign-ins":
        return setRefusal(tryAgainIn(result.retryAfter));
      case "not-answering":
        return setRefusal(NOT_ANSWERING);
      case "session-ended":
        return onSessionEnded();
    }
  }

  if (list.result === "loading") return <p className="muted">Loading the Team's repos…</p>;
  if (listed === null) {
    return (
      <>
        <CallRefused result={list.result} onRetry={list.retry} />
        <TeamRefused result={list.result} />
      </>
    );
  }
  if (listed.repos.length === 0) return <p className="muted">No repos linked yet.</p>;
  return (
    <>
      {startsScans(me.role) && (
        <div className="scan-now">
          <button
            ref={buttonRef}
            type="button"
            className="primary"
            aria-disabled={starting || underWay ? "true" : undefined}
            aria-busy={starting}
            onClick={() => void scanNow(listed.repos)}
          >
            Scan now
          </button>
        </div>
      )}
      {refusal !== null && (
        // Takes focus after a 403 takes Scan now away, but stays out of the Tab order.
        <p ref={refusalRef} className="notice" role="alert" tabIndex={-1}>
          {refusal}
        </p>
      )}
      {/* Rendered with no Scan too, as its empty status region, so the press's "Starting the Scan…" is announced. */}
      {startsScans(me.role) && <ScanProgressPanel scan={shown} />}
      <ul className="repo-list">
        {listed.repos.map((repo) => (
          <li key={repo.asset.ref}>
            <span className="repo-ref">{repo.asset.ref}</span>
            <span className="repo-scan muted">{lastScanWords(repo.last_scan, me.role)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

const ONLY_ADMIN_SWITCHES = "Only an Admin turns a Catalogue on or off.";

/** A Catalogue's state in words, never colour alone: on, with the Controls Vouch checks in its order, or off. */
function catalogueStateWords({ on, controls }: TeamCatalogue): string {
  if (!on) return "Off.";
  if (controls.length === 0) return "On: Vouch checks no Controls.";
  const refs = controls.map((control) => control.ref).join(", ");
  return `On: Vouch checks ${controls.length} ${controls.length === 1 ? "Control" : "Controls"}: ${refs}.`;
}

/** The list with `catalogue` in place of the one with its id: what a switch answered, shown at once. */
function withCatalogue(
  list: CataloguesResult | "loading",
  catalogue: TeamCatalogue,
): CataloguesResult | "loading" {
  if (list === "loading" || list.kind !== "catalogues") return list;
  return {
    ...list,
    catalogues: list.catalogues.map((old) => (old.id === catalogue.id ? catalogue : old)),
  };
}

/**
 * Setup's Catalogues (spec #341, slice 5): every Catalogue Warden has, whether it's on for the Team, its credit and
 * licence. Everyone in the Team sees it; only an Admin turns one on or off.
 */
function CatalogueSection({ onAnswered, ...props }: SectionProps) {
  const { getToken, me, onSessionEnded } = props;
  const list = useTeamRead(fetchCatalogues, { getToken, me, onSessionEnded });
  const { refresh, setResult } = list;
  // A switch a Team switch dropped (its page gone before the answer) that changed the Team shown now reads the
  // Catalogues again, whether this page sent it or one the switch replaced.
  const { team } = me;
  useEffect(
    () =>
      watchCatalogues((changedIn) => {
        if (changedIn === team) refresh();
      }),
    [team, refresh],
  );
  const showSwitched = useCallback(
    (catalogue: TeamCatalogue) => setResult((old) => withCatalogue(old, catalogue)),
    [setResult],
  );
  useReportAnswered(list.result !== "loading", "catalogues", onAnswered);

  if (list.result === "loading") {
    return <p className="muted">Loading the Team's Catalogues…</p>;
  }
  if (list.result.kind !== "catalogues") {
    return (
      <>
        <CallRefused result={list.result} onRetry={list.retry} />
        <TeamRefused result={list.result} />
      </>
    );
  }
  if (list.result.catalogues.length === 0) {
    return <p className="muted">No Catalogues on this Warden.</p>;
  }
  return (
    <ul className="catalogue-list">
      {list.result.catalogues.map((catalogue) => (
        <CatalogueEntry
          key={catalogue.id}
          {...props}
          catalogue={catalogue}
          onSwitched={showSwitched}
          readAgain={refresh}
        />
      ))}
    </ul>
  );
}

type CatalogueEntryProps = PageProps & {
  catalogue: TeamCatalogue;
  onSwitched: (catalogue: TeamCatalogue) => void;
  /** Reads the list again, keeping it on screen until the answer. */
  readAgain: () => void;
};

/** One Catalogue: its name and date, its state, when it was last set, an Admin's switch, and its credit and licence. */
function CatalogueEntry({
  catalogue,
  onSwitched,
  readAgain,
  getToken,
  me,
  onSessionEnded,
  refreshMe,
}: CatalogueEntryProps) {
  const [switching, setSwitching] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  /**
   * The switch under way, by an object of its own, set at the click so a second click sends nothing. The page leaving
   * forgets it (a Team switch unmounts Setup), so its answer never shows on another Team's Setup. The button's busy is
   * `aria-disabled`, not `disabled`, so focus stays on it (a browser drops it from a disabled button to <body>, #695).
   */
  const switchCall = useRef<object | null>(null);
  useEffect(
    () => () => {
      switchCall.current = null;
    },
    [],
  );
  // As Scan now's: a 403's lowered Role takes the switch away, and its focus goes to the refusal line (#740).
  const {
    buttonRef,
    lineRef: refusalRef,
    noteHeld,
    forget,
  } = useFocusLineWhenButtonGoes(me.role === "admin");

  async function turn(on: boolean) {
    if (switchCall.current !== null) return;
    const call = {};
    switchCall.current = call;
    forget();
    const sentIn = me.team;
    setSwitching(true);
    setRefusal(null);
    const result = await switchCatalogueInTeam(getToken, sentIn, catalogue.id, on);
    // The page that sent it is gone: the Setup shown now for the Team it was sent in reads its Catalogues again, and
    // the shell's /api/me (safe after the page has gone) is read again as below.
    if (switchCall.current !== call) {
      if (result.kind === "switched") cataloguesChanged(sentIn);
      if (result.kind === "switched" || result.kind === "forbidden") refreshMe();
      return;
    }
    switchCall.current = null;
    setSwitching(false);
    switch (result.kind) {
      // Turning a Catalogue on or off can change the Team's Level (#374), which the shell reads from /api/me. The list
      // is read again too, so a newer ask drops an older read a dropped switch started (as Scan now's `started` does).
      case "switched":
        onSwitched(result.catalogue);
        readAgain();
        return refreshMe();
      case "forbidden":
        setRefusal(ONLY_ADMIN_SWITCHES);
        noteHeld();
        return refreshMe();
      case "refused":
        return setRefusal(result.words);
      case "team-not-opened":
        return setRefusal(TEAM_NOT_OPENED);
      case "too-many-attempts":
      case "too-many-sign-ins":
        return setRefusal(tryAgainIn(result.retryAfter));
      case "not-answering":
        return setRefusal(NOT_ANSWERING);
      case "session-ended":
        return onSessionEnded();
    }
  }

  return (
    <li className="catalogue">
      <p className="catalogue-name">
        {catalogue.name}, published {calendarDayWords(catalogue.date)}
      </p>
      <p>{catalogueStateWords(catalogue)}</p>
      {catalogue.set_at !== null && (
        <p className="muted">
          {catalogue.on ? "Turned on" : "Turned off"} {dayAndTimeWords(catalogue.set_at)}
        </p>
      )}
      {me.role === "admin" ? (
        <div className="catalogue-switch">
          <button
            ref={buttonRef}
            type="button"
            className={catalogue.on ? "secondary" : "primary"}
            aria-disabled={switching ? "true" : undefined}
            aria-busy={switching}
            onClick={() => void turn(!catalogue.on)}
          >
            {catalogue.on ? "Turn off" : "Turn on"}
          </button>
        </div>
      ) : (
        <p className="muted">An Admin turns a Catalogue on or off.</p>
      )}
      {refusal !== null && (
        // Takes focus after a 403 takes the switch away, but stays out of the Tab order.
        <p ref={refusalRef} className="notice" role="alert" tabIndex={-1}>
          {refusal}
        </p>
      )}
      <p className="muted">{catalogue.credit}</p>
      <p className="muted catalogue-licence">
        Licence:{" "}
        <a href={catalogue.licence_url} target="_blank" rel="noreferrer">
          {catalogue.licence}
        </a>
      </p>
    </li>
  );
}

/** `/setup/github`: the read app's Setup URL on GitHub, which names the installation just made in `installation_id`. */
export function GitHubSetupPage(props: PageProps) {
  return <ConnectPage {...props} words={READ_WORDS} />;
}

/** `/setup/github/write`: the write app's Setup URL on GitHub (#224, story 5), as `/setup/github` is the read app's. */
export function WriteAppSetupPage(props: PageProps) {
  return <ConnectPage {...props} words={WRITE_WORDS} />;
}

function ConnectPage(props: Omit<AppProps, "heading">) {
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h1 className="connect-heading" ref={heading} tabIndex={-1}>
        {props.words.app.heading}
      </h1>
      {props.me.role === "admin" ? (
        <LinkInstallation {...props} heading={heading} />
      ) : (
        <p className="muted">{props.words.onlyAdmin}</p>
      )}
    </>
  );
}

function LinkInstallation(props: AppProps) {
  const { words } = props;
  const { organization } = useOrganization();
  const { result, retry, takesRetrysPlace } = useGitHubApp(props);
  const [installationId] = useState(() =>
    installationIdFrom(new URLSearchParams(location.search).get("installation_id")),
  );
  const [leaving, setLeaving] = useState(false);
  // Set at the click itself, before React renders the busy button: one sign-in per click. Busy is `aria-disabled`, not
  // `disabled`, so focus stays on the button until the page leaves (a browser drops it from a disabled one, #695).
  const leavingNow = useRef(false);
  const [cantStart, setCantStart] = useState(false);
  const teamName = organization?.id === props.me.team ? organization.name : "your Team";
  const giveButtonBack = useCallback(() => {
    leavingNow.current = false;
    setLeaving(false);
  }, []);

  // Back from GitHub can restore this page from the browser's back/forward cache, still busy from the press that left:
  // a `pageshow` from that cache gives the button back (#741).
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) giveButtonBack();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [giveButtonBack]);
  const ready = result !== "loading" && result.kind === "app" ? result.app : null;

  // Keeping the attempt needs this tab's `sessionStorage`, and its challenge needs `crypto.subtle`, which a browser
  // gives only over https (or on localhost): without either, the button comes back with a line saying why.
  async function signIn(clientId: string, id: number) {
    if (leavingNow.current) return;
    leavingNow.current = true;
    setLeaving(true);
    setCantStart(false);
    let url: string;
    try {
      url = await startSignIn(clientId, id, words.app);
    } catch {
      giveButtonBack();
      setCantStart(true);
      return;
    }
    goTo(url);
  }

  if (installationId === undefined) {
    return (
      <>
        <p className="notice" role="alert">
          {words.noInstallation}
        </p>
        {ready !== null ? (
          <p className="setup-link">
            <a ref={takesRetrysPlace} href={installUrl(ready.slug)}>
              {words.install}
            </a>
          </p>
        ) : (
          <AppNotReady result={result} retry={retry} words={words} />
        )}
      </>
    );
  }
  // "Last step: sign in" shows only with the button it points to: while the app call waits or is refused, only
  // `AppNotReady`'s line shows (#986).
  if (ready === null) return <AppNotReady result={result} retry={retry} words={words} />;
  return (
    <>
      <p>{words.through(installationId, teamName)}</p>
      {cantStart && (
        <p className="notice" role="alert">
          {CANT_START}
        </p>
      )}
      <button
        ref={takesRetrysPlace}
        type="button"
        className="primary"
        aria-disabled={leaving ? "true" : undefined}
        aria-busy={leaving}
        onClick={() => void signIn(ready.client_id, installationId)}
      >
        {SIGN_IN}
      </button>
    </>
  );
}
