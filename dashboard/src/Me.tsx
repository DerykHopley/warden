// The Me page (People spec #561, stories 5 to 8): the person's own first day in their Team, a numbered path for every
// Role (spec #1275: an Admin's, #1358; a Member's and a Lead's, #1378; FirstDayPath.tsx), over the Team's first-day
// start as the shell read it (`firstDayStart`); the place they look at is never saved. A Member's and a Lead's step 2
// holds the link step, which ties their laptop user name to their pseudonym (or the Connect step, with a Laptop
// profile), and what Warden collects about them, at the Team's Privacy tier. They hide the path, and bring it back.
// Once a path is done, a You're set up card under its step card says what's next (#1391). Once an Admin's path is done
// or hidden, their started modules (Your modules) show under it, or under Show your first day again.
// Then Your sessions: their own Agent sessions, each Finding on them opening the detail card. It never names another
// person. Each read and write is sent only once /api/me confirms the Team the page was opened in, with the token that
// answer was asked with (#603).
import {
  MY_SESSIONS_LIMIT,
  type Finding,
  type FirstDayBody,
  type FirstDayStartBody,
  type MeSession,
  type OverviewBody,
  type PseudonymLinkBody,
  type SessionOutcome,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { NOT_ANSWERING, sentence, type GetToken, type Refused, type TeamRefusal } from "./api.ts";
import { NOT_ENDED, notJudged, timeOrNone } from "./agent-session.ts";
import type { PageProps } from "./App.tsx";
import { useBoundedWait } from "./bounded-wait.ts";
import { sayRefused } from "./change-refused.ts";
import { DeleteAccountSection } from "./Deletion.tsx";
import { dayAndTimeWords, dayWords } from "./date-words.ts";
import { FINDING_GONE } from "./decisions.ts";
import { fetchTeamDevices } from "./devices.ts";
import { usePanelFindingFocus } from "./finding-focus.ts";
import { firstDayPath } from "./first-day-path.ts";
import { FirstDayPath } from "./FirstDayPath.tsx";
import { GuardLocalCommands } from "./GuardLocalCommands.tsx";
import { checkedLine, fetchCoverage, shortId, type CoverageResult } from "./findings.ts";
import { HowToDisclosure } from "./HowToDisclosure.tsx";
import { useLandOnAnchor } from "./land-on-anchor.ts";
import { fetchLaptopProfiles } from "./laptop-profiles.ts";
import {
  CONNECT_LAPTOP_ANCHOR,
  claimPseudonym,
  fetchFirstDay,
  fetchMyLaptopProfile,
  fetchMySessions,
  fetchPseudonymLink,
  setFirstDayDismissed,
  setFirstDayFact,
  type MySessionsResult,
} from "./me.ts";
import { fetchOverview } from "./overview.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import { askInTeam, writeInTeam } from "./products.ts";
import { ScanProgressPanel } from "./ScanProgressPanel.tsx";
import { scanUnderWay, useScanShown } from "./scan-shown.ts";
import { SeverityPill } from "./SeverityPill.tsx";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";
import {
  modulesStart,
  readModulesStart,
  yourModules,
  type OwnLaptop,
  type TeamStart,
} from "./your-modules.ts";
import { YourModules } from "./YourModules.tsx";

/** A hide or a show the server didn't take. */
const NOT_SAVED = "Warden couldn't save that. Try again.";

/** How the link step names its help: the disclosure's summary, and the 400's line that points to it. */
const FIND_IT = "How do I find it?";

/** The link step's 400: the server couldn't make a pseudonym from what was typed. The help opens under it. */
const ENTER_USER_NAME = `Enter your laptop user name. ${FIND_IT} below says where to look.`;

/** The link step's 400 for a home folder's path (#673): the hook sends only its last part. The help opens under it. */
const ONLY_USER_NAME =
  "Enter only your user name, the last part of your home folder: for example ada, not /home/ada.";

/**
 * The link step's 400 for shell text (#712): the hook sends what the shell fills in. The help opens under it. Its
 * command text is in mono, as the help shows it (#719).
 */
const SHELL_PRINTS = (
  <>
    Enter the name <code>echo $USER</code> prints, not a variable or ~: for example ada, not{" "}
    <code>$USER</code>.
  </>
);

const NOT_SET_UP = "Linking isn't set up here.";

/** A 409 `has_laptop_profile` whose read again shows no profile: it was taken away again since (#910 review). */
const PROFILE_CHANGED =
  "Your Laptop profile changed while this page was open. Press Link to try again.";

/** A 409 `has_laptop_profile` whose read again gets no answer: the page stays, and Link asks again (#910 review). */
const STEPS_NOT_READ =
  "You have a Laptop profile, but Warden's server isn't answering, so the steps to connect your laptop can't show. Press Link to try again.";

/**
 * The page's one read: the first day, the person's link, and whether they have a Laptop profile (Guard Local spec #562,
 * story 4; #910), or why they couldn't be read.
 */
type MeRead =
  | {
      kind: "page";
      firstDay: FirstDayBody;
      link: PseudonymLinkBody | null;
      hasLaptopProfile: boolean;
    }
  | TeamRefusal
  | Refused;

/** Reads the first day, the link and the profile answer with one confirmed token; the first refusal is the page's. */
async function readPage(getToken: GetToken): Promise<MeRead> {
  const [day, link, profile] = await Promise.all([
    fetchFirstDay(getToken),
    fetchPseudonymLink(getToken),
    fetchMyLaptopProfile(getToken),
  ]);
  if (day.kind !== "first-day") return day;
  if (link.kind !== "link") return link;
  if (profile.kind !== "laptop-profile") return profile;
  const { dismissed, privacyTier } = day;
  return {
    kind: "page",
    firstDay: { dismissed, privacyTier },
    link: link.link,
    hasLaptopProfile: profile.hasLaptopProfile,
  };
}

/** What takes focus once the next render lands: Show your first day again, the section's heading, or the Connect step's. */
type FocusTarget = "show" | "heading" | "connect";

/**
 * A focus move waiting for its element to show: for the Team the press was in, from the control pressed (which the
 * change removes). It moves focus only while focus is still on that control or the page's body.
 */
type PendingFocus = { target: FocusTarget; team: string | null; from: Element | null };

/** The Admin's own laptop as the Team's reads say it, for Guard's laptop step (#1214); the profile is the page's read. */
type LaptopRead = Omit<OwnLaptop, "hasLaptopProfile">;

/** A refused, unanswered or not yet answered read of the Admin's own laptop: no Device, and no profile in the Team. */
const NO_LAPTOP_READ: LaptopRead = { hasDevice: false, teamHasProfiles: false };

/**
 * The read for Your modules, or `off` while it isn't needed: the Team's start (the first-day start read and the
 * Overview) once the first day is hidden, or the Overview alone under a done path, whose start is the path's.
 */
type StartRead =
  | { kind: "start"; start: TeamStart }
  | { kind: "overview"; overview: OverviewBody | null }
  | { kind: "off" }
  | Refused;

/**
 * Where Your modules' facts come from: nowhere while it's hidden; its own two reads once the first day is hidden; under a
 * done path, the path's start and the Overview, so the two never disagree and the start is read once (#1391 review).
 */
type ModulesReading = "off" | "own" | "path";

/** The read of the Admin's own laptop for Guard's laptop step, or `off` for anyone but an Admin. */
type OwnLaptopRead = ({ kind: "laptop" } & LaptopRead) | { kind: "off" } | Refused;

/**
 * The Admin's own laptop, for Guard's 5th step (#1214). With a Laptop profile: whether they have a Device in the Team,
 * from the Team's Devices (an Admin may read them) filtered to their user id, not the verified link, which a pending
 * claim can hold back from a person with a Device. Without one: whether the Team has any Laptop profile to give them.
 * A read refused or not answering counts as none; one that answers the session ended answers that.
 */
async function readOwnLaptop(
  getToken: GetToken,
  userId: string,
  hasLaptopProfile: boolean,
): Promise<LaptopRead | { kind: "session-ended" }> {
  if (hasLaptopProfile) {
    const devices = await fetchTeamDevices(getToken);
    if (devices.kind === "session-ended") return devices;
    return {
      hasDevice:
        devices.kind === "devices" && devices.devices.some((device) => device.userId === userId),
      teamHasProfiles: true,
    };
  }
  const profiles = await fetchLaptopProfiles(getToken);
  if (profiles.kind === "session-ended") return profiles;
  return {
    ...NO_LAPTOP_READ,
    teamHasProfiles: profiles.kind === "profiles" && profiles.profiles.length > 0,
  };
}

/**
 * What an Admin's Team has started, for Your modules (#945, #1391), read as `reading` says: with the first day hidden,
 * the first-day start read and the Overview; under a done path, the Overview alone, beside `pathStart` (the shell's
 * start, the path's). Null until the first read answers, so no answer is taken against a start not yet read. While a
 * new read is under way, the last start for the same Team stays, so Your modules doesn't drop its Done. A refused read
 * counts as nothing started: every step still shows, as a link. `waiting` is true while the start is null and the page
 * still waits on it, at most READ_WAIT_MS from its ask, so the sections under Your modules hold their place (#1399);
 * past the bound the start still comes once its read answers.
 */
function useModulesStart(
  getToken: GetToken,
  team: string | null,
  reading: ModulesReading,
  pathStart: FirstDayStartBody | null,
  onSessionEnded: () => void,
): { start: TeamStart | null; waiting: boolean } {
  const ask = useCallback(
    (): Promise<StartRead> =>
      reading === "own"
        ? askInTeam(getToken, team, async (inTeam) => {
            const start = await readModulesStart(inTeam);
            return "kind" in start ? start : { kind: "start" as const, start };
          })
        : reading === "path"
          ? askInTeam(getToken, team, async (inTeam) => {
              const overview = await fetchOverview(inTeam);
              if (overview.kind === "session-ended") return overview;
              return {
                kind: "overview" as const,
                overview: overview.kind === "overview" ? overview.body : null,
              };
            })
          : Promise.resolve({ kind: "off" }),
    [reading, getToken, team],
  );
  const { result } = useWardenCall(ask, onSessionEnded);
  // Memoised, so an answer stays the same object from render to render while neither it nor the path's start changes.
  const answered = useMemo(
    () =>
      result === "loading"
        ? null
        : result.kind === "start"
          ? result.start
          : result.kind === "overview"
            ? modulesStart(pathStart, result.overview)
            : null,
    [result, pathStart],
  );
  const [last, setLast] = useState<{ team: string | null; start: TeamStart } | null>(null);
  if (answered !== null && (last?.team !== team || last.start !== answered)) {
    setLast({ team, start: answered });
  }
  // Not yet an answer to this read: loading, or, in the render that asks anew once Your modules shows, the last ask's
  // while it was off. Read as an answer there, the page would note the sections under it shown before they wait.
  const unanswered = result === "loading" || (result.kind === "off") !== (reading === "off");
  const start =
    answered ??
    (last?.team === team
      ? last.start
      : unanswered
        ? null
        : modulesStart(reading === "path" ? pathStart : null, null));
  const { waiting } = useBoundedWait(reading !== "off" && start === null, ask);
  return { start, waiting };
}

/**
 * The Admin's own laptop, for Guard's laptop step (#1214), read only while `reading`, apart from the Team's start, so
 * Your modules never waits on it: until it answers, and when it's refused or not answering, it's
 * no Device and no profile in the Team. While a new read is under way, the last one read for the same Team stays, so
 * the step doesn't drop its Done.
 */
function useOwnLaptop(
  getToken: GetToken,
  team: string | null,
  reading: { userId: string; hasLaptopProfile: boolean } | null,
  onSessionEnded: () => void,
): LaptopRead {
  const userId = reading?.userId ?? null;
  const hasLaptopProfile = reading?.hasLaptopProfile ?? false;
  const ask = useCallback(
    (): Promise<OwnLaptopRead> =>
      userId !== null
        ? askInTeam(getToken, team, async (inTeam) => {
            const laptop = await readOwnLaptop(inTeam, userId, hasLaptopProfile);
            return "kind" in laptop ? laptop : { kind: "laptop" as const, ...laptop };
          })
        : Promise.resolve({ kind: "off" }),
    [userId, hasLaptopProfile, getToken, team],
  );
  const { result } = useWardenCall(ask, onSessionEnded);
  const answered = result !== "loading" && result.kind === "laptop" ? result : null;
  const [last, setLast] = useState<{ team: string | null; laptop: LaptopRead } | null>(null);
  if (answered !== null && (last?.team !== team || last.laptop !== answered)) {
    setLast({ team, laptop: answered });
  }
  if (answered !== null) return answered;
  if (last?.team === team) return last.laptop;
  return NO_LAPTOP_READ;
}

/**
 * The Team's last Scan's counts in one sentence (`checkedLine`, #1390), said after an Admin's step 3's
 * "Done.", read only while `reading`. Null until it answers, and when it's refused, not answering or has no last Scan:
 * the step says "Done." alone. A new Team reads again from nothing, so no line from the last Team shows. `refresh` reads
 * again, keeping the line on screen until the new answer.
 */
function useCheckedLine(
  getToken: GetToken,
  team: string | null,
  reading: boolean,
  onSessionEnded: () => void,
): { line: string | null; refresh: () => void } {
  const ask = useCallback(
    (): Promise<CoverageResult | { kind: "off" }> =>
      reading ? askInTeam(getToken, team, fetchCoverage) : Promise.resolve({ kind: "off" }),
    [reading, getToken, team],
  );
  const { result, refresh } = useWardenCall(ask, onSessionEnded);
  const line =
    result !== "loading" && result.kind === "coverage" && result.last_scan !== null
      ? checkedLine(result.last_scan)
      : null;
  return { line, refresh };
}

/**
 * What an address at `#connect-laptop` lands on: a Member's or a Lead's step 2 card while their path shows (#1378), or
 * an Admin's Connect step's heading (#1214); nothing for any other anchor.
 */
const findConnectHeading = (anchor: string) =>
  anchor === CONNECT_LAPTOP_ANCHOR ? document.getElementById(CONNECT_LAPTOP_ANCHOR) : null;

export function MePage({
  getToken,
  me,
  onSessionEnded,
  onAccountDeleted,
  refreshMe,
  panel,
  firstDayStart = null,
  firstDayStartAnswers = 0,
  readsFirstDayStart = true,
  refreshStart,
}: PageProps) {
  const read = useCallback(() => askInTeam(getToken, me.team, readPage), [getToken, me.team]);
  const page = useWardenCall<MeRead>(read, onSessionEnded);
  const { setResult } = page;

  // The Team the page shows now: a write's answer for a Team the person has since left is never shown.
  const teamNow = useRef(me.team);
  useEffect(() => {
    teamNow.current = me.team;
  }, [me.team]);
  const stillIn = useCallback((team: string | null) => teamNow.current === team, []);

  // The Teams with a hide or show still sending, so one Team's never makes another's busy or stops it sending.
  const [busyTeams, setBusyTeams] = useState<readonly (string | null)[]>([]);
  const busy = busyTeams.includes(me.team);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const saving = useRef(new Set<string | null>());
  // Whether /api/me was asked again since the page's read and the shell last disagreed on the first day (below).
  const meAsked = useRef(false);
  const [line, setLine] = useState<string | null>(null);
  // A new Team drops the line at once: one Team's refusal never shows under another's hide button.
  const [lineTeam, setLineTeam] = useState(me.team);
  if (lineTeam !== me.team) {
    setLineTeam(me.team);
    setLine(null);
  }
  const focusNext = useRef<PendingFocus | null>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const connectRef = useRef<HTMLHeadingElement>(null);
  // A target waits until its element shows: an Admin's path comes back only once the shell has read its start again
  // (#1358). A new Team drops it, and so does focus moved on meanwhile (a Finding's card opened in Your sessions): it
  // moves focus only from where the press left it, never from where the person has since put it.
  useEffect(() => {
    const pending = focusNext.current;
    if (pending === null) return;
    if (pending.team !== me.team) {
      focusNext.current = null;
      return;
    }
    const element = { show: showRef, heading: headingRef, connect: connectRef }[pending.target]
      .current;
    if (element === null) return;
    focusNext.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body || active === pending.from) element.focus();
  });

  async function save(dismissed: boolean) {
    const team = me.team;
    if (saving.current.has(team)) return;
    const from = document.activeElement;
    saving.current.add(team);
    setBusyTeams((teams) => [...teams, team]);
    setLine(null);
    const result = await writeInTeam(getToken, team, (confirmed) =>
      setFirstDayDismissed(confirmed, dismissed),
    );
    saving.current.delete(team);
    setBusyTeams((teams) => teams.filter((t) => t !== team));
    if (!stillIn(team)) return;
    if (result.kind !== "saved") {
      setLine(sayRefused(result, { onSessionEnded, refreshMe }, NOT_SAVED));
      return;
    }
    const { privacyTier } = result;
    setResult((old) =>
      old !== "loading" && old.kind === "page"
        ? { ...old, firstDay: { ...old.firstDay, dismissed: result.dismissed, privacyTier } }
        : old,
    );
    focusNext.current = { target: result.dismissed ? "show" : "heading", team, from };
    // The shell reads the first day again: the header shows fewer pages while it shows (#945, #1379), and `/` lands on Me
    // while it shows, for any Role (#1337). After a show, it's the ask the shell's start waits on, so the check below
    // sends no second one.
    if (!result.dismissed) meAsked.current = true;
    refreshMe();
  }

  // An Admin's "It's just me for now" (#1533): step 4 done by skipping it, kept for them in this Team. Busy as a hide is
  // (one write at a time), and refused the same way, under the hide button. The shell reads the start again, so the step
  // turns Done and You're set up shows; the button goes with it, so focus moves to "Your first day".
  async function skipInvite() {
    const team = me.team;
    if (saving.current.has(team)) return;
    const from = document.activeElement;
    saving.current.add(team);
    setBusyTeams((teams) => [...teams, team]);
    setLine(null);
    const result = await writeInTeam(getToken, team, (confirmed) =>
      setFirstDayFact(confirmed, "inviteSkipped"),
    );
    saving.current.delete(team);
    setBusyTeams((teams) => teams.filter((t) => t !== team));
    if (!stillIn(team)) return;
    if (result.kind !== "saved") {
      setLine(sayRefused(result, { onSessionEnded, refreshMe }, NOT_SAVED));
      return;
    }
    focusNext.current = { target: "heading", team, from };
    refreshStart?.();
  }

  const onLinked = useCallback(
    (link: PseudonymLinkBody) =>
      setResult((old) => (old !== "loading" && old.kind === "page" ? { ...old, link } : old)),
    [setResult],
  );

  // Given a profile since the page was read (a 409 `has_laptop_profile`): read the page again, so the Connect step
  // takes the form's place, and focus its heading. A refused read keeps the page as it is; the Link step says so under
  // its form, as it does when the read again shows no profile. It answers that line, or null (#910 review).
  const readAgainForProfile = useCallback(async (): Promise<string | null> => {
    const team = me.team;
    // Link, busy while the claim and this read send.
    const from = document.activeElement;
    const answer = await askInTeam(getToken, team, readPage);
    if (!stillIn(team)) return null;
    if (answer.kind !== "page")
      return sayRefused(answer, { onSessionEnded, refreshMe }, STEPS_NOT_READ);
    setResult(() => answer);
    if (!answer.hasLaptopProfile) return PROFILE_CHANGED;
    focusNext.current = { target: "connect", team, from };
    return null;
  }, [getToken, me.team, stillIn, onSessionEnded, refreshMe, setResult]);

  const shown = page.result !== "loading" && page.result.kind === "page" ? page.result : null;
  const admin = me.role === "admin" && shown !== null;
  // Every Role's first day is the numbered path (#1358, #1378).
  const firstDayShown = shown !== null && !shown.firstDay.dismissed;
  // The path opens once the shell has read its start, at the first step not done: the header's answer, so the two
  // agree and the start is read once (#1358).
  const pathStart = firstDayStart;
  // The shell reads the start only while /api/me says the first day shows. When this page's read says it shows and
  // /api/me didn't (another tab showed it again), the path would wait on a start never read, so /api/me is asked again,
  // once each time the two part (#1378 review). Checked on each answer and write, so an ask is forgotten once they agree.
  const shellBehind = firstDayShown && !readsFirstDayStart;
  const pageResult = page.result;
  useEffect(() => {
    if (!shellBehind) {
      meAsked.current = false;
      return;
    }
    if (meAsked.current) return;
    meAsked.current = true;
    refreshMe();
  }, [shellBehind, refreshMe, pageResult]);
  // An Admin's Scan step (#1390): while their first day shows, the Team's Repos are read, as Setup reads them, for the
  // Scan the step's progress panel shows; once step 3 is Done, the coverage, for the last Scan's counts in one sentence. A Scan
  // seen under way that ends asks the shell's start again (step 3 turns Done and the header moves on) and the coverage.
  const adminPath = admin && firstDayShown;
  const checked = useCheckedLine(
    getToken,
    me.team,
    adminPath && pathStart?.scanRun === true,
    onSessionEnded,
  );
  const { refresh: refreshChecked } = checked;
  const onScanEnded = useCallback(() => {
    refreshStart?.();
    refreshChecked();
  }, [refreshStart, refreshChecked]);
  const { shown: scanShown } = useScanShown(
    { getToken, me, onSessionEnded },
    { reading: adminPath, onEnded: onScanEnded },
  );
  // The start's answers as last seen beside a Scan under way: once that Scan ends done, the start read asked at its end
  // has answered when the count moves on, whatever it says (a refusal after a refusal too, #1395). Noted while rendering,
  // so the render that shows the Scan done still compares with the count it had under way.
  const [answersUnderWay, setAnswersUnderWay] = useState(firstDayStartAnswers);
  if (scanUnderWay(scanShown) && answersUnderWay !== firstDayStartAnswers) {
    setAnswersUnderWay(firstDayStartAnswers);
  }
  const startAnsweredSinceScan = firstDayStartAnswers !== answersUnderWay;
  const path =
    firstDayShown && pathStart !== null
      ? firstDayPath(me.role ?? "member", pathStart, shown.link !== null)
      : null;
  // Your modules shows once an Admin's first day is hidden, or under You're set up once their path is done (#1358,
  // #1391), so its reads wait until then. Under the path, it takes the path's start and reads only the Overview, so
  // its Done marks never part from the path's and the start is read once (#1391 review).
  const modulesShown = admin && (shown.firstDay.dismissed || path?.done === true);
  const modulesReading: ModulesReading = !modulesShown
    ? "off"
    : shown.firstDay.dismissed
      ? "own"
      : "path";
  // While its read hasn't answered, the sections under it wait, on Findings' bound (#1399): Your modules lands above
  // them, so inside the bound they show with it and never move down. Past it they show, and Your modules still comes.
  const { start, waiting: modulesWaiting } = useModulesStart(
    getToken,
    me.team,
    modulesReading,
    pathStart,
    onSessionEnded,
  );
  // An Admin's first day shows and the path's start is unread: whether her path is done, so whether Your modules shows
  // under it, isn't known yet. The page's read can answer first (#1399 verify), so the sections wait for that too.
  const modulesUnknown = adminPath && pathStart === null;
  // One wait for both, on the same bound, counted from when it first starts: the start, then Your modules' read, never
  // hold the sections longer than READ_WAIT_MS in all. A Lead or a Member waits on neither.
  const { waiting: sectionsWaiting } = useBoundedWait(
    shown !== null && (modulesUnknown || modulesWaiting),
    me.team,
  );
  // Only until they first show on this page load, as Findings' wait (#1399 review): once Your sessions has shown, Your
  // modules coming in later (her path turns done, she hides her first day, a Team switch) lands above it, and it never
  // hides again, which would drop focus inside it to the page.
  const [sectionsShown, setSectionsShown] = useState(false);
  if (shown !== null && !sectionsWaiting && !sectionsShown) setSectionsShown(true);
  const sectionsWait = sectionsWaiting && !sectionsShown;
  // Read apart from the start: Guard's laptop step fills in once it answers, and nothing else waits on it (#1214). Read
  // while the path shows too: Your sessions' line follows it (#1224).
  const ownLaptop = useOwnLaptop(
    getToken,
    me.team,
    admin ? { userId: me.userId, hasLaptopProfile: shown.hasLaptopProfile } : null,
    onSessionEnded,
  );
  const modules =
    modulesShown && start !== null
      ? yourModules(start, {
          hasLaptopProfile: shown.hasLaptopProfile,
          hasDevice: ownLaptop.hasDevice,
          teamHasProfiles: ownLaptop.teamHasProfiles,
        })
      : [];
  // An Admin's Connect step, under Your sessions (#1214): with a Laptop profile, always, so Guard's step's link lands
  // on it and a second laptop can be connected. The typed-link part keeps #945's rule: with the first day hidden and no
  // verified link, and with no profile or a typed link. `adminConnect` is the Team its commands name, or null.
  const adminConnect = admin && shown.hasLaptopProfile ? me.team : null;
  const adminLinkStep =
    admin &&
    shown.firstDay.dismissed &&
    (shown.link === null || !shown.link.verified) &&
    (shown.link !== null || !shown.hasLaptopProfile);
  // Your sessions' first answer, kept with the Team it was read in (#1592): after a Team switch it's unanswered until
  // the new Team's read answers, so that Team's step 2 waits for its own answer, as the first Team's did.
  const [sessionsAnsweredIn, setSessionsAnsweredIn] = useState<{ team: string | null } | null>(
    null,
  );
  const sessionsAnswered = sessionsAnsweredIn !== null && sessionsAnsweredIn.team === me.team;
  const onSessionsAnswered = useCallback(
    (team: string | null) => setSessionsAnsweredIn({ team }),
    [],
  );
  // A Member's or a Lead's laptop connected but not linked, from Your sessions' answer (#1535): their step 2's Connect
  // step says so too (#1551). An Admin's Connect step, under Your sessions, doesn't read it.
  const [connectedNotLinked, setConnectedNotLinked] = useState(false);
  // Their step 2's Connect step waits for Your sessions' first answer, at most READ_WAIT_MS (#1588): inside it, the
  // line is there from the step's first paint (#1556); past it, the step shows without the line, which comes in under
  // its heading once the answer lands (#1587). A new Team gets a wait of its own.
  const { waiting: connectWaiting } = useBoundedWait(shown !== null && !sessionsAnswered, me.team);
  // Opened at `#connect-laptop`, its target comes into view once everything above it has shown: the page's read, the
  // path's start while the first day shows, an Admin's Your modules' read while it shows (the Overview under a done
  // path, the start and the Overview once the first day is hidden), and the Connect step: Your sessions' answer, or
  // the wait for it running out, whichever comes first (#1591). A later answer doesn't land again, so the page never
  // moves under the reader. Not the laptop read: it changes only the words of a step that's already there. The target
  // is a Member's or a Lead's step 2 card while their path shows (#1378), and an Admin's Connect step under Your
  // sessions (#1214).
  useLandOnAnchor(
    shown !== null &&
      (!firstDayShown || pathStart !== null) &&
      (!modulesShown || start !== null) &&
      !connectWaiting,
    findConnectHeading,
  );

  // The path stands in for a chat on Me, so the shell's Ask Warden panel waits while anyone's first day shows (#945,
  // #1358, #1378), from the page's read on. A layout effect, so the panel goes in the same commit as the page shows it,
  // never a task later (#1010).
  useLayoutEffect(() => {
    panel.setOwnChat?.(firstDayShown);
    return () => panel.setOwnChat?.(false);
  }, [panel, firstDayShown]);

  return (
    <>
      <h1>Me</h1>
      {(page.result === "loading" || (firstDayShown && pathStart === null)) && (
        <p className="muted">Loading your page…</p>
      )}
      {page.result !== "loading" && <CallRefused result={page.result} onRetry={page.retry} />}
      {page.result !== "loading" && <TeamRefused result={page.result} />}
      {shown !== null && path !== null && pathStart !== null && (
        // A Team of its own: the path opens at that Team's step, whatever step the last Team's showed.
        <FirstDayPath
          key={me.team ?? ""}
          role={me.role ?? "member"}
          path={path}
          reposChosen={pathStart.reposChosen}
          headingRef={headingRef}
          busy={busy}
          line={line}
          onHide={() => void save(true)}
          parts={{
            // An Admin's step 3 (#1390): the Scan's progress, in place of What you'll get and its link while it's
            // under way, kept with its result once it ends; the card stays on it meanwhile. Its empty status region is
            // there from the first render, so a Scan's first line is announced. While the step isn't Done, its link
            // is gone during a Scan, and after one that ended done until the start read asked at its end answers:
            // Done, or the link back when it's refused or says no Scan has run (#1395); once Done, a re-Scan keeps
            // See your Findings (#1390 review).
            "first-scan": {
              action: () => <ScanProgressPanel scan={scanShown} />,
              replacesGet: scanShown !== null,
              noButton:
                !pathStart.scanRun &&
                (scanUnderWay(scanShown) ||
                  (scanShown?.state === "done" && !startAnsweredSinceScan)),
              doneWords: checked.line ?? undefined,
              holds: scanShown !== null,
            },
            // An Admin's step 4 (#1533): a solo Admin can finish the path without inviting anyone.
            invite: {
              skip: { label: "It's just me for now", onPress: () => void skipInvite(), busy },
            },
            // A Member's and a Lead's step 2 (#1378): the link form, or with a Laptop profile the Connect step, in
            // the button's place, and what Warden collects about them in its What does this mean?. The Connect step
            // waits for Your sessions' answer, whose connected line sits under its heading (#1551, #1587), so the line
            // is there from its first paint and nothing under it drops when the answer lands (#1556); a refused read
            // shows it without. It waits at most READ_WAIT_MS, then shows without the line until the answer (#1588).
            "link-laptop": {
              action: (titleId) => (
                <>
                  {(shown.link !== null || !shown.hasLaptopProfile) && (
                    <LinkStep
                      getToken={getToken}
                      team={me.team}
                      onSessionEnded={onSessionEnded}
                      refreshMe={refreshMe}
                      stillIn={stillIn}
                      onLinked={onLinked}
                      onHasLaptopProfile={readAgainForProfile}
                      link={shown.link}
                      titleId={titleId}
                    />
                  )}
                  {shown.hasLaptopProfile && me.team !== null && !connectWaiting && (
                    <ConnectStep
                      team={me.team}
                      headingRef={connectRef}
                      inPath
                      connectedNotLinked={connectedNotLinked}
                    />
                  )}
                </>
              ),
              means: <WhatWardenCollects privacyTier={shown.firstDay.privacyTier} />,
            },
          }}
        />
      )}
      {shown?.firstDay.dismissed && (
        <div className="first-day-again">
          {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
          <button
            type="button"
            className="secondary"
            ref={showRef}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onClick={() => void save(false)}
          >
            Show your first day again
          </button>
          {line !== null && (
            <p className="notice me-line" role="alert">
              {line}
            </p>
          )}
        </div>
      )}
      {/* The sections under the path take its right-hand column while the first day shows, from the page's read on, so
          they don't move sideways when the path's start answers (#1413). Layout only: they stay sections of their own
          after "Your first day". Always this div, so hiding the first day doesn't mount them anew. */}
      <div className={firstDayShown ? "path-under" : undefined}>
        {/* An Admin's started modules: under Show your first day again once it's hidden (#945, #1358), or under the
            path's You're set up once it's done (#1391). */}
        {modules.length > 0 && <YourModules cards={modules} />}
        {/* Hidden, not left out, while they wait for Your modules (#1399): Your sessions is read meanwhile, and
            hiding the first day doesn't mount them anew. A plain block, so their margins and column are as without
            it. */}
        <div hidden={sectionsWait || undefined}>
          {shown !== null && (
            // A new link is a new list: linking in the link step asks for the sessions again, with no reload.
            <YourSessions
              key={shown.link?.pseudonym ?? ""}
              getToken={getToken}
              team={me.team}
              onSessionEnded={onSessionEnded}
              panel={panel}
              firstDayShown={!shown.firstDay.dismissed}
              hasLaptopProfile={shown.hasLaptopProfile}
              admin={me.role === "admin"}
              hasOwnDevice={ownLaptop.hasDevice}
              onAnswered={onSessionsAnswered}
              onConnectedNotLinked={setConnectedNotLinked}
            />
          )}
          {(adminLinkStep || adminConnect !== null) && (
            // An Admin's first day has no link step (#945), so once it's hidden the link waits here, as on a Lead's or
            // a Member's first day: a typed link stays, unverified, until Guard Local verifies it (#849), and with a
            // Laptop profile the Connect step takes the form's place (#910). The Connect step shows here whenever they
            // have a profile, the first-day path shown or not and linked or not, as Guard's laptop step links to it
            // (#1214).
            <section className="card admin-link">
              {adminLinkStep && (
                <LinkStep
                  getToken={getToken}
                  team={me.team}
                  onSessionEnded={onSessionEnded}
                  refreshMe={refreshMe}
                  stillIn={stillIn}
                  onLinked={onLinked}
                  onHasLaptopProfile={readAgainForProfile}
                  link={shown.link}
                />
              )}
              {adminConnect !== null && <ConnectStep team={adminConnect} headingRef={connectRef} />}
            </section>
          )}
        </div>
        {/* Last, once the page has read (#1725): anyone signed in deletes their own account here. */}
        {shown !== null && onAccountDeleted !== undefined && (
          <DeleteAccountSection
            getToken={getToken}
            onSessionEnded={onSessionEnded}
            onDeleted={onAccountDeleted}
          />
        )}
      </div>
    </>
  );
}

type LinkStepProps = Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe"> & {
  /** The Team the page was opened in: the link is sent only once /api/me confirms it. */
  team: string | null;
  /** Whether the page still shows `team`: an answer for a Team left since is never shown. */
  stillIn: (team: string | null) => boolean;
  onLinked: (link: PseudonymLinkBody) => void;
  /**
   * A 409 `has_laptop_profile`: the person was given a Laptop profile since the page was read (#910). It reads the page
   * again, and answers the line to say under the form, or null when the Connect step shows (or nothing is to be said).
   */
  onHasLaptopProfile: () => Promise<string | null>;
};

/**
 * What Warden collects about a Lead or a Member (People spec #561, story 5), at the Team's Privacy tier in Setup's
 * words: inside their path's step 2, under What does this mean? (spec #1275, story 4; #1378).
 */
function WhatWardenCollects({ privacyTier }: { privacyTier: FirstDayBody["privacyTier"] }) {
  return (
    <ul className="first-day-lines" aria-label="What Warden collects about you">
      <li>
        When the agent hook is on, it sends what your coding agent does, at your Team's Privacy
        tier: {TIER_WORDS[privacyTier]}
      </li>
      <li>Warden redacts what arrives, whatever the tier.</li>
      <li>
        Your laptop user name is never stored. Warden keeps a pseudonym made from it, and other
        people in your Team see only the pseudonym.
      </li>
      <li>
        A flag on a session means your agent's setup didn't cover something, not that you did wrong.
      </li>
    </ul>
  );
}

/**
 * "Link your laptop" (story 5): the person's laptop user name, sent once, makes the pseudonym the hook stores for
 * them. The name is held only in the field until the call answers, and never shown back; once linked, the page says
 * when, and the pseudonym's first 8 hex digits. In a Member's or a Lead's path (#1378) the step card's title names it
 * (`titleId`); in an Admin's card under Your sessions, its own heading does.
 */
function LinkStep({
  titleId,
  ...props
}: LinkStepProps & { link: PseudonymLinkBody | null; titleId?: string }) {
  const id = useId();
  const labelledBy = titleId ?? `${id}-heading`;
  const [userName, setUserName] = useState("");
  const [busy, setBusy] = useState(false);
  // A node, not only words: the shell line's command text is code.
  const [line, setLine] = useState<ReactNode>(null);
  // Closed until the person opens it, or a 400 opens it under the line that points to it.
  const [helpOpen, setHelpOpen] = useState(false);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const sending = useRef(false);

  async function link(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setLine(null);
    const { team } = props;
    const result = await writeInTeam(props.getToken, team, (confirmed) =>
      claimPseudonym(confirmed, userName),
    );
    // Given a profile since the page was read: Link stays busy until the page is read again, so a second press sends
    // nothing; the Connect step then takes the form's place, or the line says why it didn't (#910 review).
    const readAgain =
      result.kind === "has-laptop-profile" && props.stillIn(team)
        ? await props.onHasLaptopProfile()
        : null;
    sending.current = false;
    setBusy(false);
    if (!props.stillIn(team)) return;
    switch (result.kind) {
      case "linked":
        setUserName("");
        props.onLinked(result.link);
        return;
      case "conflict":
        setLine(sentence(result.error));
        return;
      case "refused":
        setLine(ENTER_USER_NAME);
        setHelpOpen(true);
        return;
      case "user-name-is-path":
        setLine(ONLY_USER_NAME);
        setHelpOpen(true);
        return;
      case "user-name-is-shell":
        setLine(SHELL_PRINTS);
        setHelpOpen(true);
        return;
      case "not-set-up":
        setLine(NOT_SET_UP);
        return;
      case "has-laptop-profile":
        setLine(readAgain);
        return;
      default:
        setLine(sayRefused(result, props, NOT_ANSWERING));
    }
  }

  return (
    <>
      {titleId === undefined && <h3 id={`${id}-heading`}>Link your laptop</h3>}
      {props.link !== null ? (
        <>
          <p className="linked-line">
            Linked on <time dateTime={props.link.linkedAt}>{dayWords(props.link.linkedAt)}</time>.
            Your sessions show under the pseudonym <code>{props.link.pseudonym.slice(0, 8)}</code>.
          </p>
          {/* A typed link (story 7): a Guard Local login by someone holding a Laptop profile can claim the name. */}
          {!props.link.verified && (
            <p className="linked-line muted">
              Unverified: you typed this user name in. Logging in with Guard Local verifies it.
            </p>
          )}
        </>
      ) : (
        <>
          <form
            className="link-form"
            aria-labelledby={labelledBy}
            onSubmit={(event) => void link(event)}
          >
            <div className="field link-field">
              <label className="field-label" htmlFor={`${id}-user-name`}>
                Your laptop user name
              </label>
              <p className="field-hint muted" id={`${id}-hint`}>
                Your home folder's name on the laptop you code on.
              </p>
              <input
                id={`${id}-user-name`}
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-describedby={`${id}-hint`}
                value={userName}
                onChange={(event) => {
                  setUserName(event.target.value);
                  // A refusal was about the name as it was sent; once it's edited, it no longer holds.
                  setLine(null);
                }}
              />
            </div>
            {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
            <button
              type="submit"
              className="primary"
              aria-busy={busy || undefined}
              aria-disabled={busy || undefined}
            >
              Link
            </button>
          </form>
          {line !== null && (
            <p className="notice me-line" role="alert">
              {line}
            </p>
          )}
          <HowToDisclosure
            className="link-help"
            summary={FIND_IT}
            summaryId={`${id}-find-it`}
            open={helpOpen}
            onToggle={setHelpOpen}
          >
            <FindUserName labelledBy={`${id}-find-it`} />
          </HowToDisclosure>
        </>
      )}
    </>
  );
}

/**
 * "Connect your laptop" (Guard Local spec #562, story 4; #910): for a person with a Laptop profile, in the typed-link
 * form's place, the two commands to run on their laptop (`GuardLocalCommands`, which Setup shows too; #1222). An
 * Admin's, under Your sessions, is an h3 that carries Me's `#connect-laptop` anchor (#1214); a Lead's or a Member's sits
 * in their path's step 2 (`inPath`, #1378), an h4 under the step card's title, which carries the anchor instead. Me
 * shows one Connect step at most.
 */
function ConnectStep({
  team,
  headingRef,
  inPath = false,
  connectedNotLinked = false,
}: {
  team: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  inPath?: boolean;
  /** A Device of the person's own with no link (#1551): the step says so under its heading, and keeps the commands. */
  connectedNotLinked?: boolean;
}) {
  const ownId = useId();
  const headingId = inPath ? ownId : CONNECT_LAPTOP_ANCHOR;
  const Heading = inPath ? "h4" : "h3";
  return (
    <>
      {/* Focusable from code only: a Link refused for a profile given since the page was read brings focus here. */}
      <Heading id={headingId} ref={headingRef} tabIndex={-1}>
        Connect your laptop
      </Heading>
      {/* Under the heading, so a later sessions answer that brings or takes the line never moves it (#1587). */}
      {connectedNotLinked && <p>{CONNECTED_NOT_LINKED_STEP}</p>}
      <p>
        Your Team gave you a Laptop profile, so Guard Local runs on the laptop you code on (Linux or
        macOS). Run these in a terminal there, as yourself, not with sudo.
      </p>
      <GuardLocalCommands team={team} labelledBy={headingId} />
    </>
  );
}

/**
 * The ways to find the laptop user name, in the words of what the hook reads: the managed-settings block sends Claude
 * Code's `$USER` as `X-Warden-Developer`. macOS and Linux set it to the home folder's name; Windows sets `USERNAME`
 * instead, so a Windows laptop sends none unless `USER` is set there (docs/agent-hook.md). The list
 * is named by `labelledBy`, the disclosure's summary.
 */
function FindUserName({ labelledBy }: { labelledBy: string }) {
  return (
    <div className="link-help-body">
      <p>
        The agent hook sends your laptop's <code>USER</code> name, which is also your home folder's
        name.
      </p>
      <ul aria-labelledby={labelledBy}>
        <li>
          On a Mac: in Finder, choose Go, then Home. The folder that opens has your user name.
        </li>
        <li>
          On Linux: your home folder is <code>/home/</code> followed by your user name, as in{" "}
          <code>/home/ada</code>.
        </li>
        <li>
          In a terminal, on either: type <code>echo $USER</code> and press Enter. It prints your
          user name.
        </li>
      </ul>
      <p>
        On Windows: Windows doesn't set <code>USER</code>, so the hook sends no user name, and
        there's nothing to link until <code>USER</code> is set on your laptop.
      </p>
    </div>
  );
}

/** The Judge's outcome in the spec's words: a flag is something the agent's setup didn't cover, not the person's fault. */
const OUTCOME_WORDS: Record<SessionOutcome, string> = {
  flagged: "Not covered",
  needs_human_review: "Needs human review",
  clean: "Nothing flagged",
};
const NOT_JUDGED_YET = "Not judged yet";

/** A Member's or a Lead's step 2 line for a laptop of their own that's connected, with no link (#1551). */
const CONNECTED_NOT_LINKED_STEP =
  "Your laptop is connected, but its user name isn't linked to you yet.";
/** Your sessions' line for a person whose own laptop is connected, a Device of theirs, with no link (#1224, #1535):
 * step 2's line, with what it means for Your sessions. */
const CONNECTED_NOT_LINKED = `${CONNECTED_NOT_LINKED_STEP.slice(0, -1)}, so its sessions can't show here.`;

/**
 * Your sessions' line with no link: where to link, or with a Laptop profile, where to connect (#910). An Admin's first
 * day is the path, which has no link step (#945, #1358): with a Laptop profile, the Connect step waits below whether
 * it shows or not (#1214), unless they have a Device of their own already, whose user name isn't linked (#1224);
 * without one, while it shows nothing points them to the link step, which waits below once it's hidden. A Member or a
 * Lead with a Laptop profile and a Device of their own reads that same connected line, the first day shown or not
 * (#1535). `hasOwnDevice` is an Admin's from their own laptop's read, anyone else's from the sessions answer.
 */
function notLinkedWords(
  firstDayShown: boolean,
  hasLaptopProfile: boolean,
  admin: boolean,
  hasOwnDevice: boolean,
): string {
  if (hasLaptopProfile && hasOwnDevice) return CONNECTED_NOT_LINKED;
  if (admin) {
    if (hasLaptopProfile) return "Connect your laptop below to see your sessions here.";
    return firstDayShown
      ? "No sessions linked to you yet."
      : "Link your laptop below to see your sessions here.";
  }
  if (hasLaptopProfile)
    return firstDayShown
      ? "Connect your laptop in Your first day to see your sessions here."
      : "Show your first day again, then connect your laptop there to see your sessions here.";
  return firstDayShown
    ? "Link your laptop in Your first day to see your sessions here."
    : "Show your first day again, then link your laptop there to see your sessions here.";
}

/** The panel's view words on Me; one array, so the panel is told again only when the focus changes. */
const ME_VIEW = ["Me"];
/** Me offers the card no Unconfirmed-fix candidates. */
const NO_CANDIDATES: Finding[] = [];

/**
 * Your sessions (story 8): the person's own Agent sessions, newest first, each with its times, its outcome and the
 * Findings on it. Pressing a Finding focuses it in the Ask Warden panel's detail card, as the Findings page's selection
 * does; the focus isn't kept in the address, so a reload clears it. A decision in the card asks again, and the focus
 * follows that Finding in the new answer.
 */
function YourSessions({
  getToken,
  team,
  onSessionEnded,
  panel,
  firstDayShown,
  hasLaptopProfile,
  admin,
  hasOwnDevice,
  onAnswered,
  onConnectedNotLinked,
}: Pick<PageProps, "getToken" | "onSessionEnded" | "panel"> & {
  team: string | null;
  /** Whether Your first day, with its link step, shows above: hidden, the way to link starts at Show it again. */
  firstDayShown: boolean;
  /** With a Laptop profile, the person connects their laptop there rather than typing a link (#910). */
  hasLaptopProfile: boolean;
  /** An Admin's first day is the path, which has no link step (#945, #1358), so nothing points them to one. */
  admin: boolean;
  /**
   * Whether an Admin has a Device of their own in the Team, as Guard's laptop step reads it (#1224): only the line's
   * words follow it, so its answer never reads the sessions again. False for anyone else, and until it answers; a
   * Member's or a Lead's comes from the sessions answer's `hasDevice` instead (#1535).
   */
  hasOwnDevice: boolean;
  /**
   * Called once the read answers, whatever it answers, with the Team it was read in: step 2's Connect step, and Me's
   * landing on it, wait for that Team's answer (#1214, #1588, #1592).
   */
  onAnswered: (team: string | null) => void;
  /**
   * Called with whether the answer says the person has a Device of their own and no link, and again whenever that
   * changes: a Member's or a Lead's step 2 says so too (#1551). False until it answers, and when it's refused.
   */
  onConnectedNotLinked: (connectedNotLinked: boolean) => void;
}) {
  const id = useId();
  const read = useCallback(() => askInTeam(getToken, team, fetchMySessions), [getToken, team]);
  const call = useWardenCall<MySessionsResult>(read, onSessionEnded);
  const answer =
    call.result !== "loading" && call.result.kind === "my-sessions" ? call.result : null;
  const answered = call.result !== "loading";
  useEffect(() => {
    if (answered) onAnswered(team);
  }, [answered, onAnswered, team]);
  // The same test as `notLinkedWords`'s CONNECTED_NOT_LINKED branch below for a non-Admin: change them together.
  const connectedNotLinked = answer !== null && !answer.linked && answer.hasDevice;
  useEffect(() => {
    onConnectedNotLinked(connectedNotLinked);
  }, [connectedNotLinked, onConnectedNotLinked]);

  // The focus is an id, found in each answer, so the card never shows a copy older than the list.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focused = answer?.findings.find((f) => f.id === focusedId) ?? null;
  const clearFocus = useCallback(() => setFocusedId(null), []);
  // A Finding the Team no longer has: said above the list, as the Findings page says it, since the card goes with it.
  const { gone, setGone, noticeRef } = usePanelFindingFocus(panel, call.refresh, {
    view: ME_VIEW,
    focus: focused,
    control: null,
    clearFocus,
    candidates: NO_CANDIDATES,
    productName: null,
    deviceName: null,
  });

  const select = (findingId: string) => {
    setGone(false);
    setFocusedId(findingId);
    panel.open();
  };

  return (
    <section className="your-sessions" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Your sessions</h2>
      {gone && (
        <p ref={noticeRef} className="notice" role="alert" tabIndex={-1}>
          {FINDING_GONE}
        </p>
      )}
      {call.result === "loading" && <p className="muted">Loading your sessions…</p>}
      {call.result !== "loading" && <CallRefused result={call.result} onRetry={call.retry} />}
      {call.result !== "loading" && <TeamRefused result={call.result} />}
      {answer !== null && !answer.linked && (
        <p>
          {notLinkedWords(
            firstDayShown,
            hasLaptopProfile,
            admin,
            // The same fact from two reads, on purpose: an Admin's line follows the laptop read that also turns Guard's
            // laptop step Done, so the line and the step change together on one answer. Moving the Admin onto
            // `hasDevice` would drop that pairing, and was left out of #1535 to keep it small.
            admin ? hasOwnDevice : answer.hasDevice,
          )}
        </p>
      )}
      {answer?.linked && answer.sessions.length === 0 && (
        <p>No sessions yet. They show here once the agent hook sends one from your laptop.</p>
      )}
      {answer !== null && answer.sessions.length > 0 && (
        <>
          <ul className="my-sessions" aria-labelledby={`${id}-heading`}>
            {answer.sessions.map((session) => (
              <MySession
                key={session.session_id}
                session={session}
                findings={answer.findings.filter(
                  (f) => f.asset.kind === "agent_session" && f.asset.ref === session.session_id,
                )}
                focusedId={focused?.id ?? null}
                onSelect={select}
              />
            ))}
          </ul>
          {answer.more && <p className="muted">Your {MY_SESSIONS_LIMIT} newest sessions.</p>}
        </>
      )}
    </section>
  );
}

/** One session: when it started, ended and was judged, its outcome, and a button for each Finding on it. */
function MySession(props: {
  session: MeSession;
  findings: Finding[];
  focusedId: string | null;
  onSelect: (id: string) => void;
}) {
  const { session } = props;
  return (
    <li className="my-session" data-session={session.session_id}>
      <dl className="detail-fields">
        <dt>Started</dt>
        <dd>
          <time dateTime={session.started_at}>{dayAndTimeWords(session.started_at)}</time>
        </dd>
        <dt>Ended</dt>
        <dd>{timeOrNone(session.ended_at, NOT_ENDED)}</dd>
        <dt>Judged</dt>
        <dd>{timeOrNone(session.judged_at, notJudged(session))}</dd>
        <dt>Outcome</dt>
        <dd>{session.outcome === null ? NOT_JUDGED_YET : OUTCOME_WORDS[session.outcome]}</dd>
      </dl>
      {props.findings.length > 0 && (
        // Named by when the session started, so each session's list is told apart from the next.
        <ul
          className="my-session-findings"
          aria-label={`Findings on your session started ${dayAndTimeWords(session.started_at)}`}
        >
          {props.findings.map((finding) => (
            <li key={finding.id}>
              {/* A button: Enter and Space focus it in the panel as a click does. Focused, it's the page's current one.
                  The spaces between its parts keep its name in words ("f1d00000 High The agent…"); the flex gap lays
                  them out, so they show nothing. */}
              <button
                type="button"
                className="my-finding"
                data-finding={finding.id}
                aria-current={finding.id === props.focusedId ? "true" : undefined}
                onClick={() => props.onSelect(finding.id)}
              >
                <code className="my-finding-id">{shortId(finding.id)}</code>{" "}
                <SeverityPill finding={finding} />{" "}
                <span className="my-finding-title">{finding.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
